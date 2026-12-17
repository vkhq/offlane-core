// SPDX-License-Identifier: GPL-3.0-or-later
// What the core counts for itself: its start, each tool's run as it ends
// and toolkits installed, removed or updated. Each test here is of what
// may be said and, more, of what never is: a file's name, a folder, why a
// run failed, or anything of the AI app that started it. Nothing goes on
// the network: requests are kept by the test.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { toolkitMethods } from '../../../src/methods/toolkits';
import { InstallCanceled } from '../../../src/toolkits/installer';
import {
  type RunEnded,
  ToolQueue,
  type ToolHandler,
} from '../../../src/tools/queue';
import { createUsageService } from '../../../src/usage';
import {
  coreStart,
  createUsageEmitter,
  runSource,
  toolkitInstallAction,
  toolRunParams,
} from '../../../src/usage/emit';
import { QUEUE_FILE, RECENT_FILE } from '../../../src/usage/queue';
import {
  SEND_AFTER_MS,
  type CollectBody,
  type UsageFetch,
} from '../../../src/usage/send';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import type { ToolkitStatus } from '../../../shared/toolkits';
import { TOOL_IDS } from '../../../shared/usage/catalogue';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'usage-emit-')));
after(() => rmSync(root, { recursive: true, force: true }));

const START = 1_800_000_000_000;
const TOOL = TOOL_IDS[0];

/** An AI app, named as a person might name one. */
const GRANT: Principal = {
  kind: 'grant',
  grant: 'grant-7f3a9c',
  name: 'Secret Assistant',
};

/** Why a run or an install failed, in words that name a file. */
const PATH_ERROR = '/Users/someone/Secret Plans/report.pdf could not be read';

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 400; tries += 1) {
    if (done()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`never happened: ${what}`);
}

/** Lets what was begun settle, where the point is that nothing follows. */
const pause = () => new Promise((resolve) => setTimeout(resolve, 60));

let made = 0;
const fresh = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A usage service over a folder, a clock and a network the test holds,
 *  and the core's own events going to it. */
