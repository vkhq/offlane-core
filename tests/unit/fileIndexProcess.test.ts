// SPDX-License-Identifier: GPL-3.0-or-later
// The file index in its own process: the core only reads the index and
// tells the process what to do; the process walks, watches and writes. These
// tests run the process's own code either in this process, over a channel
// that behaves as the real one, or as a Node child, as it runs in the app.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { getPriority, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { after, describe, test } from 'node:test';

import {
  type FileIndexProgress,
  MAX_INDEX_FOLDERS,
} from '../../shared/launcher/fileIndex';
import {
  checkFromIndexProcess,
  checkProgress,
  checkToIndexProcess,
  isPlainPath,
} from '../../shared/launcher/fileIndexMessages';
import {
  CANT_START,
  IndexProcess,
  type IndexProcessHandle,
  PING_EVERY_MS,
  PONG_WITHIN_MS,
  RESTART_AFTER_MS,
  STOPPED_WORKING,
} from '../../src/launcher/fileIndex/client';
import type { ReadFolder } from '../../src/launcher/fileIndex/crawl';
import { FileIndexHost } from '../../src/launcher/fileIndex/host';
import {
  INDEX_FILE,
  META,
  openReadOnly,
} from '../../src/launcher/fileIndex/layout';
import { serveIndex } from '../../src/launcher/fileIndex/serve';
import type { Clock } from '../../src/launcher/scheduler';
import { REAL_ENTRY, STAND_IN, startIndexChild } from '../fakes/indexChild';

const root = path.resolve(__dirname, '..', '..');
const made: string[] = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

function newDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'olx-proc-')));
  made.push(dir);
  return dir;
}

