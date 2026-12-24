// SPDX-License-Identifier: GPL-3.0-or-later
// The core quitting just after the folder rules changed: put together for
// real, with stand-ins for Electron and the Keychain, and ended by each of
// its ways out. What was changed is on disk by the time the process would
// end, with no half-written file beside it; and a Keychain or disk that
// never answers doesn't keep the process from ending.

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { localOwner } from '../../../shared/core/owner';
import type { Settings } from '../../../shared/types';
import type { CallContext } from '../../../src/api/method';
import {
  composeCore,
  type Core,
  SHUTDOWN_MS,
  type ToolModules,
} from '../../../src/compose';
import type { CoreHost } from '../../../src/electron/process';
import type { CoreElectron } from '../../../src/electron/types';
import { LauncherDatabase } from '../../../src/launcher/database';
import { FOLDER_RULES_FILE } from '../../../src/launcher/db';
import { INDEX_WORKER_FILE } from '../../../src/launcher/fileIndex/client';
import { watchBundle } from '../../../src/lifecycle/bundle';
import { AGENT_LABEL, RESTART_EXIT_CODE } from '../../../src/lifecycle/login';
import type * as MainModule from '../../../src/main';
import { RulesFile } from '../../../src/rules/file';
import { HomeLayoutStore } from '../../../src/storage/home-layout';
import { SettingsStore } from '../../../src/storage/settings';
import { ToolSettings } from '../../../src/storage/tool-settings';
import { REAL_ENTRY, startIndexChild } from '../../fakes/indexChild';

