// SPDX-License-Identifier: GPL-3.0-or-later
// The core's own life: it never stops because clients went, however many
// and for however long; stopping is refused while jobs run unless forced,
// and forced, a running job is stopped and its unfinished file deleted;
// SIGTERM and SIGINT stop it and SIGHUP doesn't; the feed and this Mac are
// asked again on their own; a notification is posted as each job ends and,
// clicked, shows the job; a restart starts the new core only once the old
// one has stopped; and quitting, refused while jobs or downloads are under
// way unless forced, answers first, starts no app while it stops, and ends
// the process with 0, so launchd leaves it stopped.

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import Module from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { errorCodes } from '../../shared/core/errors';
import { localOwner, ownerKey } from '../../shared/core/owner';
import type { Principal } from '../../shared/core/principal';
import { defineOptions, type ToolJob } from '../../shared/tools';
import type { Job } from '../../shared/types';
import type { CallContext } from '../../src/api/method';
import { Registry } from '../../src/api/registry';
import type { CoreHost } from '../../src/electron/process';
import type { CoreElectron } from '../../src/electron/types';
import type { Core } from '../../src/index';
import {
  bundleOf,
  CoreLife,
  decideQuit,
  decideStop,
  downloadNote,
  downloadsUnderWay,
  FEED_AT_MOST_MS,
  FEED_EVERY_MS,
  isJobId,
  jobsWillStopWords,
  type LifeDeps,
  MAC_EVERY_MS,
  type Note,
  type PostedNote,
  type QuitAnswer,
  restartCommand,
  showJobCommand,
  startDetached,
  type StopAnswer,
  tally,
  toolNote,
} from '../../src/lifecycle';
import type * as MainModule from '../../src/main';
import { defineMethod } from '../../src/api/method';
import {
  COUNT_EVERY_MS,
  UPDATING,
  watchBundle,
  type BundleClock,
} from '../../src/lifecycle/bundle';
import { FACE_GRACE_MS } from '../../src/lifecycle/faces';
import { AGENT_LABEL, RESTART_NOTE } from '../../src/lifecycle/login';
import type { OpenAsked } from '../../src/electron/process';
import { addCoreMethods } from '../../src/methods/core';
import { writeOutput } from '../../src/tools/output';
import { APP_ITSELF, ToolQueue, type ToolHandler } from '../../src/tools/queue';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'core-life-')));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const fresh = () => {
  const dir = path.join(root, `case-${(made += 1)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
};

const settle = () => new Promise((resolve) => setImmediate(resolve));
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const app: Principal = { kind: 'app' };
const claude: Principal = { kind: 'grant', grant: 'grt_1', name: 'Claude' };
const other: Principal = { kind: 'grant', grant: 'grt_2', name: 'Another' };

/** A notification that records what is done with it. */
class FakeNote extends EventEmitter implements PostedNote {
  shown = 0;
  constructor(readonly note: Note) {
    super();
  }
  show() {
    this.shown += 1;
  }
}

/** A queue of tool runs with a handler that writes a file and then waits
 *  to be cancelled, or for `finish`. */
function runningQueue(dir: string) {
  const out = path.join(dir, 'out');
  mkdirSync(out, { recursive: true });
  let finish!: () => void;
  const finished = new Promise<void>((resolve) => (finish = resolve));
  const writing: string[] = [];
  const handler: ToolHandler = {
    options: defineOptions({}),
    run: async (context) => {
      await writeOutput(context, '-small', 'png', async (work) => {
        const file = path.join(work, 'out.png');
        writeFileSync(file, 'half');
        writing.push(file);
        await new Promise<void>((resolve, reject) => {
          void finished.then(resolve);
          context.signal.addEventListener('abort', () =>
            reject(new Error('Cancelled')),
          );
        });
        return { file, ext: 'png' };
      });
    },
  };
  const queue = new ToolQueue({
    handlers: new Map([['compress-images', handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => out,
  });
  const input = path.join(dir, 'photo.png');
  writeFileSync(input, 'picture');
  return { queue, input, out, writing, finish };
}

const waitFor = async (check: () => boolean, what: string) => {
  for (let n = 0; n < 500 && !check(); n += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(check(), what);
};

/** A fake life around a queue and downloads, with a clock and timers the
 *  test moves on. */
function fakeLife(
  queue: LifeDeps['queue'] = {
    underWay: () => [],
    ownerOf: () => undefined,
    on: () => {},
  },
  more: Partial<LifeDeps> = {},
) {
  let time = 1_000_000;
  const timers: { ms: number; fn: () => void; next: number; on: boolean }[] =
    [];
  const signals = new EventEmitter();
  const downloads = new EventEmitter() as EventEmitter & {
    list(): Job[];
  };
  let downloadList: Job[] = [];
  downloads.list = () => downloadList;
  const calls: string[] = [];
  const notes: FakeNote[] = [];
  const logged: string[] = [];
  let clients: Principal[] = [];
  let wake: (() => void) | null = null;
  const deps: LifeDeps = {
    version: '1.2.0',
    pid: 4242,
    now: () => time,
    memory: () => 123_456,
    queue,
    downloads,
    toolName: (id) =>
      id === 'compress-images' ? 'Compress Images' : undefined,
    ownRuns: APP_ITSELF,
    clients: () => clients,
    checkFeed: async () => void calls.push('feed'),
    refreshMac: () => void calls.push('mac'),
    onWake: (fn) => void (wake = fn),
    every: (ms, fn) => {
      const timer = { ms, fn, next: time + ms, on: true };
      timers.push(timer);
      return () => void (timer.on = false);
    },
    signals: {
      on: (signal, listener) => signals.on(signal, listener),
      off: (signal, listener) => signals.off(signal, listener),
    },
    quit: () => void calls.push('quit'),
    relaunch: () => void calls.push('relaunch'),
    note: (note) => {
      const made = new FakeNote(note);
      notes.push(made);
      return made;
    },
    showInApp: (job) => void calls.push(`show ${job}`),
    openApp: (job) => void calls.push(`open ${job}`),
    log: (line) => void logged.push(line),
    ...more,
  };
  const life = new CoreLife(deps);
  return {
    life,
    calls,
    notes,
    logged,
    signals,
    downloads,
    setDownloads: (list: Job[]) => (downloadList = list),
    setClients: (list: Principal[]) => (clients = list),
    wake: () => wake?.(),
    /** Moves the clock on, running each timer as often as it falls due. */
    advance(ms: number) {
      const until = time + ms;
      for (;;) {
        const due = timers
          .filter((timer) => timer.on && timer.next <= until)
          .sort((a, b) => a.next - b.next)[0];
        if (!due) break;
        time = due.next;
        due.next += due.ms;
        due.fn();
      }
      time = until;
    },
  };
}

const toolJob = (patch: Partial<ToolJob>): ToolJob => ({
  id: 'j1',
  toolId: 'compress-images',
  input: 'photo.png',
  status: 'running',
  progress: null,
  outputs: [],
  createdAt: 0,
  ...patch,
});

const download = (patch: Partial<Job>): Job => ({
  id: 'd1',
  url: 'https://example.com/v',
  status: 'downloading',
  quality: 'best',
  subtitles: false,
  outputDir: '/tmp',
  createdAt: 0,
  updatedAt: 0,
  attempts: 0,
  ...patch,
});

describe('what the core says of itself', () => {
  test('counts by caller: the app, then a launcher, then grants by name, each grant on its own', () => {
    const twin: Principal = { kind: 'grant', grant: 'grt_3', name: 'Claude' };
    assert.deepEqual(
      tally([claude, app, other, claude, { kind: 'launcher' }, app, twin]),
      [
        { principal: app, count: 2 },
        { principal: { kind: 'launcher' }, count: 1 },
        { principal: other, count: 1 },
        { principal: claude, count: 2 },
        { principal: twin, count: 1 },
      ],
    );
    assert.deepEqual(tally([]), []);
  });

  test('downloads under way leave out the paused and the ended', () => {
    const list = (
      [
        'queued',
        'probing',
        'downloading',
        'processing',
        'paused',
        'completed',
        'failed',
        'canceled',
      ] as const
    ).map((status, n) => download({ id: `d${n}`, status }));
    assert.equal(downloadsUnderWay(list), 4);
  });

  test('status: since, memory, jobs by who started them, downloads and connections', async () => {
    const dir = fresh();
    const { queue, input, finish } = runningQueue(dir);
    queue.run(
      'compress-images',
      { files: [input], links: [], values: {} },
      {
        owner: ownerKey('c1', '0'),
        by: claude,
      },
    );
    queue.run(
      'compress-images',
      { files: [input], links: [], values: {} },
      {
        owner: localOwner(3),
        by: app,
      },
    );
    const fake = fakeLife(queue);
    fake.setDownloads([download({}), download({ id: 'd2', status: 'paused' })]);
    fake.setClients([app, claude, claude]);
    const status = fake.life.status();
    assert.equal(status.version, '1.2.0');
    assert.equal(status.since, 1_000_000);
    assert.equal(status.pid, 4242);
    assert.equal(status.memory, 123_456);
    assert.deepEqual(status.jobs, [
      { principal: app, count: 1 },
      { principal: claude, count: 1 },
    ]);
    assert.equal(status.downloads, 1);
    assert.deepEqual(status.connections, [
      { principal: app, count: 1 },
      { principal: claude, count: 2 },
    ]);
    finish();
    await waitFor(() => queue.underWay().length === 0, 'jobs end');
  });

  test('says what the launcher does on its own, where it runs here', () => {
    const activity = {
      clipboardHistory: 'on' as const,
      timers: 1,
      lines: ['Clipboard history: on', '1 timer running'],
    };
    assert.deepEqual(
      fakeLife(undefined, { launcher: () => activity }).life.status().launcher,
      activity,
    );
    // Not where it doesn't run, or with nothing given.
    assert.equal('launcher' in fakeLife().life.status(), false);
    assert.equal(
      'launcher' in fakeLife(undefined, { launcher: () => null }).life.status(),
      false,
    );
  });

  test('says whether it started at login, and whether opening the app then failed', () => {
    const plain = fakeLife().life.status();
    assert.equal(plain.startedAtLogin, false);
    assert.equal(plain.appOpenFailed, false);
    const failed = fakeLife(undefined, {
      login: () => ({ startedAtLogin: true, appOpenFailed: true }),
    }).life.status();
    assert.equal(failed.startedAtLogin, true);
    assert.equal(failed.appOpenFailed, true);
  });

  test('still answers when what the launcher does can’t be told', () => {
    const fake = fakeLife(undefined, {
      launcher: () => {
        throw new Error('gone');
      },
    });
    const status = fake.life.status();
    assert.equal('launcher' in status, false);
    assert.equal(status.version, '1.2.0');
    assert.equal(fake.logged.length, 1);
  });
});

describe('stopping', () => {
  test('is refused, naming the jobs, while any runs; forced, it goes ahead', () => {
    const job = {
      id: 'j1',
      tool: 'Compress Images',
      input: 'photo.png',
      by: app,
    };
    assert.deepEqual(decideStop([], false), { stopping: true });
    assert.deepEqual(decideStop([job], true), { stopping: true });
    assert.deepEqual(decideStop([job], false), {
      stopping: false,
      message: '1 job will be stopped.',
      jobs: [job],
    });
    assert.equal(jobsWillStopWords(2), '2 jobs will be stopped.');
  });

  test('every client leaving, for days, stops nothing and cancels no job', async () => {
    const dir = fresh();
    const { queue, input, finish } = runningQueue(dir);
    const [job] = queue.run(
      'compress-images',
      { files: [input], links: [], values: {} },
      { owner: ownerKey('c1', '0'), by: claude },
    );
    const fake = fakeLife(queue);
    fake.setClients([app, claude]);
    fake.life.joined(app);
    fake.life.joined(claude);
    // Everyone goes, as the app quitting and the AI app closing do.
    fake.setClients([]);
    queue.releaseConnection('c1');
    fake.advance(7 * DAY);
    await settle();
    assert.ok(!fake.calls.includes('quit'));
    assert.equal(queue.list()[0].status, 'running');
    assert.equal(queue.ownerOf(job.id)?.held, false);
    finish();
    await waitFor(() => queue.list()[0].status === 'done', 'the job finishes');
  });

  test('without force, a running job keeps running and nothing quits', async () => {
    const dir = fresh();
    const { queue, input, finish } = runningQueue(dir);
    queue.run('compress-images', { files: [input], links: [], values: {} });
    const fake = fakeLife(queue);
    const answer = fake.life.stop({ force: false });
    assert.equal(answer.stopping, false);
    assert.equal((answer as { jobs: unknown[] }).jobs.length, 1);
    await settle();
    assert.ok(!fake.calls.includes('quit'));
    assert.equal(fake.life.restarting, false);
    assert.equal(
      fake.life.stop({ force: false, restart: true }).stopping,
      false,
    );
    assert.equal(fake.life.restarting, false);
    finish();
    await waitFor(() => queue.underWay().length === 0, 'the job finishes');
  });

  test('the answer is given before the quit begins', async () => {
    const fake = fakeLife();
    assert.deepEqual(fake.life.stop({ force: false }), { stopping: true });
    assert.deepEqual(fake.calls, []);
    await settle();
    assert.deepEqual(fake.calls, ['quit']);
  });
});

describe('quitting', () => {
  test('goes ahead when forced or with nothing under way; otherwise counts what would stop', () => {
    assert.deepEqual(decideQuit({ jobs: 0, downloads: 0 }, false), {
      stopped: true,
    });
    assert.deepEqual(decideQuit({ jobs: 2, downloads: 1 }, true), {
      stopped: true,
    });
    assert.deepEqual(decideQuit({ jobs: 2, downloads: 0 }, false), {
      stopped: false,
      jobs: 2,
      downloads: 0,
    });
    assert.deepEqual(decideQuit({ jobs: 0, downloads: 3 }, false), {
      stopped: false,
      jobs: 0,
      downloads: 3,
    });
  });

  test('a queued or running job, or a download under way, stops nothing without force', async () => {
    const dir = fresh();
    const { queue, input, finish } = runningQueue(dir);
    queue.run('compress-images', { files: [input], links: [], values: {} });
    const said: string[] = [];
    const fake = fakeLife(queue, {
      stopping: () => void said.push('stopping'),
    });
    fake.setDownloads([
      download({ id: 'd1', status: 'downloading' }),
      download({ id: 'd2', status: 'queued' }),
      // Neither paused nor ended counts.
      download({ id: 'd3', status: 'paused' }),
      download({ id: 'd4', status: 'completed' }),
    ]);
    assert.deepEqual(fake.life.quit({ force: false }), {
      stopped: false,
      jobs: 1,
      downloads: 2,
    });
    // Downloads alone are enough to ask.
    finish();
    await waitFor(() => queue.underWay().length === 0, 'the job finishes');
    assert.deepEqual(fake.life.quit({ force: false }), {
      stopped: false,
      jobs: 0,
      downloads: 2,
    });
    await settle();
    assert.deepEqual(fake.calls, []);
    assert.deepEqual(said, []);
    assert.equal(fake.life.stopping, false);
  });

  test('forced, or with nothing under way, it answers first, says it is stopping, then quits', async () => {
    for (const [force, downloads] of [
      [true, [download({ status: 'downloading' })]],
      [false, []],
    ] as const) {
      const order: string[] = [];
      const fake = fakeLife(undefined, {
        stopping: () => void order.push('stopping'),
        quitting: () => void order.push('quitting'),
        quit: () => void order.push('quit'),
      });
      fake.setDownloads([...downloads]);
      const answer: QuitAnswer = fake.life.quit({ force });
      order.push('answered');
      assert.deepEqual(answer, { stopped: true });
      assert.equal(fake.life.stopping, true);
      // Asked again while it goes: the same answer, and nothing twice.
      assert.deepEqual(fake.life.quit({ force: false }), { stopped: true });
      await settle();
      assert.deepEqual(order, ['stopping', 'answered', 'quitting', 'quit']);
      assert.ok(fake.logged.includes('Quit asked for.'));
    }
  });

  test('a restart asked for before is dropped, and one asked for after never comes', async () => {
    const fake = fakeLife();
    fake.life.stop({ force: true, restart: true });
    assert.equal(fake.life.restarting, true);
    assert.deepEqual(fake.life.quit({ force: true }), { stopped: true });
    assert.equal(fake.life.restarting, false);
    assert.deepEqual(fake.life.stop({ force: true, restart: true }), {
      stopping: true,
    });
    assert.equal(fake.life.restarting, false);
    await settle();
    fake.life.ended();
    assert.ok(!fake.calls.includes('relaunch'));
  });

  test('a notification clicked while it stops starts no app', async () => {
    const emitter = new EventEmitter();
    const fake = fakeLife({
      underWay: () => [],
      ownerOf: () => undefined,
      on: (event, listener) => emitter.on(event, listener),
    });
    emitter.emit('job-updated', toolJob({ id: 'j1', status: 'running' }));
    emitter.emit('job-updated', toolJob({ id: 'j1', status: 'done' }));
    assert.equal(fake.notes.length, 1);
    fake.life.quit({ force: false });
    fake.notes[0].emit('click');
    await settle();
    assert.deepEqual(fake.calls, ['quit']);
  });

  test('every client is told only by a quit: not by a stop, a restart or a signal', async () => {
    const told: string[] = [];
    const fake = fakeLife(undefined, {
      quitting: () => void told.push('quitting'),
    });
    fake.life.stop({ force: true, restart: true });
    fake.signals.emit('SIGTERM');
    await settle();
    assert.equal(told.length, 0);
    const other = fakeLife(undefined, {
      quitting: () => void told.push('quitting'),
    });
    other.life.stop({ force: true });
    await settle();
    assert.deepEqual(told, []);
  });

  test('telling the clients failing still quits', async () => {
    const fake = fakeLife(undefined, {
      quitting: () => {
        throw new Error('no hub');
      },
    });
    fake.life.quit({ force: true });
    await settle();
    assert.deepEqual(fake.calls, ['quit']);
    assert.ok(fake.logged.some((line) => line.includes('no hub')));
  });

  test('SIGTERM says it is stopping too, before the quit', () => {
    const order: string[] = [];
    const fake = fakeLife(undefined, {
      stopping: () => void order.push('stopping'),
      quit: () => void order.push('quit'),
    });
    fake.signals.emit('SIGTERM');
    fake.signals.emit('SIGINT');
    assert.deepEqual(order, ['stopping', 'quit', 'quit']);
  });
});

describe('signals', () => {
  test('SIGTERM drops a restart asked for before, so the process ends with 0', () => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      const fake = fakeLife();
      fake.life.stop({ force: true, restart: true });
      assert.equal(fake.life.restarting, true);
      fake.signals.emit(signal);
      assert.equal(fake.life.restarting, false, signal);
      fake.life.ended();
      assert.ok(!fake.calls.includes('relaunch'), signal);
    }
  });

  test('SIGTERM and SIGINT stop it as a quit does; SIGHUP is ignored', () => {
    const fake = fakeLife();
    fake.signals.emit('SIGHUP');
    assert.deepEqual(fake.calls, []);
    fake.signals.emit('SIGTERM');
    fake.signals.emit('SIGINT');
    assert.deepEqual(fake.calls, ['quit', 'quit']);
    // Something listens for SIGHUP, so it can never end the process.
    assert.equal(fake.signals.listenerCount('SIGHUP'), 1);
  });

  test('once ended, it listens to none of them', () => {
    const fake = fakeLife();
    fake.life.ended();
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      assert.equal(fake.signals.listenerCount(signal), 0, signal);
    }
  });
});

describe('on its own', () => {
  test('asks the feed once a day and this Mac every half hour and on waking', () => {
    const fake = fakeLife();
    fake.advance(DAY - 1);
    assert.equal(fake.calls.filter((c) => c === 'feed').length, 0);
    assert.equal(
      fake.calls.filter((c) => c === 'mac').length,
      Math.floor((DAY - 1) / MAC_EVERY_MS),
    );
    fake.advance(1);
    assert.equal(fake.calls.filter((c) => c === 'feed').length, 1);
    fake.calls.length = 0;
    fake.wake();
    assert.deepEqual(fake.calls, ['mac']);
    assert.equal(FEED_EVERY_MS, DAY);
    assert.equal(MAC_EVERY_MS, 30 * 60 * 1000);
  });

  test('asks the feed when the app connects, at most once an hour; never for an AI app', () => {
    const fake = fakeLife();
    // The core's own start has just asked.
    fake.life.joined(app);
    assert.deepEqual(fake.calls, []);
    fake.advance(FEED_AT_MOST_MS);
    fake.life.joined(claude);
    assert.deepEqual(
      fake.calls.filter((c) => c === 'feed'),
      [],
    );
    fake.life.joined(app);
    fake.life.joined(app);
    assert.deepEqual(
      fake.calls.filter((c) => c === 'feed'),
      ['feed'],
    );
  });

  test('a failed feed is noted, not thrown', async () => {
    const fake = fakeLife(undefined, {
      checkFeed: () => Promise.reject(new Error('offline')),
    });
    fake.advance(DAY);
    await settle();
    assert.match(fake.logged.join('\n'), /offline/);
  });

  test('once ended, nothing more is asked', () => {
    const fake = fakeLife();
    fake.life.ended();
    fake.advance(3 * DAY);
    fake.wake();
    fake.life.joined(app);
    assert.deepEqual(fake.calls, []);
  });
});

describe('notifications', () => {
  /** A queue the test moves by hand. */
  function handQueue() {
    const emitter = new EventEmitter();
    const owners = new Map<string, { owner: string; by: Principal }>();
    const queue: LifeDeps['queue'] = {
      underWay: () => [],
      ownerOf: (id) => owners.get(id) as never,
      on: (event, listener) => emitter.on(event, listener),
    };
    return {
      queue,
      owners,
      update: (job: ToolJob) => emitter.emit('job-updated', job),
    };
  }

  test('a tool run that ends is noted, naming the AI app that started it', () => {
    const hand = handQueue();
    const fake = fakeLife(hand.queue);
    hand.owners.set('j1', { owner: localOwner(2), by: app });
    hand.owners.set('j2', { owner: ownerKey('c1', '0'), by: claude });
    hand.update(toolJob({ id: 'j1', status: 'queued' }));
    hand.update(toolJob({ id: 'j1', status: 'running' }));
    hand.update(toolJob({ id: 'j1', status: 'running', progress: 50 }));
    hand.update(toolJob({ id: 'j1', status: 'done' }));
    hand.update(toolJob({ id: 'j2', status: 'running' }));
    hand.update(
      toolJob({ id: 'j2', status: 'failed', error: 'The file is damaged.' }),
    );
    assert.deepEqual(
      fake.notes.map((note) => note.note),
      [
        { title: 'Compress Images', body: 'Finished photo.png.' },
        {
          title: 'Compress Images',
          body: 'Couldn’t finish photo.png for Claude. The file is damaged.',
        },
      ],
    );
    assert.ok(fake.notes.every((note) => note.shown === 1));
  });

  test('none for a cancelled run, one read back from before, one the launcher started, or twice', () => {
    const hand = handQueue();
    const fake = fakeLife(hand.queue);
    hand.owners.set('mine', { owner: APP_ITSELF, by: app });
    hand.update(toolJob({ id: 'c', status: 'running' }));
    hand.update(toolJob({ id: 'c', status: 'cancelled' }));
    // Ended before this core saw it under way.
    hand.update(toolJob({ id: 'old', status: 'done' }));
    hand.update(toolJob({ id: 'mine', status: 'running' }));
    hand.update(toolJob({ id: 'mine', status: 'done' }));
    hand.update(toolJob({ id: 'twice', status: 'running' }));
    hand.update(toolJob({ id: 'twice', status: 'done' }));
    hand.update(toolJob({ id: 'twice', status: 'done', canUndo: true }));
    assert.equal(fake.notes.length, 1);
    assert.equal(
      toolNote(toolJob({ status: 'cancelled' }), {
        tool: 'X',
        by: null,
      }),
      null,
    );
  });

  test('a download that ends is noted; one that will be tried again is not, yet', () => {
    const fake = fakeLife();
    const emit = (job: Job) => fake.downloads.emit('job-updated', job);
    emit(download({ id: 'a', status: 'downloading', title: 'A Film' }));
    emit(download({ id: 'a', status: 'completed', title: 'A Film' }));
    emit(download({ id: 'b', status: 'probing' }));
    const error = {
      category: 'network' as const,
      message: 'The connection dropped.',
      raw: '',
      action: 'retry_later' as const,
      retryable: true,
    };
    emit(download({ id: 'b', status: 'failed', error, retryAt: 5 }));
    assert.equal(fake.notes.length, 1);
    emit(download({ id: 'b', status: 'downloading' }));
    emit(download({ id: 'b', status: 'failed', error }));
    emit(download({ id: 'c', status: 'downloading' }));
    emit(download({ id: 'c', status: 'canceled' }));
    assert.deepEqual(
      fake.notes.map((note) => note.note),
      [
        { title: 'Download Finished', body: 'A Film' },
        {
          title: 'Download Failed',
          body: 'https://example.com/v: The connection dropped.',
        },
      ],
    );
    assert.equal(downloadNote(download({ status: 'paused' })), null);
  });

  test('clicked, a connected app is asked to show the job; with none, the app is started for it', () => {
    const hand = handQueue();
    const fake = fakeLife(hand.queue);
    hand.update(toolJob({ id: 'j1', status: 'running' }));
    hand.update(toolJob({ id: 'j1', status: 'done' }));
    hand.update(toolJob({ id: 'j2', status: 'running' }));
    hand.update(toolJob({ id: 'j2', status: 'done' }));
    fake.setClients([claude, app]);
    fake.notes[0].emit('click');
    fake.setClients([claude]);
    fake.notes[1].emit('click');
    assert.deepEqual(fake.calls, ['show j1', 'open j2']);
  });

  test('refused by macOS, it is noted once; one that can’t be made stops nothing', () => {
    const hand = handQueue();
    const fake = fakeLife(hand.queue);
    for (const id of ['a', 'b']) {
      hand.update(toolJob({ id, status: 'running' }));
      hand.update(toolJob({ id, status: 'done' }));
    }
    fake.notes[0].emit('failed', {}, 'not allowed');
    fake.notes[1].emit('failed', {}, 'not allowed');
    assert.equal(
      fake.logged.filter((line) => /can’t be shown/.test(line)).length,
      1,
    );
    const broken = handQueue();
    const throwing = fakeLife(broken.queue, {
      note: () => {
        throw new Error('no notifications here');
      },
    });
    broken.update(toolJob({ status: 'running' }));
    assert.doesNotThrow(() => broken.update(toolJob({ status: 'done' })));
    assert.match(throwing.logged.join('\n'), /no notifications here/);
  });
});

describe('starting the app and the core', () => {
  const packaged = '/Applications/Offlane.app/Contents/MacOS/Offlane';

  test('a packaged app is opened through Launch Services, as a new instance in front, to show a job', () => {
    assert.equal(bundleOf(packaged), '/Applications/Offlane.app');
    const command = showJobCommand('5f1c-aa', {
      execPath: packaged,
      argv: [packaged, '--core', '--login'],
      packaged: true,
    });
    // Never in the background or hidden: the person clicked to see the job.
    const options = command?.args.slice(0, command.args.indexOf('--args'));
    assert.ok(options?.includes('-n'));
    assert.ok(!options?.includes('-g') && !options?.includes('-j'));
    assert.deepEqual(command, {
      file: '/usr/bin/open',
      args: [
        '-n',
        '-a',
        '/Applications/Offlane.app',
        '--args',
        '--show-job',
        '5f1c-aa',
      ],
    });
  });

  test('a development build runs its own binary again, without the core’s arguments', () => {
    assert.deepEqual(
      showJobCommand('j1', {
        execPath: '/dev/electron',
        argv: ['/dev/electron', '/dev/app', '--core', '--login'],
        packaged: false,
      }),
      { file: '/dev/electron', args: ['/dev/app', '--show-job', 'j1'] },
    );
  });

  test('never with an id the core couldn’t have made, or with no bundle', () => {
    for (const id of [
      '',
      '-a',
      '--core',
      '../x',
      'a b',
      'x'.repeat(65),
      'a/b',
    ]) {
      assert.equal(isJobId(id), false, id);
      assert.equal(
        showJobCommand(id, { execPath: packaged, argv: [], packaged: true }),
        null,
        id,
      );
    }
    assert.equal(bundleOf('/usr/local/bin/offlane'), null);
    assert.equal(bundleOf('/x/Offlane.app/Contents/Resources/Offlane'), null);
    assert.equal(
      showJobCommand('j1', {
        execPath: '/usr/local/bin/offlane',
        argv: [],
        packaged: true,
      }),
      null,
    );
  });

  test('the core starts again as it was started, less --login', () => {
    assert.deepEqual(
      restartCommand(packaged, [packaged, '--core', '--login']),
      {
        file: packaged,
        args: ['--core'],
      },
    );
  });

  test('a program is started on its own; one that can’t start is only noted', async () => {
    const dir = fresh();
    const file = path.join(dir, 'started');
    startDetached(
      { file: '/bin/sh', args: ['-c', `echo $$ > "${file}"`] },
      () => assert.fail('should start'),
    );
    await waitFor(
      () => existsSync(file) && readFileSync(file, 'utf8').length > 1,
      'it ran',
    );
    // Its own session: its process group is its own, not the test's.
    const pid = Number(readFileSync(file, 'utf8'));
    assert.notEqual(pid, process.pid);
    const logged: string[] = [];
    assert.doesNotThrow(() =>
      startDetached({ file: path.join(dir, 'missing'), args: [] }, (line) =>
        logged.push(line),
      ),
    );
    await waitFor(() => logged.length === 1, 'the failure is noted');
  });
});

describe('stopped and restarted through Electron’s quit', () => {
  let main: typeof MainModule;
  before(() => {
    const load = (Module as unknown as { _load: Function })._load;
    (Module as unknown as { _load: Function })._load = function (
      request: string,
      ...rest: unknown[]
    ) {
      if (request === 'electron') return { app: {}, powerMonitor: { on() {} } };
      return load.call(this, request, ...rest);
    };
    main = require('../../src/main') as typeof MainModule;
  });

  /** Runs a core whose shutdown stops the real queue, as the real one does,
   *  with Electron's quit leading to will-quit. */
  async function running(
    dir: string,
    queue: ToolQueue,
    more: {
      env?: Record<string, string>;
      argv?: string[];
      /** Holds the shutdown until it settles. */
      shutdown?: Promise<void>;
      /** A core run from a checkout, whose app isn't packaged. */
      packaged?: boolean;
    } = {},
  ) {
    const calls: string[] = [];
    let willQuit: ((hold: () => void) => void) | null = null;
    let opened: ((asked: OpenAsked) => void) | null = null;
    let lookForFace: (() => void) | null = null;
    const host: CoreHost = {
      packaged: more.packaged ?? true,
      getPath: (name) => path.join(dir, name),
      moveProfile: () => {},
      stayOutOfDock: () => {},
      whenReady: async () => {},
      onOpen: (listener) => void (opened = listener),
      onActive: () => {},
      onWillQuit: (listener) => void (willQuit = listener),
      exit: (code) => void calls.push(`exit ${code}`),
    };
    const registry = new Registry({ hidden: [] });
    const core = {
      registry,
      start: () => {},
      usage: { coreStarted() {} },
      shutdown: async () => {
        calls.push('shutdown');
        queue.stopAll();
        await waitFor(() => queue.underWay().length === 0, 'jobs stop');
        await more.shutdown;
      },
      work: {
        underWay: () => ({ runs: queue.underWay().length, resumable: 0 }),
        suspendResumable: async () => {},
      },
    } as unknown as Core;
    let life: CoreLife | null = null;
    let signals: EventEmitter | null = null;
    // The bundle's watch, on a clock the test moves on; the bundle itself
    // never changes here.
    const timers: { at: number; fn: () => void }[] = [];
    let now = 0;
    const clock: BundleClock = {
      now: () => now,
      setTimeout: (fn, ms) => {
        const timer = { at: now + ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (timer) => {
        const at = timers.indexOf(timer as (typeof timers)[number]);
        if (at >= 0) timers.splice(at, 1);
      },
    };
    const advance = (ms: number) => {
      now += ms;
      for (const due of timers.filter((timer) => timer.at <= now)) {
        timers.splice(timers.indexOf(due), 1);
        due.fn();
      }
    };
    await main.runCore({
      host,
      compose: () => core,
      electron: () => ({}) as CoreElectron,
      tools: () => ({}) as never,
      openLog: () => ({ write() {}, close() {} }),
      route: () => {},
      // No socket: the methods are called here directly.
      serve: null,
      env: more.env ?? {},
      argv: more.argv ?? ['/x/Offlane', '--core'],
      startApp: () => void calls.push('startApp'),
      // The app's start is spaced on the same clock the test moves.
      now: () => now,
      openApp: async () => void calls.push('openApp'),
      // The watch for a face looks only when the test says.
      faceClock: {
        setInterval: (fn) => {
          lookForFace = fn;
          return 1;
        },
        clearInterval: () => {
          lookForFace = null;
        },
      },
      launcherSecret: async () => null,
      bundle: (hooks) =>
        watchBundle({
          ...hooks,
          look: () => ({ kind: 'unsure' }),
          clock,
        }),
      life: (made, given) => {
        const fake = fakeLife(queue, {
          quit: () => willQuit?.(() => calls.push('held')),
          relaunch: () => void calls.push('relaunch'),
          stopping: given.stopping,
          quitting: () => void calls.push('told quitting'),
        });
        life = fake.life;
        signals = fake.signals;
        addCoreMethods(made.registry, {
          life,
          restartWhenIdle: given.restartWhenIdle,
        });
        return life;
      },
    });
    const ctx: CallContext = {
      principal: app,
      scopes: new Set(['core.control', 'launcher']),
      owner: localOwner(1),
      signal: new AbortController().signal,
      audit: () => {},
    };
    const call = async (name: string, params: unknown) => {
      const outcome = await registry.call(name, ctx, params);
      assert.ok('result' in outcome, JSON.stringify(outcome));
      return outcome.result as StopAnswer;
    };
    /** What macOS asks of Offlane through the core's process. */
    const open = (asked: OpenAsked) => opened?.(asked);
    /** The watch for a face looks once, if it still watches. */
    const look = () => lookForFace?.();
    return {
      calls,
      call,
      life: () => life!,
      advance,
      registry,
      open,
      look,
      watching: () => lookForFace !== null,
      /** The process is sent a signal. */
      signal: (name: NodeJS.Signals) => signals?.emit(name),
    };
  }

  test('forced, a running job is stopped and its unfinished file deleted', async () => {
    const dir = fresh();
    const { queue, input, out, writing } = runningQueue(dir);
    const [job] = queue.run('compress-images', {
      files: [input],
      links: [],
      values: {},
    });
    await waitFor(() => writing.length === 1, 'the job is writing');
    const core = await running(dir, queue);
    const refused = await core.call('core.stop', {});
    assert.equal(refused.stopping, false);
    await settle();
    assert.deepEqual(core.calls, []);
    assert.deepEqual(await core.call('core.stop', { force: true }), {
      stopping: true,
    });
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.deepEqual(core.calls, ['held', 'shutdown', 'exit 0']);
    assert.equal(
      queue.list().find((one) => one.id === job.id)?.status,
      'cancelled',
    );
    assert.equal(existsSync(writing[0]), false);
    assert.deepEqual(
      queue.outputsOf(job.id),
      [],
      'nothing it was writing is kept',
    );
    assert.ok(existsSync(out));
  });

  test('a restart starts the new core only once the old one has stopped', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    const core = await running(dir, queue);
    assert.deepEqual(await core.call('core.restart', {}), { stopping: true });
    assert.equal(core.life().restarting, true);
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.deepEqual(core.calls, ['held', 'shutdown', 'relaunch', 'exit 0']);
  });

  test('a newer app’s restart waits for the job under way, taking no new work, then restarts as Restart does', async () => {
    const dir = fresh();
    const { queue, input, writing, finish } = runningQueue(dir);
    const [job] = queue.run('compress-images', {
      files: [input],
      links: [],
      values: {},
    });
    await waitFor(() => writing.length === 1, 'the job is writing');
    const core = await running(dir, queue);
    // New work is refused while it waits: a stand-in for tools.run.
    core.registry.add(
      defineMethod({
        name: 'tools.run',
        scope: 'core.control',
        params: () => ({}),
        run: () => assert.fail('no new work while a restart waits'),
      }),
    );
    assert.deepEqual(await core.call('core.restart', { whenIdle: true }), {
      stopping: true,
      whenIdle: true,
    });
    const held = await core.registry.call(
      'tools.run',
      {
        principal: app,
        scopes: new Set(['core.control']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      },
      {},
    );
    assert.ok('error' in held);
    assert.equal(held.error.message, UPDATING.message);
    core.advance(COUNT_EVERY_MS * 4);
    await settle();
    assert.deepEqual(core.calls, []);
    finish();
    await waitFor(
      () => queue.list().find((one) => one.id === job.id)?.status === 'done',
      'the job finishes',
    );
    core.advance(COUNT_EVERY_MS);
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    // The job was let finish, and the core started again only once stopped.
    assert.deepEqual(core.calls, ['held', 'shutdown', 'relaunch', 'exit 0']);
    assert.equal(queue.outputsOf(job.id).length, 1);
  });

  test('a restart both forced and when idle is refused as it can’t be meant', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    const core = await running(dir, queue);
    const outcome = await core.registry.call(
      'core.restart',
      {
        principal: app,
        scopes: new Set(['core.control']),
        owner: localOwner(1),
        signal: new AbortController().signal,
        audit: () => {},
      },
      { force: true, whenIdle: true },
    );
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.badParams);
    await settle();
    assert.deepEqual(core.calls, []);
  });

  test('a plain stop starts nothing again', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    const core = await running(dir, queue);
    await core.call('core.stop', {});
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.ok(!core.calls.includes('relaunch'));
  });

  test('a quit with a job running stops nothing; forced, it answers, then stops the job and exits with 0', async () => {
    const dir = fresh();
    const { queue, input, writing } = runningQueue(dir);
    const [job] = queue.run('compress-images', {
      files: [input],
      links: [],
      values: {},
    });
    await waitFor(() => writing.length === 1, 'the job is writing');
    const core = await running(dir, queue);
    const quit = async (params: unknown) =>
      (await core.call('core.quit', params)) as unknown as QuitAnswer;
    assert.deepEqual(await quit({}), { stopped: false, jobs: 1, downloads: 0 });
    await settle();
    assert.deepEqual(core.calls, []);
    assert.equal(queue.list()[0].status, 'running');
    assert.deepEqual(await quit({ force: true }), { stopped: true });
    // The caller has its answer before anything of the quit has begun;
    // every client is told next, before the shutdown closes connections.
    assert.deepEqual(core.calls, []);
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.deepEqual(core.calls, [
      'told quitting',
      'held',
      'shutdown',
      'exit 0',
    ]);
    assert.equal(
      queue.list().find((one) => one.id === job.id)?.status,
      'cancelled',
    );
    assert.equal(existsSync(writing[0]), false);
  });

  test('while it quits, Offlane opened again, a link or files start no app and are ignored', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    let stopped!: () => void;
    const core = await running(dir, queue, {
      shutdown: new Promise<void>((resolve) => (stopped = resolve)),
    });
    // Before: opening it again starts the app, as it always has.
    core.open({ kind: 'reopen' });
    assert.deepEqual(core.calls, ['startApp']);
    core.calls.length = 0;
    assert.deepEqual(await core.call('core.quit', {}), { stopped: true });
    // Between the answer and Electron's quit...
    core.open({ kind: 'reopen' });
    await waitFor(() => core.calls.includes('shutdown'), 'the shutdown runs');
    // ...and while the shutdown runs, long after the app could be started
    // again.
    core.advance(60_000);
    core.open({ kind: 'reopen' });
    core.open({ kind: 'link', url: 'offlane://tool/compress-images' });
    core.open({ kind: 'file', path: '/Users/a/b.pdf' });
    stopped();
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.deepEqual(core.calls, [
      'told quitting',
      'held',
      'shutdown',
      'exit 0',
    ]);
  });

  test('SIGTERM, or any quit, also starts no app while it stops', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    let stopped!: () => void;
    const core = await running(dir, queue, {
      shutdown: new Promise<void>((resolve) => (stopped = resolve)),
    });
    assert.deepEqual(await core.call('core.stop', {}), { stopping: true });
    core.open({ kind: 'reopen' });
    await waitFor(() => core.calls.includes('shutdown'), 'the shutdown runs');
    core.open({ kind: 'reopen' });
    stopped();
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.ok(!core.calls.includes('startApp'));
  });

  test('started at login by launchd, a quit ends with 0 and leaves no restart note, even after a restart was asked for', async () => {
    const dir = fresh();
    const { queue, input, writing } = runningQueue(dir);
    queue.run('compress-images', { files: [input], links: [], values: {} });
    await waitFor(() => writing.length === 1, 'the job is writing');
    const core = await running(dir, queue, {
      env: { XPC_SERVICE_NAME: AGENT_LABEL },
      argv: ['/x/Offlane', '--core', '--login'],
    });
    // A newer app's restart, waiting for the job...
    assert.deepEqual(await core.call('core.restart', { whenIdle: true }), {
      stopping: true,
      whenIdle: true,
    });
    // ...is overtaken by the person quitting everything.
    assert.deepEqual(
      (await core.call('core.quit', { force: true })) as unknown,
      { stopped: true },
    );
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    // The bundle's watch, finding the work gone, asks for its restart too
    // late: it is not made.
    core.advance(COUNT_EVERY_MS * 4);
    await settle();
    assert.deepEqual(core.calls, [
      'told quitting',
      'held',
      'shutdown',
      'exit 0',
    ]);
    assert.equal(core.life().restarting, false);
    assert.ok(!existsSync(path.join(dir, 'userData', 'core', RESTART_NOTE)));
  });

  test('SIGTERM ends with 0, and under launchd leaves no restart note, even while a restart stops', async () => {
    for (const restarting of [false, true]) {
      const dir = fresh();
      const { queue } = runningQueue(dir);
      let stopped!: () => void;
      const core = await running(dir, queue, {
        env: { XPC_SERVICE_NAME: AGENT_LABEL },
        argv: ['/x/Offlane', '--core', '--login'],
        shutdown: new Promise<void>((resolve) => (stopped = resolve)),
      });
      if (restarting) {
        assert.deepEqual(await core.call('core.restart', { force: true }), {
          stopping: true,
        });
        await waitFor(() => core.calls.includes('shutdown'), 'it stops');
      }
      core.signal('SIGTERM');
      stopped();
      await waitFor(
        () => core.calls.some((call) => call.startsWith('exit')),
        'the core exits',
      );
      assert.ok(core.calls.includes('exit 0'), core.calls.join(', '));
      assert.ok(!core.calls.includes('relaunch'));
      assert.ok(!existsSync(path.join(dir, 'userData', 'core', RESTART_NOTE)));
    }
  });

  test('with no app or launcher connected, the app is started in the background after the grace', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    const core = await running(dir, queue);
    assert.equal(core.watching(), true);
    core.advance(FACE_GRACE_MS - 1);
    core.look();
    assert.deepEqual(core.calls, []);
    core.advance(1);
    core.look();
    assert.deepEqual(core.calls, ['openApp']);
  });

  test('the app is never started to show the core while it stops, nor once quit', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    let stopped!: () => void;
    const core = await running(dir, queue, {
      shutdown: new Promise<void>((resolve) => (stopped = resolve)),
    });
    assert.deepEqual(await core.call('core.quit', {}), { stopped: true });
    assert.equal(core.watching(), false);
    core.advance(60 * 60_000);
    core.look();
    stopped();
    await waitFor(() => core.calls.includes('exit 0'), 'the core exits');
    assert.ok(!core.calls.includes('openApp'));
  });

  test('the app is never started to show the core in the tests’ hidden mode, nor from a checkout', async () => {
    for (const more of [
      { env: { OFFLANE_HIDDEN: '1' } },
      { packaged: false },
    ]) {
      const dir = fresh();
      const { queue } = runningQueue(dir);
      const core = await running(dir, queue, more);
      assert.equal(core.watching(), false);
      core.advance(60 * 60_000);
      core.look();
      assert.ok(!core.calls.includes('openApp'));
    }
  });

  test('Offlane opened again while no face is connected starts one app, not two', async () => {
    const dir = fresh();
    const { queue } = runningQueue(dir);
    const core = await running(dir, queue);
    core.advance(FACE_GRACE_MS - 1000);
    core.open({ kind: 'reopen' });
    assert.deepEqual(core.calls, ['startApp']);
    // The app it started is waited for, and the grace counted again after.
    core.advance(2000);
    core.look();
    core.advance(FACE_GRACE_MS);
    core.look();
    assert.deepEqual(core.calls, ['startApp']);
  });
});