function fakeClock(): Clock & { advance(ms: number): void } {
  let now = 1_000_000;
  let waits: { at: number; run: () => void }[] = [];
  return {
    now: () => now,
    wait(ms, then) {
      const one = { at: now + ms, run: then };
      waits.push(one);
      return () => {
        waits = waits.filter((other) => other !== one);
      };
    },
    advance(ms) {
      now += ms;
      const due = waits.filter((one) => one.at <= now);
      waits = waits.filter((one) => one.at > now);
      for (const one of due) one.run();
    },
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits until `ok` holds, for `ms` at most. */
async function until(ok: () => boolean, ms = 20_000): Promise<boolean> {
  const by = Date.now() + ms;
  while (Date.now() < by) {
    if (ok()) return true;
    await pause(10);
  }
  return ok();
}

/** A home of `count` files in folders of a hundred, made up as read, each
 *  folder read `delayMs` after it is asked for. */
function madeUpHome(count: number, delayMs = 0): ReadFolder {
  return async (folder) => {
    if (delayMs > 0) await pause(delayMs);
    const last = path.basename(folder);
    if (!last.startsWith('d')) {
      return Array.from({ length: Math.ceil(count / 100) }, (_, at) => ({
        path: `${folder}/d${at}`,
        folder: true,
        mtime: 1_000 + at,
      }));
    }
    const at = Number(last.slice(1));
    return Array.from(
      { length: Math.max(0, Math.min(100, count - at * 100)) },
      (_, one) => ({
        path: `${folder}/note ${at}-${one}.txt`,
        folder: false,
        mtime: 2_000 + at * 100 + one,
      }),
    );
  };
}

/** `read`, held after its first `reads` folders until `held` settles, so
 *  that a test can stop a look while it is surely part way. */
function heldAfter(
  read: ReadFolder,
  reads: number,
  held: Promise<void>,
): ReadFolder {
  let done = 0;
  return async (folder) => {
    done += 1;
    if (done > reads) await held;
    return read(folder);
  };
}

type Mode = 'ok' | 'crash' | 'deaf' | 'refuse-delete';

/**
 * Starts the process's own code in this process, over a channel that
 * copies each message as the real one does. `mode` makes it end as it is
 * told to start (crash), ignore being asked whether it is there (deaf), or
 * fail to delete.
 */
function inProcess(options: { read?: ReadFolder; mode?: Mode } = {}): {
  fork: () => IndexProcessHandle;
  forks: () => number;
  kills: () => number;
  /** What the core was sent, by type. */
  sent: string[];
  /** Sends the core what the process wouldn't. */
  say: (message: unknown) => void;
} {
  let forks = 0;
  let kills = 0;
  const sent: string[] = [];
  let say: (message: unknown) => void = () => {};
  const fork = (): IndexProcessHandle => {
    forks += 1;
    const mode = options.mode ?? 'ok';
    const toCore: ((message: unknown) => void)[] = [];
    const exits: ((code: number) => void)[] = [];
    let toProcess: (raw: unknown) => void = () => {};
    let ended = false;
    const copy = (message: unknown) => structuredClone(message);
    const exit = (code: number) => {
      if (ended) return;
      ended = true;
      queueMicrotask(() => {
        for (const one of exits) one(code);
      });
    };
    say = (message) => {
      for (const one of toCore) one(copy(message));
    };
    const served = serveIndex(
      {
        send: (message) => {
          if (ended) return;
          queueMicrotask(() => {
            for (const one of toCore) one(copy(message));
          });
        },
        listen: (take) => {
          toProcess = take;
        },
      },
      {
        exit,
        indexer: {
          read: options.read,
          watch: () => () => {},
          freeSpace: async () => 1024 ** 4,
          keeps: async () => () => true,
          breathe: async () => {},
        },
      },
    );
    return {
      postMessage(message) {
        if (ended) return;
        const type = (message as { type: string }).type;
        sent.push(type);
        if (mode === 'crash' && type === 'start') {
          exit(1);
          return;
        }
        if (mode === 'deaf' && type === 'ping') return;
        if (mode === 'refuse-delete' && type === 'delete') {
          say({
            type: 'error',
            message: 'The file index couldn’t be deleted.',
          });
          void served.shutdown();
          return;
        }
        const copied = copy(message);
        queueMicrotask(() => toProcess(copied));
      },
      kill() {
        kills += 1;
        // As the real one does when told to end: it notes where it is.
        void served.shutdown().finally(() => exit(0));
        return true;
      },
      on(event: 'message' | 'exit', listener: (value: never) => void) {
        if (event === 'message') toCore.push(listener as never);
        else exits.push(listener as never);
        return this;
      },
    };
  };
  return {
    fork,
    forks: () => forks,
    kills: () => kills,
    sent,
    say: (message) => say(message),
  };
}

/** A host over the process, with the delay and the access check faked. */
function hostOver(
  fork: () => IndexProcessHandle,
  options: { home?: string; asked?: boolean; clock?: Clock } = {},
) {
  const dir = path.join(newDir(), 'launcher');
  const home = options.home ?? newDir();
  const reports: FileIndexProgress[] = [];
  let asked = options.asked ?? true;
  let worker: IndexProcess | null = null;
  const host = new FileIndexHost({
    dir,
    home,
    folders: () => [],
    asked: () => asked,
    hadFullDisk: () => false,
    sawFullDisk: () => {},
    checkAccess: async () => null,
    clock: options.clock,
    makeWorker: (report) => {
      worker = new IndexProcess({
        fork,
        dir,
        home,
        folders: () => [],
        report: (progress) => {
          reports.push(progress);
          report(progress);
        },
        clock: options.clock,
      });
      return worker;
    },
  });
  return {
    host,
    dir,
    home,
    reports,
    last: () => reports[reports.length - 1],
    worker: () => worker,
    ask: (value: boolean) => {
      asked = value;
    },
  };
}

/** The index's files in `dir`. */
const indexFiles = (dir: string) => {
  try {
    return readdirSync(dir).filter((name) => name.startsWith('file-index'));
  } catch {
    return [];
  }
};

/** How many files and folders the index in `dir` lists, and where a look
 *  stopped part way would carry on from, read as the core reads it. */
function listed(dir: string): { count: number; look: string | null } {
  const sql = openReadOnly(path.join(dir, INDEX_FILE));
  try {
    const { n } = sql.prepare('SELECT count(*) AS n FROM entry').get() as {
      n: number;
    };
    const row = sql
      .prepare('SELECT value FROM meta WHERE key = ?')
      .get(META.look) as { value: string } | undefined;
    return { count: n, look: row?.value ?? null };
  } finally {
    sql.close();
  }
}

describe('the messages between the core and the index’s process', () => {
  test('the process takes only folders it can look in', () => {
    assert.deepEqual(
      checkToIndexProcess({
        type: 'start',
        dir: '/Users/a/Library/Application Support/Offlane/launcher',
        home: '/Users/a',
        folders: ['/Volumes/Archive'],
      }),
      {
        type: 'start',
        dir: '/Users/a/Library/Application Support/Offlane/launcher',
        home: '/Users/a',
        folders: ['/Volumes/Archive'],
        fullDisk: false,
      },
    );
    // Full Disk Access is a plain yes or it is no: anything else never
    // lets the process look inside the media libraries.
    for (const [fullDisk, said] of [
      [true, true],
      [false, false],
      ['true', false],
      [1, false],
      [undefined, false],
    ] as const) {
      const start = checkToIndexProcess({
        type: 'start',
        dir: '/Users/a/Library/Application Support/Offlane/launcher',
        home: '/Users/a',
        folders: [],
        fullDisk,
      });
      assert.equal(start?.type === 'start' && start.fullDisk, said);
      assert.deepEqual(checkToIndexProcess({ type: 'lookAgain', fullDisk }), {
        type: 'lookAgain',
        fullDisk: said,
      });
    }
    for (const bad of [
      'relative/path',
      '/a/../etc',
      '/a/./b',
      '/a//b',
      '/a/',
      '/a\0b',
      `/${'x'.repeat(1100)}`,
      '',
      7,
      null,
    ]) {
      assert.equal(isPlainPath(bad), false, String(bad));
      assert.equal(
        checkToIndexProcess({ type: 'delete', dir: bad }),
        null,
        String(bad),
      );
      assert.equal(
        checkToIndexProcess({ type: 'folders', folders: ['/a', bad] }),
        null,
      );
    }
    assert.equal(
      checkToIndexProcess({
        type: 'folders',
        folders: Array.from(
          { length: MAX_INDEX_FOLDERS + 1 },
          (_, at) => `/f${at}`,
        ),
      }),
      null,
    );
    for (const odd of [null, 'stop', [], { type: 'run' }, { type: 'start' }]) {
      assert.equal(checkToIndexProcess(odd), null);
    }
    // Nothing but the message itself is kept.
    assert.deepEqual(checkToIndexProcess({ type: 'stop', also: 'x' }), {
      type: 'stop',
    });
  });

  test('the core takes only a report it can show', () => {
    const good: FileIndexProgress = {
      state: 'looking',
      files: 48_210,
      bytes: 1_000_000,
      unreadable: 2,
      firstLook: true,
      answers: 'current',
    };
    assert.deepEqual(checkProgress(good), good);
    // A message is kept only with a failure.
    assert.deepEqual(checkProgress({ ...good, message: 'Hello' }), good);
    assert.deepEqual(
      checkProgress({ ...good, state: 'failed', message: 'It failed.' }),
      { ...good, state: 'failed', message: 'It failed.' },
    );
    for (const bad of [
      { ...good, state: 'busy' },
      { ...good, files: -1 },
      { ...good, files: 1.5 },
      { ...good, bytes: Number.POSITIVE_INFINITY },
      { ...good, firstLook: 'yes' },
      { ...good, answers: 'newer' },
      { ...good, state: 'failed', message: 'x'.repeat(201) },
      null,
      [],
    ]) {
      assert.equal(checkProgress(bad), null, JSON.stringify(bad));
      assert.equal(
        checkFromIndexProcess({ type: 'progress', progress: bad }),
        null,
      );
    }
    assert.equal(checkFromIndexProcess({ type: 'ready' }), null);
    assert.equal(
      checkFromIndexProcess({ type: 'error', message: 'x'.repeat(201) }),
      null,
    );
    assert.deepEqual(checkFromIndexProcess({ type: 'ready', ok: true }), {
      type: 'ready',
      ok: true,
    });
  });
});

describe('the index’s process, as the core starts and stops it', () => {
  test('no process while the index is off or hasn’t been asked for', async () => {
    const proc = inProcess();
    const { host, dir, ask } = hostOver(proc.fork, { asked: false });
    await host.sync(true, true);
    await host.lookAgain();
    host.foldersChanged();
    await host.stop();
    assert.equal(proc.forks(), 0);
    assert.deepEqual(indexFiles(dir), []);
    // Asked for, but the launcher off: still none.
    ask(true);
    await host.sync(false);
    assert.equal(proc.forks(), 0);
  });

  test('the process keeps the index, and the core finds files in it', async () => {
    const proc = inProcess({ read: madeUpHome(450) });
    const { host, dir, last, worker } = hostOver(proc.fork);
    await host.sync(true, true);
    assert.equal(proc.forks(), 1);
    assert.ok(await until(() => last()?.state === 'ready'));
    assert.equal(last()?.files, 455);
    const { found } = host.search('note 3-7', null);
    assert.ok(found.some((one) => one.name === 'note 3-7.txt'));
    assert.equal(host.status().files, 455);
    // Looking again goes to the same process.
    await host.lookAgain();
    assert.equal(proc.forks(), 1);
    assert.ok(proc.sent.includes('lookAgain'));
    await host.stop();
    assert.equal(worker()?.alive, false);
    assert.equal(listed(dir).count, 455);
  });

  test('stop notes where a look is, and the next start carries on, listing nothing twice', async () => {
    // The look is held after the home and 50 of its 300 folders, until the
    // process has been told to stop, so the stop always lands part way
    // however fast or slow the machine is.
    let letGo = () => {};
    const held = new Promise<void>((resolve) => {
      letGo = resolve;
    });
    const proc = inProcess({
      read: heldAfter(madeUpHome(30_000, 1), 51, held),
    });
    const { host, dir, last, worker } = hostOver(proc.fork);
    await host.sync(true, true);
    assert.ok(await until(() => (last()?.files ?? 0) >= 3_000));
    const stopping = host.stop();
    assert.ok(await until(() => proc.sent.includes('stop')));
    letGo();
    await stopping;
    assert.equal(worker()?.alive, false);
    assert.ok(proc.sent.includes('stop'));
    const stopped = listed(dir);
    assert.ok(stopped.look, 'where the look was is saved');
    assert.ok(stopped.count < 30_300);
    await host.sync(true, true);
    assert.equal(proc.forks(), 2);
    assert.ok(await until(() => last()?.state === 'ready', 60_000));
    assert.deepEqual(listed(dir), { count: 30_300, look: null });
    await host.stop();
  });

  test('Delete Index during a walk stops it and leaves nothing', async () => {
    const proc = inProcess({ read: madeUpHome(20_000, 1) });
    const { host, dir, last, worker } = hostOver(proc.fork);
    await host.sync(true, true);
    assert.ok(await until(() => (last()?.files ?? 0) >= 1_000));
    assert.ok(indexFiles(dir).length > 0);
    await host.erase();
    assert.deepEqual(indexFiles(dir), []);
    assert.equal(worker()?.alive, false);
    assert.ok(proc.sent.includes('delete'));
    assert.equal(host.status().files, 0);
    // What the core reads finds nothing, and makes nothing.
    assert.deepEqual(host.search('note', null).found, []);
    assert.deepEqual(indexFiles(dir), []);
  });

  test('a delete the process can’t do is said, and the index stays', async () => {
    const proc = inProcess({ read: madeUpHome(100), mode: 'refuse-delete' });
    const { host, dir, last } = hostOver(proc.fork);
    await host.sync(true, true);
    assert.ok(await until(() => last()?.state === 'ready'));
    await assert.rejects(host.erase(), {
      message: 'The file index couldn’t be deleted.',
    });
    assert.ok(indexFiles(dir).length > 0);
  });

  test('where no process can be started, it says so, and deleting is still done', async () => {
    let forks = 0;
    const { host, dir, last } = hostOver(() => {
      forks += 1;
      throw new Error('Offlane is stopping.');
    });
    await host.sync(true, true);
    assert.equal(last()?.state, 'failed');
    assert.equal(last()?.message, CANT_START);
    // What is left of an index goes all the same, once nothing writes it.
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, INDEX_FILE), 'left');
    writeFileSync(path.join(dir, `${INDEX_FILE}-wal`), 'left');
    writeFileSync(path.join(dir, 'apps-index.json'), '[]');
    await host.erase();
    assert.deepEqual(indexFiles(dir), []);
    assert.deepEqual(readdirSync(dir), ['apps-index.json']);
    assert.equal(forks, 2);
  });

  test('one that keeps ending is started again after 1 s, 5 s and 30 s, then left stopped and said so', async () => {
    const clock = fakeClock();
    const proc = inProcess({ mode: 'crash' });
    const { host, last } = hostOver(proc.fork, { clock });
    await host.sync(true, true);
    await settle();
    assert.equal(proc.forks(), 1);
    assert.equal(last()?.state, 'starting');
    for (const [at, waitMs] of RESTART_AFTER_MS.entries()) {
      clock.advance(waitMs - 1);
      await settle();
      assert.equal(proc.forks(), at + 1, `not before ${waitMs} ms`);
      clock.advance(1);
      await settle();
      await settle();
      assert.equal(proc.forks(), at + 2, `again after ${waitMs} ms`);
    }
    assert.equal(last()?.state, 'failed');
    assert.equal(last()?.message, STOPPED_WORKING);
    assert.equal(host.status().state, 'failed');
    assert.equal(host.status().message, STOPPED_WORKING);
    clock.advance(10 * 60_000);
    await settle();
    assert.equal(proc.forks(), 4);
    // The person asking to look again tries afresh.
    await host.lookAgain();
    await settle();
    assert.equal(proc.forks(), 5);
  });

  test('a process started again is told the same Full Disk Access', async () => {
    const clock = fakeClock();
    const starts: unknown[] = [];
    let forks = 0;
    const fork = (): IndexProcessHandle => {
      forks += 1;
      const exits: ((code: number) => void)[] = [];
      return {
        postMessage(message) {
          const { type } = message as { type: string };
          if (type === 'start' || type === 'lookAgain') starts.push(message);
          // The first ends as it is told to start.
          if (type === 'start' && forks === 1) {
            queueMicrotask(() => {
              for (const one of exits) one(1);
            });
          }
        },
        kill: () => true,
        on(event: 'message' | 'exit', listener: (value: never) => void) {
          if (event === 'exit') exits.push(listener as never);
          return this;
        },
      };
    };
    const worker = new IndexProcess({
      fork,
      dir: '/nowhere/launcher',
      home: '/nowhere',
      folders: () => [],
      report: () => {},
      clock,
    });
    void worker.start(true);
    await settle();
    clock.advance(RESTART_AFTER_MS[0]);
    await settle();
    assert.equal(forks, 2);
    worker.lookAgain(false);
    assert.deepEqual(
      starts.map((one) => (one as { fullDisk: boolean }).fullDisk),
      [true, true, false],
    );
    assert.deepEqual(
      starts.map((one) => (one as { type: string }).type),
      ['start', 'start', 'lookAgain'],
    );
  });

  test('one that stops answering is ended and started again', async () => {
    const clock = fakeClock();
    const proc = inProcess({ read: madeUpHome(100), mode: 'deaf' });
    const { host, last } = hostOver(proc.fork, { clock });
    await host.sync(true, true);
    assert.ok(await until(() => last()?.state === 'ready'));
    // Anything it says shows it is there: only silence counts.
    clock.advance(PING_EVERY_MS);
    await settle();
    assert.ok(proc.sent.includes('ping'));
    assert.equal(proc.kills(), 0);
    clock.advance(PONG_WITHIN_MS);
    await settle();
    assert.equal(proc.kills(), 1);
    await settle();
    clock.advance(RESTART_AFTER_MS[0]);
    await settle();
    assert.equal(proc.forks(), 2);
    await host.stop();
  });

  test('what the process says that it shouldn’t is left alone', async () => {
    const proc = inProcess({ read: madeUpHome(100) });
    const { host, last, reports } = hostOver(proc.fork);
    await host.sync(true, true);
    assert.ok(await until(() => last()?.state === 'ready'));
    const before = reports.length;
    proc.say({
      type: 'progress',
      progress: { ...last(), files: -5 },
    });
    proc.say({ type: 'progress', progress: { ...last(), state: 'pwned' } });
    proc.say({ type: 'deleted', extra: '/etc/passwd' });
    proc.say('nonsense');
    await settle();
    assert.equal(reports.length, before);
    assert.equal(host.status().files, 101);
    await host.stop();
  });

  test('the core’s connection to the index can’t write it', async () => {
    const proc = inProcess({ read: madeUpHome(100) });
    const { host, dir, last } = hostOver(proc.fork);
    await host.sync(true, true);
    assert.ok(await until(() => last()?.state === 'ready'));
    const sql = openReadOnly(path.join(dir, INDEX_FILE));
    try {
      assert.throws(() =>
        sql.exec("INSERT INTO meta (key, value) VALUES ('x', 'y')"),
      );
      assert.throws(() => sql.exec('DELETE FROM entry'));
      assert.throws(() => sql.exec('CREATE TABLE more (x)'));
    } finally {
      sql.close();
    }
    assert.equal(listed(dir).count, 101);
    await host.stop();
  });
});