let main: typeof MainModule;
let home = '';
before(async () => {
  // The core's entry reaches Electron's values through src/electron; under
  // plain Node they are stand-ins nothing here calls.
  const load = (Module as unknown as { _load: Function })._load;
  (Module as unknown as { _load: Function })._load = function (
    request: string,
    ...rest: unknown[]
  ) {
    if (request === 'electron') return { app: {}, powerMonitor: { on() {} } };
    return load.call(this, request, ...rest);
  };
  main = require('../../../src/main') as typeof MainModule;
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-rq-')));
});
after(async () => {
  for (const cleanup of cleanups) await cleanup();
  await rm(home, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

const unused = () => {
  throw new Error('Not part of this test.');
};

const noTools: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

const SIGNALS = ['SIGTERM', 'SIGINT'] as const;

/** How long the Keychain takes to answer as the core quits: longer than the
 *  rest of the shutdown, which would otherwise hide a write not waited for. */
const SLOW_MS = 600;

let made = 0;
const cleanups: (() => unknown)[] = [];

/** The core, running as its own process would, on a folder of its own. */
async function running() {
  const dir = path.join(home, `c${(made += 1)}`);
  const userData = path.join(dir, 'userData');
  mkdirSync(userData, { recursive: true });
  const kept = path.join(userData, 'launcher', FOLDER_RULES_FILE);
  let willQuit: ((hold: () => void) => void) | null = null;
  const electronQuit = () => willQuit?.(() => {});
  /** How the Keychain answers: at once, slowly, or never. */
  let answers: () => Promise<unknown> = async () => {};
  const sealer = {
    encrypt: async (text: string) => {
      await answers();
      return Buffer.from(text, 'utf8').reverse();
    },
    decrypt: async (data: Buffer) => {
      await answers();
      return Buffer.from(data).reverse().toString('utf8');
    },
  };
  const electron: CoreElectron = {
    app: {
      version: () => '0.0.0',
      home: dir,
      downloads: path.join(dir, 'Downloads'),
      logs: path.join(dir, 'logs'),
      appPath: dir,
      resourcesPath: dir,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.0.0',
      appForLink: unused,
      quit: electronQuit,
    },
    keychain: { available: async () => true, ...sealer },
    // Only the file index's process is started, as a Node child.
    fork: (file) => {
      if (path.basename(file) !== INDEX_WORKER_FILE) return unused();
      return startIndexChild(REAL_ENTRY) as unknown as ReturnType<
        CoreElectron['fork']
      >;
    },
    shell: { trashItem: unused },
    notifier: { show: () => {}, make: unused },
    clipboard: {
      has: async () => false,
      filePaths: () => [],
      readPng: async () => null,
      readText: async () => '',
      changeCount: () => null,
      readImage: async () => null,
    },
    images: {
      thumbnail: unused,
      appIcon: unused,
      clipThumbnail: unused,
      aspectOf: () => null,
    },
    onWake: () => {},
  };
  /** What was on disk at the moment the process would have ended. */
  type Ended = { code: number; kept: Buffer | null; half: boolean };
  let end!: (ended: Ended) => void;
  const ended = new Promise<Ended>((resolve) => (end = resolve));
  const host: CoreHost = {
    packaged: true,
    getPath: (name) => path.join(dir, name),
    moveProfile: () => {},
    stayOutOfDock: () => {},
    whenReady: async () => {},
    onOpen: () => {},
    onActive: () => {},
    onWillQuit: (listener) => void (willQuit = listener),
    exit: (code) =>
      end({
        code,
        kept: existsSync(kept) ? readFileSync(kept) : null,
        half: existsSync(`${kept}.tmp`),
      }),
  };
  const logged: string[] = [];
  let bundle: MainModule.BundleHooks | null = null;
  // The core listens to this process's own signals: only what it added is
  // called here, as the test runner listens to them too.
  const others = SIGNALS.map((name) => process.listeners(name));
  const { core } = await main.runCore({
    host,
    compose: (options) =>
      composeCore({
        ...options,
        target: 'darwin-arm64',
        tempDir: dir,
        feed: null,
        env: {},
      }),
    electron: () => electron,
    tools: () => noTools,
    openLog: () => ({
      write: (_level, text) => void logged.push(text),
      close: () => {},
    }),
    route: () => {},
    serve: null,
    // Under launchd, which starts it again after a restart, so that nothing
    // is started here.
    env: { XPC_SERVICE_NAME: AGENT_LABEL },
    argv: ['/x/Offlane', '--core'],
    startApp: () => {},
    openApp: async () => {},
    launcherSecret: async () => null,
    shortcutsSecret: async () => null,
    faceClock: { setInterval: () => 1, clearInterval: () => {} },
    bundle: (hooks) => {
      bundle = hooks;
      return watchBundle({ ...hooks, look: () => ({ kind: 'unsure' }) });
    },
  });
  // Stopped already, but for a test that failed before it was.
  cleanups.push(() => core.shutdown());
  const signals = SIGNALS.map((name, at) =>
    process.listeners(name).filter((one) => !others[at].includes(one)),
  );
  const ctx: CallContext = {
    principal: { kind: 'app' },
    scopes: new Set(['core.control', 'launcher']),
    owner: localOwner(1),
    signal: new AbortController().signal,
    audit: () => {},
  };
  return {
    core,
    dir,
    ended,
    logged,
    answer: (how: () => Promise<unknown>) => void (answers = how),
    call: async (name: string) => {
      const outcome = await core.registry.call(name, ctx, { force: true });
      assert.ok('result' in outcome, JSON.stringify(outcome));
    },
    signal: (name: (typeof SIGNALS)[number]) => {
      const mine = signals[SIGNALS.indexOf(name)];
      assert.equal(mine.length, 1);
      for (const one of mine) (one as (signal: string) => void)(name);
    },
    electronQuit,
    updated: () => bundle?.restart(),
    /** The rules as the next core would read them. */
    next: () => {
      const launcher = path.join(userData, 'launcher');
      answers = async () => {};
      const database = new LauncherDatabase({ dir: launcher, sealer });
      return new RulesFile({ dir: launcher, database }).read();
    },
  };
}

type Running = Awaited<ReturnType<typeof running>>;

const rulesOf = (core: Core) => {
  assert.ok(core.launcher);
  return core.launcher.service.folderRules;
};

const ruleNamed = (dir: string, digit: string) => ({
  v: 1 as const,
  id: digit.repeat(32),
  on: false,
  folder: path.join(dir, 'Downloads'),
  match: { name: 'clip' },
  recipeId: 'b'.repeat(32),
  original: 'keep' as const,
});

describe('the folder rules changed just before the core ends', () => {
  const waysOut: [
    name: string,
    leave: (run: Running) => unknown,
    code: number,
  ][] = [
    ['Quit Offlane', (run) => run.call('core.quit'), 0],
    ['Stop', (run) => run.call('core.stop'), 0],
    ['Restart', (run) => run.call('core.restart'), RESTART_EXIT_CODE],
    ['a restart for an update', (run) => run.updated(), RESTART_EXIT_CODE],
    ['SIGTERM', (run) => run.signal('SIGTERM'), 0],
    ['SIGINT', (run) => run.signal('SIGINT'), 0],
    ['Electron’s own quit', (run) => run.electronQuit(), 0],
  ];
  for (const [name, leave, code] of waysOut) {
    test(`are kept through ${name}`, async () => {
      const run = await running();
      const rules = rulesOf(run.core);
      await rules.folderTakeIn(ruleNamed(run.dir, 'a'), 1);
      await rules.flush();
      run.answer(() => new Promise((done) => setTimeout(done, SLOW_MS)));
      // One written at once, and one that would wait a second.
      await rules.pause(true);
      await rules.folderTakeIn(ruleNamed(run.dir, 'c'), 1);
      await leave(run);
      const ended = await run.ended;
      assert.equal(ended.code, code);
      assert.equal(ended.half, false);
      assert.ok(ended.kept);
      const state = await run.next();
      assert.equal(state.paused, true);
      assert.deepEqual(
        state.rules.map(({ rule }) => rule.id[0]),
        ['a', 'c'],
      );
      assert.deepEqual(
        ended.kept,
        readFileSync(
          path.join(run.dir, 'userData', 'launcher', FOLDER_RULES_FILE),
        ),
        'nothing was written after the process would have ended',
      );
    });
  }

  test('never hold it past the limit, where the write hangs', async (t) => {
    const said = t.mock.method(console, 'error', () => {});
    const run = await running();
    const rules = rulesOf(run.core);
    await rules.folderTakeIn(ruleNamed(run.dir, 'a'), 1);
    await rules.flush();
    run.answer(() => new Promise(() => {}));
    await rules.pause(true);
    const from = Date.now();
    await run.call('core.quit');
    const ended = await run.ended;
    assert.equal(ended.code, 0);
    // Its own limit ended the wait, not the one on the whole shutdown.
    assert.ok(Date.now() - from < SHUTDOWN_MS);
    assert.ok(run.logged.includes('Stopped.'), run.logged.join('\n'));
    assert.ok(
      said.mock.calls.some(({ arguments: [line] }) =>
        /Not written in time: .*folder rules/.test(String(line)),
      ),
    );
    // What was kept before is as it was.
    assert.equal((await run.next()).rules.length, 1);
  });

  test('stay gone where the launcher is reset as it quits', async () => {
    const run = await running();
    const rules = rulesOf(run.core);
    await rules.folderTakeIn(ruleNamed(run.dir, 'a'), 1);
    await rules.flush();
    await rules.pause(true);
    await rules.folderTakeIn(ruleNamed(run.dir, 'c'), 1);
    const resetting = run.core.launcher!.service.reset();
    await run.call('core.quit');
    await run.ended;
    await resetting;
    assert.deepEqual((await run.next()).rules, []);
  });
});

test('what the person set is written before the waits as the core quits, and after', async (t) => {
  const run = await running();
  const stores = [SettingsStore, ToolSettings, HomeLayoutStore];
  const flushes = stores.map((store) =>
    t.mock.method(store.prototype as { flush(): void }, 'flush'),
  );
  const counts = () => flushes.map(({ mock }) => mock.callCount());
  const { manager, settings } = run.core.local;
  const file = path.join(run.dir, 'userData', 'settings.json');
  const kept = () =>
    (JSON.parse(readFileSync(file, 'utf8')) as Settings).maxConcurrent;
  const shutdown = manager.shutdown.bind(manager);
  let first: number[] = [];
  let early = 0;
  t.mock.method(manager, 'shutdown', async () => {
    first = counts();
    early = kept();
    // Changed as the downloads stop: the second write has it.
    settings.update({ maxConcurrent: 5 });
    await shutdown();
  });
  settings.update({ maxConcurrent: 4 });
  await run.call('core.quit');
  await run.ended;
  assert.deepEqual(first, [1, 1, 1]);
  assert.equal(early, 4);
  assert.ok(counts().every((count) => count >= 2));
  assert.equal(kept(), 5);
});