function rig(options: { quiet?: () => boolean } = {}) {
  const dir = path.join(fresh(), 'usage');
  let at = START;
  let timers: { due: number; run: () => void }[] = [];
  const calls: { text: string; body: CollectBody }[] = [];
  const fetch: UsageFetch = (_url, init) => {
    calls.push({ text: init.body, body: JSON.parse(init.body) as CollectBody });
    return Promise.resolve({ ok: true, status: 204 });
  };
  const service = createUsageService({
    dir,
    config: async () => ({
      measurementId: 'G-TEST',
      apiSecret: 'test-secret',
      env: 'prod',
    }),
    fetch,
    now: () => at,
    timers: {
      set: (run, ms) => {
        const timer = { due: at + ms, run };
        timers.push(timer);
        return timer;
      },
      clear: (handle) => {
        timers = timers.filter((timer) => timer !== handle);
      },
    },
    about: () => ({
      properties: {
        app_version: '1.2.3',
        core_version: '1.6.7',
        macos: '15',
        arch: 'arm64',
        locale: 'en-GB',
      },
      country: 'GB',
      osVersion: '15.1',
      language: 'en-GB',
    }),
    makeId: () => '3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b',
  });
  const emitter = createUsageEmitter({ usage: service, ...options });
  return {
    dir,
    service,
    emitter,
    calls,
    files: () => (existsSync(dir) ? readdirSync(dir).sort() : null),
    /** Everything in the folder, as one text to look through. A file is
     *  written whole under a temporary name and then renamed, so one with
     *  that name is passed over: its text is read under the real name. A
     *  file deleted between the listing and the read holds nothing. */
    kept: () =>
      (existsSync(dir) ? readdirSync(dir) : [])
        .filter((name) => !name.endsWith('.tmp'))
        .map((name) => {
          try {
            return readFileSync(path.join(dir, name), 'utf8');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
            throw error;
          }
        })
        .join('\n'),
    /** Waits until what was sent is written down: the sent events' file
     *  there, the waiting events' file gone and no write half done. The
     *  request is answered before the files are written again. */
    async written() {
      await until(() => {
        const names = existsSync(dir) ? readdirSync(dir) : [];
        return (
          names.includes(RECENT_FILE) &&
          !names.includes(QUEUE_FILE) &&
          !names.some((name) => name.endsWith('.tmp'))
        );
      }, 'the sent events written');
    },
    queued: async () => (await service.state()).queued,
    /** Waits until so many events wait to be sent. */
    async waiting(count: number) {
      for (let tries = 0; tries < 400; tries += 1) {
        if ((await service.state()).queued >= count) return;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.fail(`never ${count} events waiting`);
    },
    /** Sends what waits, and gives every event that went, in order. */
    async sent() {
      const before = calls.length;
      at += SEND_AFTER_MS;
      for (const timer of timers.splice(0)) timer.run();
      await until(() => calls.length > before, 'a request');
      return calls.flatMap((call) => call.body.events);
    },
  };
}

/** A queue with one real tool's id, whose run does as `how` says. */
function queueOf(
  how: 'ends' | 'fails' | 'waits',
  options: { concurrency?: number } = {},
) {
  const dir = fresh();
  const input = path.join(dir, 'holiday-in-rome.mov');
  writeFileSync(input, 'x');
  const handler: ToolHandler = {
    options: {},
    run: ({ signal }) => {
      if (how === 'ends') return Promise.resolve();
      if (how === 'fails') return Promise.reject(new Error(PATH_ERROR));
      return new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Cancelled')));
      });
    },
  };
  const queue = new ToolQueue({
    handlers: new Map([[TOOL, handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => dir,
    ...options,
  });
  const ended: RunEnded[] = [];
  queue.on('run-ended', (run) => ended.push(run));
  return {
    dir,
    queue,
    ended,
    request: { files: [input], links: [], values: {} },
  };
}

const page = { owner: localOwner(7), by: { kind: 'app' } as const };
const aiApp = { owner: ownerKey('c9', '0'), by: GRANT };

describe('where a run is said to be from', () => {
  test('an AI app’s is mcp, the core’s own is the launcher’s, a page’s is the window’s', () => {
    assert.equal(runSource({ by: 'grant', own: false }), 'mcp');
    assert.equal(runSource({ by: 'app', own: true }), 'launcher');
    assert.equal(runSource({ by: 'launcher', own: false }), 'launcher');
    assert.equal(runSource({ by: 'app', own: false }), 'window');
  });

  test('a run’s values are its tool, its source, how it ended and a range of time', () => {
    assert.deepEqual(
      toolRunParams({
        toolId: TOOL,
        status: 'done',
        ms: 12_345,
        by: 'app',
        own: false,
      }),
      { tool_id: TOOL, source: 'window', outcome: 'done', duration: '5-30s' },
    );
    // A time that makes no sense is still one of the ranges.
    assert.equal(
      toolRunParams({
        toolId: TOOL,
        status: 'cancelled',
        ms: Number.NaN,
        by: 'app',
        own: true,
      }).duration,
      '<1s',
    );
  });
});

describe('how the core says it was started', () => {
  test('at login, by the app, or again after a restart', () => {
    assert.equal(coreStart({ login: true, restarted: false }), 'login');
    assert.equal(coreStart({ login: false, restarted: false }), 'app');
    assert.equal(coreStart({ login: true, restarted: true }), 'restart');
    assert.equal(coreStart({ login: false, restarted: true }), 'restart');
  });
});

describe('what the queue tells of a run that ended', () => {
  test('one for each way of ending, with the kind of caller and nothing else of it', async () => {
    const done = queueOf('ends');
    done.queue.run(TOOL, done.request, page);
    await until(() => done.ended.length === 1, 'a run done');
    assert.deepEqual(Object.keys(done.ended[0]).sort(), [
      'by',
      'ms',
      'own',
      'status',
      'toolId',
    ]);
    assert.deepEqual(
      { ...done.ended[0], ms: 0 },
      { toolId: TOOL, status: 'done', ms: 0, by: 'app', own: false },
    );

    const failed = queueOf('fails');
    failed.queue.run(TOOL, failed.request, aiApp);
    await until(() => failed.ended.length === 1, 'a run failed');
    assert.equal(failed.ended[0].status, 'failed');
    assert.equal(failed.ended[0].by, 'grant');
    // The job the page is shown has the words; what is counted hasn't.
    assert.equal(failed.queue.list()[0].error, PATH_ERROR);
    const told = JSON.stringify(failed.ended);
    for (const secret of [
      PATH_ERROR,
      'Secret',
      'holiday',
      GRANT.grant,
      failed.dir,
      failed.queue.list()[0].id,
    ]) {
      assert.ok(!told.includes(secret), secret);
    }

    const cancelled = queueOf('waits');
    const [job] = cancelled.queue.run(TOOL, cancelled.request);
    await until(
      () => cancelled.queue.list()[0].status === 'running',
      'a run under way',
    );
    cancelled.queue.cancel(job.id);
    await until(() => cancelled.ended.length === 1, 'a run cancelled');
    assert.deepEqual(
      { ...cancelled.ended[0], ms: 0 },
      { toolId: TOOL, status: 'cancelled', ms: 0, by: 'app', own: true },
    );
    await pause();
    for (const each of [done, failed, cancelled]) {
      assert.equal(each.ended.length, 1);
    }
  });

  test('a run cancelled while it waited its turn took no time', async () => {
    const q = queueOf('waits', { concurrency: 1 });
    const [first] = q.queue.run(TOOL, q.request, page);
    const [second] = q.queue.run(TOOL, q.request, page);
    q.queue.cancel(second.id);
    assert.deepEqual(q.ended, [
      { toolId: TOOL, status: 'cancelled', ms: 0, by: 'app', own: false },
    ]);
    q.queue.cancel(first.id);
    await until(() => q.ended.length === 2, 'the first cancelled');
  });

  test('a listener that fails changes nothing of how the run ended', async () => {
    const q = queueOf('ends');
    q.queue.on('run-ended', () => {
      throw new Error('counting broke');
    });
    const errors: unknown[] = [];
    const real = console.error;
    console.error = (...args: unknown[]) => void errors.push(args);
    try {
      q.queue.run(TOOL, q.request, page);
      await until(() => q.ended.length === 1, 'a run done');
      await pause();
    } finally {
      console.error = real;
    }
    assert.equal(q.queue.list()[0].status, 'done');
    assert.equal(errors.length, 1);
  });
});

describe('runs, counted once the person shares usage data', () => {
  test('one tool_run for each ending, with its source and a range of time', async () => {
    const r = rig();
    await r.service.set(true);
    const runs = [
      { q: queueOf('ends'), who: page },
      { q: queueOf('fails'), who: aiApp },
      { q: queueOf('waits'), who: undefined },
    ];
    for (const { q, who } of runs) {
      q.queue.on('run-ended', (run) => r.emitter.toolRun(run));
      const [job] = q.queue.run(TOOL, q.request, who);
      if (q === runs[2].q) {
        await until(
          () => q.queue.list()[0].status === 'running',
          'a run under way',
        );
        q.queue.cancel(job.id);
      }
      await until(() => q.ended.length === 1, 'a run ended');
    }
    // The turning on, and one for each run.
    await r.waiting(4);
    const events = (await r.sent()).filter(({ name }) => name === 'tool_run');
    assert.deepEqual(
      events.map(({ params }) => [params.source, params.outcome]),
      [
        ['window', 'done'],
        ['mcp', 'failed'],
        ['launcher', 'cancelled'],
      ],
    );
    for (const { params } of events) {
      // The run's four values, and what the core adds to every event.
      assert.deepEqual(Object.keys(params).sort(), [
        'duration',
        'engagement_time_msec',
        'face',
        'outcome',
        'session_id',
        'source',
        'tool_id',
      ]);
      assert.equal(params.tool_id, TOOL);
      assert.equal(params.duration, '<1s');
      assert.equal(params.face, 'core');
      // Nobody was looking: a run ends when it ends.
      assert.equal(params.engagement_time_msec, 1);
    }
  });

  test('an AI app’s run that fails on a file says mcp, and nothing of the app, the file or why', async () => {
    const r = rig();
    await r.service.set(true);
    const q = queueOf('fails');
    q.queue.on('run-ended', (run) => r.emitter.toolRun(run));
    const [job] = q.queue.run(TOOL, q.request, aiApp);
    await until(() => q.ended.length === 1, 'a run failed');
    await r.waiting(2);
    const kept = r.kept();
    const events = await r.sent();
    assert.deepEqual(
      events.map(({ name }) => name),
      ['usage_on', 'tool_run'],
    );
    assert.equal(events[1].params.source, 'mcp');
    assert.equal(events[1].params.outcome, 'failed');
    await r.written();
    const everything = [
      kept,
      r.kept(),
      ...r.calls.map((call) => call.text),
      JSON.stringify(await r.service.recent()),
    ].join('\n');
    for (const secret of [
      GRANT.grant,
      GRANT.name,
      'Secret',
      'grant',
      'report.pdf',
      '/Users',
      'could not be read',
      'holiday',
      '.mov',
      q.dir,
      job.id,
    ]) {
      assert.ok(!everything.includes(secret), secret);
    }
  });

  test('nothing is kept or sent while sharing is off, and no folder is made', async () => {
    const r = rig();
    await r.service.start();
    const q = queueOf('fails');
    q.queue.on('run-ended', (run) => r.emitter.toolRun(run));
    q.queue.run(TOOL, q.request, aiApp);
    await until(() => q.ended.length === 1, 'a run failed');
    r.emitter.coreStarted('app');
    r.emitter.toolkit('media', 'install', 'done');
    await pause();
    assert.equal(await r.queued(), 0);
    assert.equal(r.files(), null);
    assert.equal(r.calls.length, 0);
  });

  test('nothing is left of them once sharing is turned off', async () => {
    const r = rig();
    await r.service.set(true);
    r.emitter.coreStarted('login');
    r.emitter.toolRun({
      toolId: TOOL,
      status: 'done',
      ms: 10,
      by: 'app',
      own: true,
    });
    await r.waiting(3);
    assert.equal(await r.queued(), 3);
    await r.service.set(false);
    assert.deepEqual(r.files(), ['consent.json']);
    assert.ok(!r.kept().includes('tool_run'));
    r.emitter.toolRun({
      toolId: TOOL,
      status: 'done',
      ms: 10,
      by: 'app',
      own: true,
    });
    await pause();
    assert.deepEqual(r.files(), ['consent.json']);
    assert.equal(await r.queued(), 0);
    assert.equal(r.calls.length, 0);
  });

  test('a tool, a toolkit or a start that isn’t one of those listed is dropped whole', async () => {
    const r = rig();
    await r.service.set(true);
    const hostile = [
      '/Users/someone/Secret Plans/report.pdf',
      '~/Documents/tax.pdf',
      'https://example.com/private?token=abc',
      'someone@example.com',
      'x'.repeat(500),
      '',
    ];
    for (const value of hostile) {
      r.emitter.toolRun({
        toolId: value,
        status: 'done',
        ms: 10,
        by: 'app',
        own: false,
      });
      r.emitter.toolRun({
        toolId: TOOL,
        status: value as 'done',
        ms: 10,
        by: 'app',
        own: false,
      });
      r.emitter.toolkit(value, 'install', 'done');
      r.emitter.toolkit('media', value as 'install', 'done');
      r.emitter.toolkit('media', 'install', value as 'done');
      r.emitter.coreStarted(value as 'app');
    }
    await pause();
    // Only the turning on.
    assert.equal(await r.queued(), 1);
    const kept = r.kept();
    for (const value of hostile.filter(Boolean)) {
      assert.ok(!kept.includes(value), value);
    }
    assert.deepEqual(
      (await r.sent()).map(({ name }) => name),
      ['usage_on'],
    );
  });

  test('the core’s start and a toolkit’s install are counted as they are', async () => {
    const r = rig();
    await r.service.set(true);
    r.emitter.coreStarted('restart');
    r.emitter.toolkit('media', 'update', 'cancelled');
    await r.waiting(3);
    const events = await r.sent();
    const values = ({ params }: (typeof events)[number]) => {
      const { session_id, engagement_time_msec, ...rest } = params;
      assert.equal(typeof session_id, 'number');
      assert.equal(engagement_time_msec, 1);
      return rest;
    };
    assert.deepEqual(
      events.slice(1).map((event) => [event.name, values(event)]),
      [
        ['core_started', { start: 'restart', face: 'core' }],
        [
          'toolkit_action',
          { id: 'media', action: 'update', outcome: 'cancelled', face: 'core' },
        ],
      ],
    );
  });

  test('nothing is counted while the core stops, and a service that fails stops nothing', async () => {
    let quiet = false;
    const r = rig({ quiet: () => quiet });
    await r.service.set(true);
    quiet = true;
    r.emitter.toolRun({
      toolId: TOOL,
      status: 'cancelled',
      ms: 10,
      by: 'app',
      own: false,
    });
    r.emitter.toolkit('media', 'install', 'cancelled');
    await pause();
    assert.equal(await r.queued(), 1);

    const broken = createUsageEmitter({
      usage: {
        record: () => {
          throw new Error('broke');
        },
      },
    });
    broken.coreStarted('app');
    const rejecting = createUsageEmitter({
      usage: { record: () => Promise.reject(new Error('broke')) },
      quiet: () => {
        throw new Error('broke');
      },
    });
    rejecting.toolkit('media', 'remove', 'done');
    await pause();
  });
});

describe('toolkits, counted as they are installed, updated and removed', () => {
  const status = (
    more: Partial<Pick<ToolkitStatus, 'installed' | 'install'>> = {},
  ) => ({ installed: null, install: { state: 'idle' } as const, ...more });
  const installed = (source: 'user' | 'development') => ({
    variant: 'standard',
    version: '1.0',
    size: null,
    source,
  });

  test('an install is a first one or a switch; the same build again is an update', () => {
    assert.equal(toolkitInstallAction(undefined, undefined), 'install');
    assert.equal(toolkitInstallAction(status(), 'standard'), 'install');
    const has = status({ installed: installed('user') });
    assert.equal(toolkitInstallAction(has, undefined), 'update');
    assert.equal(toolkitInstallAction(has, 'standard'), 'update');
    assert.equal(toolkitInstallAction(has, 'all-codecs'), 'install');
    // A checkout's own build was never installed by the person.
    assert.equal(
      toolkitInstallAction(
        status({ installed: installed('development') }),
        undefined,
      ),
      'install',
    );
    // One that failed before is tried anew.
    assert.equal(
      toolkitInstallAction(
        status({ install: { state: 'error', message: PATH_ERROR } }),
        undefined,
      ),
      'install',
    );
  });

  test('asked again while it installs, it isn’t counted twice', () => {
    for (const install of [
      { state: 'downloading', received: 1, total: null },
      { state: 'verifying' },
      { state: 'extracting' },
      { state: 'checking' },
    ] as const) {
      assert.equal(toolkitInstallAction(status({ install }), undefined), null);
    }
  });

  /** The methods over toolkits that do as the test says, with what was
   *  counted. */
  function methods() {
    const counted: unknown[][] = [];
    let list: ToolkitStatus[] = [];
    let fail: Error | null = null;
    const all = toolkitMethods({
      toolkits: {
        list: () => list,
        install: async () => {
          if (fail) throw fail;
        },
        cancel: () => {},
        remove: async () => {
          if (fail) throw fail;
        },
        checkForUpdates: async () => {},
      },
      usage: { toolkit: (...args) => void counted.push(args) },
    });
    const principal: Principal = { kind: 'app' };
    const ctx: CallContext = {
      principal,
      scopes: scopesFor(principal),
      owner: localOwner(1),
      signal: new AbortController().signal,
      audit: () => {},
    };
    return {
      counted,
      call: (name: string, params: unknown) =>
        Promise.resolve(
          all.find((method) => method.name === name)!.run(ctx, params),
        ),
      stands: (now: Partial<ToolkitStatus>[]) => {
        list = now as ToolkitStatus[];
      },
      fails: (error: Error | null) => {
        fail = error;
      },
    };
  }

  test('each install, update and removal says its toolkit and how it went, never why', async () => {
    const m = methods();
    await m.call('toolkits.install', { id: 'media' });
    m.stands([{ id: 'media', ...status({ installed: installed('user') }) }]);
    await m.call('toolkits.install', { id: 'media' });
    await m.call('toolkits.remove', { id: 'media' });

    m.fails(new Error(PATH_ERROR));
    await assert.rejects(m.call('toolkits.install', { id: 'media' }));
    await assert.rejects(m.call('toolkits.remove', { id: 'media' }));
    m.fails(new InstallCanceled());
    await assert.rejects(m.call('toolkits.install', { id: 'pdf' }));

    // Already installing: the ask that began it is the one counted.
    m.fails(null);
    m.stands([{ id: 'ocr', ...status({ install: { state: 'verifying' } }) }]);
    await m.call('toolkits.install', { id: 'ocr' });

    assert.deepEqual(m.counted, [
      ['media', 'install', 'done'],
      ['media', 'update', 'done'],
      ['media', 'remove', 'done'],
      ['media', 'update', 'failed'],
      ['media', 'remove', 'failed'],
      ['pdf', 'install', 'cancelled'],
    ]);
  });

  test('a toolkit that isn’t one is refused before anything is counted', async () => {
    const m = methods();
    assert.throws(() =>
      toolkitMethods({ toolkits: {} as never })
        .find((method) => method.name === 'toolkits.install')!
        .params({ id: '/Users/someone/Secret Plans' }),
    );
    await m.call('toolkits.cancel', { id: 'media' });
    await m.call('toolkits.checkUpdates', undefined);
    await m.call('toolkits.list', undefined);
    assert.deepEqual(m.counted, []);
  });
});