describe(
  'the index’s process as a process of its own',
  { timeout: 240_000 },
  () => {
    test('it runs at the lowest priority, answers, and deletes only the index', async () => {
      const dir = newDir();
      writeFileSync(path.join(dir, INDEX_FILE), 'old');
      writeFileSync(path.join(dir, 'file-index.db'), 'older');
      writeFileSync(path.join(dir, 'file-index-9.db-wal'), 'newer');
      writeFileSync(path.join(dir, 'settings-index.json'), '{}');
      const child = startIndexChild(REAL_ENTRY);
      const said: unknown[] = [];
      child.on('message', (message) => said.push(message));
      const exited = new Promise<number>((resolve) =>
        child.on('exit', resolve),
      );
      child.postMessage({ type: 'ping' });
      assert.ok(await until(() => said.length > 0));
      assert.deepEqual(said[0], { type: 'pong' });
      assert.equal(getPriority(child.pid), 19);
      child.postMessage({ type: 'delete', dir });
      assert.equal(await exited, 0);
      assert.deepEqual(said[1], { type: 'deleted' });
      assert.deepEqual(readdirSync(dir), ['settings-index.json']);
    });

    test('told to end, it ends within a second', async () => {
      const child = startIndexChild(REAL_ENTRY);
      const said: unknown[] = [];
      child.on('message', (message) => said.push(message));
      const exited = new Promise<number>((resolve) =>
        child.on('exit', resolve),
      );
      child.postMessage({ type: 'ping' });
      assert.ok(await until(() => said.length > 0));
      const at = performance.now();
      child.kill();
      assert.equal(await exited, 0);
      assert.ok(performance.now() - at < 1_500);
    });

    test('ended mid-walk, it is started again and carries on, listing nothing twice', async () => {
      let child: ReturnType<typeof startIndexChild> | null = null;
      let forks = 0;
      const { host, dir, last } = hostOver(() => {
        forks += 1;
        child = startIndexChild(STAND_IN, {
          FAKE_INDEX: 'wide',
          FAKE_INDEX_FILES: '60000',
          FAKE_INDEX_BREATHE_MS: forks === 1 ? '50' : '0',
        });
        return child;
      });
      await host.sync(true, true);
      assert.ok(await until(() => (last()?.files ?? 0) >= 25_000, 60_000));
      // Ended outright, as a crash would: nothing is saved on the way out.
      process.kill((child as unknown as { pid: number }).pid, 'SIGKILL');
      assert.ok(await until(() => forks === 2, 10_000), 'started again');
      assert.ok(await until(() => last()?.state === 'ready', 120_000));
      assert.deepEqual(listed(dir), { count: 60_060, look: null });
      await host.stop();
    });

    test('the core’s searches stay quick while a walk of 500,000 files runs in the process', async () => {
      const { host, last } = hostOver(() =>
        startIndexChild(STAND_IN, { FAKE_INDEX: 'wide' }),
      );
      await host.sync(true, true);
      assert.ok(await until(() => (last()?.files ?? 0) >= 50_000, 120_000));
      // The best of a few rounds, as the whole suite runs at once.
      let best = Number.POSITIVE_INFINITY;
      let during = false;
      for (let round = 0; round < 3 && best > 50; round += 1) {
        const times: number[] = [];
        for (let at = 0; at < 40; at += 1) {
          const started = performance.now();
          host.search(`report ${at * 7}-`, null);
          host.newest(20, null);
          times.push(performance.now() - started);
          await pause(5);
        }
        during ||= last()?.state === 'looking';
        times.sort((a, b) => a - b);
        best = Math.min(best, times[Math.floor(times.length * 0.95)]);
      }
      assert.ok(during, 'measured while the walk ran');
      assert.ok(best <= 50, `95th percentile ${best.toFixed(1)} ms`);
      await host.stop();
    });
  },
);

describe('what the core loads', () => {
  /** Every file of the core's own reached from `entry` by what it imports
   *  as values (an import of types only loads nothing). */
  function reached(entry: string): Set<string> {
    const seen = new Set<string>();
    const queue = [entry];
    while (queue.length > 0) {
      const file = queue.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      const text = readFileSync(file, 'utf8');
      const imports = text.matchAll(
        /^(?:import|export)\s+(type\s+)?(?:[^'";]*?\sfrom\s+)?['"](\.{1,2}\/[^'"]+)['"]/gms,
      );
      for (const [, typeOnly, spec] of imports) {
        if (typeOnly) continue;
        const base = path.resolve(path.dirname(file), spec);
        for (const candidate of [
          `${base}.ts`,
          `${base}.tsx`,
          path.join(base, 'index.ts'),
          base,
        ]) {
          try {
            if (readFileSync(candidate)) {
              queue.push(candidate);
              break;
            }
          } catch {
            // Not this one.
          }
        }
      }
    }
    return seen;
  }

  const fileIndex = path.join(root, 'src', 'launcher', 'fileIndex');
  const NATIVE = path.join(root, 'src', 'native', 'fileIndex.ts');
  const WRITES = ['crawl', 'watch', 'writer', 'indexer', 'convert', 'serve'];

  test('the core never loads what walks, watches or writes the index', () => {
    for (const entry of ['src/index.ts', 'src/main.ts']) {
      const files = reached(path.join(root, entry));
      assert.ok(files.has(path.join(fileIndex, 'client.ts')), entry);
      assert.ok(files.has(path.join(fileIndex, 'reader.ts')), entry);
      for (const name of WRITES) {
        assert.ok(
          !files.has(path.join(fileIndex, `${name}.ts`)),
          `${entry} loads ${name}.ts`,
        );
      }
      assert.ok(!files.has(NATIVE), `${entry} loads the native part`);
    }
  });

  test('the index’s process loads them, and its native part', () => {
    const files = reached(REAL_ENTRY);
    for (const name of WRITES) {
      assert.ok(files.has(path.join(fileIndex, `${name}.ts`)), name);
    }
    assert.ok(files.has(NATIVE));
  });

  test('nothing else names the native part’s file', () => {
    const named: string[] = [];
    const look = (folder: string) => {
      for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const full = path.join(folder, entry.name);
        if (entry.isDirectory()) look(full);
        else if (
          /\.tsx?$/.test(entry.name) &&
          full !== NATIVE &&
          /file_index\.node|native\/fileIndex['"]/.test(
            readFileSync(full, 'utf8'),
          )
        ) {
          named.push(path.relative(root, full));
        }
      }
    };
    look(path.join(root, 'src'));
    look(path.join(root, 'shared'));
    assert.deepEqual(named.sort(), [
      'src/launcher/fileIndex/crawl.ts',
      'src/launcher/fileIndex/process.ts',
      'src/launcher/fileIndex/watch.ts',
    ]);
  });
});
