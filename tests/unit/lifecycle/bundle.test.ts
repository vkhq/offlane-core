// SPDX-License-Identifier: GPL-3.0-or-later
// The app beneath a running core: a new version put in its place, or the
// app moved to the Trash (src/lifecycle/bundle.ts), and how the core's own
// process acts on each (src/main.ts).
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { defineMethod } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { composeCore, type Core } from '../../../src/compose';
import { bundledTools } from '../../../src/tools/registry';
import type { CoreElectron, CoreFork } from '../../../src/electron/types';
import type { CoreHost } from '../../../src/electron/process';
import {
  appBundle,
  type BundleClock,
  type BundleIdentity,
  type BundleLook,
  type BundleWatchDeps,
  compareBundle,
  COUNT_EVERY_MS,
  heldWork,
  LOOK_EVERY_MS,
  NEW_WORK,
  noteUpdate,
  plistBuild,
  plistVersion,
  runningVersion,
  SETTLE_MS,
  takeUpdateNote,
  UPDATE_NOTE,
  SUSPEND_AFTER_MS,
  UPDATING,
  watchBundle,
  type WorkUnderWay,
  workersFromOwnBundle,
} from '../../../src/lifecycle/bundle';
import type { CoreLife } from '../../../src/lifecycle';
import * as main from '../../../src/main';
import type { BundleHooks } from '../../../src/main';
import type { PeerRefusal } from '../../../src/transport/peer';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import type { Scope } from '../../../shared/core/scopes';

const folders: string[] = [];
const fresh = () => {
  const dir = realpathSync(
    mkdtempSync(path.join(os.tmpdir(), 'offlane-bundle-')),
  );
  folders.push(dir);
  return dir;
};
after(() => {
  for (const dir of folders) rmSync(dir, { recursive: true, force: true });
});

const settle = () => new Promise((resolve) => setImmediate(resolve));

// --- A fake clock ------------------------------------------------------------

function fakeClock() {
  let now = 0;
  let next = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const clock: BundleClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: (id) => void timers.delete(id as number),
  };
  /** Moves time on by `ms`, running each timer as its time comes. */
  const advance = (ms: number) => {
    const until = now + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of timers) {
        if (entry[1].at <= until && (!due || entry[1].at < due[1].at)) {
          due = entry;
        }
      }
      if (!due) break;
      timers.delete(due[0]);
      now = due[1].at;
      due[1].fn();
    }
    now = until;
  };
  return { clock, advance, pending: () => timers.size };
}

// --- A fake bundle and core ---------------------------------------------------

const v1: BundleIdentity = {
  dev: 1,
  ino: 100,
  size: 5000,
  mtimeMs: 1,
  version: '1.2.0',
  build: '1.2.0',
};
const v2: BundleIdentity = {
  ...v1,
  ino: 200,
  version: '1.3.0',
  build: '1.3.0',
};

function harness(
  options: {
    first?: BundleLook;
    work?: WorkUnderWay;
    running?: string | null;
  } = {},
) {
  const { clock, advance, pending } = fakeClock();
  let seen: BundleLook = options.first ?? { kind: 'here', id: v1 };
  const work: WorkUnderWay = options.work ?? { runs: 0, resumable: 0 };
  const calls: string[] = [];
  const logged: string[] = [];
  const updating: (string | null)[] = [];
  /** How many restarts the core's life turns down first. */
  const refusing = { count: 0 };
  let suspended: () => void = () => {};
  const deps: BundleWatchDeps = {
    look: () => seen,
    underWay: () => ({ ...work }),
    holdNewWork: () => calls.push('hold'),
    suspendResumable: () => {
      calls.push('suspend');
      return new Promise<void>((resolve) => (suspended = resolve));
    },
    restart: () => {
      calls.push('restart');
      if (refusing.count === 0) return true;
      refusing.count -= 1;
      return false;
    },
    stop: () => calls.push('stop'),
    log: (line) => logged.push(line),
    running: options.running,
    updating: (to) => updating.push(to),
    clock,
  };
  const watch = watchBundle(deps);
  return {
    watch,
    calls,
    logged,
    updating,
    work,
    refusing,
    advance,
    pending,
    finishSuspending: () => suspended(),
    see: (look: BundleLook) => (seen = look),
  };
}

describe('telling one copy of the app from another', () => {
  test('a copy is the same only with the same archive file and version', () => {
    assert.equal(compareBundle(v1, { kind: 'here', id: { ...v1 } }), 'same');
    for (const changed of [
      { ino: 101 },
      { dev: 2 },
      { size: 5001 },
      { mtimeMs: 2 },
      { version: '1.2.1' },
      { version: null },
      { build: '1.2.0.1' },
      { build: null },
    ]) {
      assert.equal(
        compareBundle(v1, { kind: 'here', id: { ...v1, ...changed } }),
        'replaced',
      );
    }
    assert.equal(compareBundle(v1, { kind: 'gone' }), 'gone');
    assert.equal(compareBundle(v1, { kind: 'unsure' }), 'unsure');
  });

  test('the version is read from Info.plist, and nothing that isn’t one', () => {
    const plist = (value: string) =>
      `<plist><dict><key>CFBundleName</key><string>Offlane</string>
       <key>CFBundleShortVersionString</key>
       <string>${value}</string></dict></plist>`;
    assert.equal(plistVersion(plist('1.3.0')), '1.3.0');
    assert.equal(plistVersion(plist('1.3.0-beta.2')), '1.3.0-beta.2');
    assert.equal(plistVersion(plist('1.3 & more')), null);
    assert.equal(plistVersion(plist('')), null);
    assert.equal(plistVersion('bplist00…'), null);
  });

  test('the build is read from Info.plist beside the version', () => {
    const plist = `<key>CFBundleShortVersionString</key><string>1.3.1</string>
      <key>CFBundleVersion</key>
      <string>1.3.1.42</string>`;
    assert.equal(plistVersion(plist), '1.3.1');
    assert.equal(plistBuild(plist), '1.3.1.42');
    assert.equal(
      plistBuild('<key>CFBundleVersion</key><string>"1"</string>'),
      null,
    );
  });

  test('a bundle that says another version than the one running is replaced, even as first noted', () => {
    const look: BundleLook = { kind: 'here', id: v2 };
    assert.equal(compareBundle(v2, look), 'same');
    assert.equal(compareBundle(v2, look, '1.3.0'), 'same');
    assert.equal(compareBundle(v2, look, '1.2.0'), 'replaced');
    // A bundle whose version can't be read is judged by its files alone.
    const unread: BundleLook = { kind: 'here', id: { ...v2, version: null } };
    assert.equal(
      compareBundle({ ...v2, version: null }, unread, '1.2.0'),
      'same',
    );
  });

  test('the real bundle: here, replaced by a copy, then gone', () => {
    const root = fresh();
    const contents = path.join(root, 'Offlane.app', 'Contents');
    const resources = path.join(contents, 'Resources');
    const binary = path.join(contents, 'MacOS', 'Offlane');
    mkdirSync(resources, { recursive: true });
    mkdirSync(path.dirname(binary), { recursive: true });
    writeFileSync(binary, '#!/bin/sh\n', { mode: 0o755 });
    writeFileSync(path.join(resources, 'app.asar'), 'old archive');
    writeFileSync(
      path.join(contents, 'Info.plist'),
      '<key>CFBundleShortVersionString</key><string>1.2.0</string><key>CFBundleVersion</key><string>120</string>',
    );
    const bundle = appBundle({ resourcesPath: resources, execPath: binary });

    const first = bundle.look();
    assert.equal(first.kind, 'here');
    assert.ok(first.kind === 'here');
    assert.equal(first.id.version, '1.2.0');
    assert.equal(first.id.build, '120');
    assert.equal(compareBundle(first.id, bundle.look()), 'same');

    // A new version copied over it: a new file in the old one's place.
    const copy = path.join(root, 'copy.asar');
    writeFileSync(copy, 'new archive, longer');
    renameSync(copy, path.join(resources, 'app.asar'));
    assert.equal(compareBundle(first.id, bundle.look()), 'replaced');

    // A binary that can't be run is as good as none.
    chmodSync(binary, 0o644);
    assert.deepEqual(bundle.look(), { kind: 'gone' });
    chmodSync(binary, 0o755);

    // Moved to the Trash.
    renameSync(path.join(root, 'Offlane.app'), path.join(root, 'Trashed.app'));
    assert.deepEqual(bundle.look(), { kind: 'gone' });
  });
});

describe('watching the bundle', () => {
  test('replaced with no job: restarts once the change has settled', () => {
    const h = harness();
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    // Seen once is not enough: it may be a copy still being made.
    assert.deepEqual(h.calls, []);
    assert.equal(h.watch.changed(), true);
    h.advance(SETTLE_MS);
    assert.deepEqual(h.calls, ['hold', 'restart']);
    assert.equal(h.watch.state(), 'restarting');
    // Nothing is left to run.
    assert.equal(h.pending(), 0);
  });

  test('found by the regular look, with nobody asking', () => {
    const h = harness();
    h.see({ kind: 'here', id: v2 });
    h.advance(LOOK_EVERY_MS + SETTLE_MS);
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('a client connecting looks again, but can’t hurry a change that hasn’t settled', () => {
    const h = harness();
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS - 1);
    h.watch.check();
    h.watch.check();
    assert.deepEqual(h.calls, []);
    h.advance(1);
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('a copy still being written is waited for, until it stops changing', () => {
    const h = harness();
    for (let size = 1; size <= 5; size += 1) {
      h.see({ kind: 'here', id: { ...v2, size } });
      h.watch.check();
      h.advance(SETTLE_MS - 1);
    }
    assert.deepEqual(h.calls, []);
    h.advance(1);
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('a change that goes back is forgotten', () => {
    const h = harness();
    h.see({ kind: 'gone' });
    h.watch.check();
    h.see({ kind: 'here', id: v1 });
    h.advance(SETTLE_MS);
    assert.deepEqual(h.calls, []);
    assert.equal(h.watch.changed(), false);
    assert.equal(h.watch.state(), 'watching');
  });

  test('a disk that doesn’t answer changes nothing', () => {
    const h = harness();
    h.see({ kind: 'unsure' });
    h.watch.check();
    h.advance(LOOK_EVERY_MS * 5);
    assert.deepEqual(h.calls, []);
    assert.equal(h.watch.changed(), false);
  });

  test('replaced with a job: no new work, and the restart waits for the job', () => {
    const h = harness({ work: { runs: 1, resumable: 0 } });
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS);
    assert.deepEqual(h.calls, ['hold']);
    assert.equal(h.watch.state(), 'waiting');
    h.advance(10 * 60_000);
    assert.deepEqual(h.calls, ['hold']);
    h.work.runs = 0;
    h.advance(COUNT_EVERY_MS);
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('a restart the core turns down (a job began after all) is tried again once that has ended', () => {
    const h = harness();
    h.refusing.count = 1;
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS);
    assert.deepEqual(h.calls, ['hold', 'restart']);
    assert.equal(h.watch.state(), 'waiting');
    h.advance(COUNT_EVERY_MS);
    assert.deepEqual(h.calls, ['hold', 'restart', 'restart']);
    assert.equal(h.watch.state(), 'restarting');
    h.advance(COUNT_EVERY_MS * 3);
    assert.equal(h.calls.length, 3);
  });

  test('downloads and installs are waited for half an hour, then suspended to resume after', async () => {
    const h = harness({ work: { runs: 0, resumable: 2 } });
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS);
    h.advance(SUSPEND_AFTER_MS - COUNT_EVERY_MS);
    assert.deepEqual(h.calls, ['hold']);
    h.advance(COUNT_EVERY_MS);
    assert.deepEqual(h.calls, ['hold', 'suspend']);
    // Still suspending: no restart before they have written what they keep.
    h.advance(COUNT_EVERY_MS * 3);
    assert.deepEqual(h.calls, ['hold', 'suspend']);
    h.finishSuspending();
    await settle();
    // Suspended downloads still listed as queued no longer hold it up.
    assert.deepEqual(h.calls, ['hold', 'suspend', 'restart']);
  });

  test('a tool run still going after half an hour is let finish', async () => {
    const h = harness({ work: { runs: 1, resumable: 1 } });
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS + SUSPEND_AFTER_MS);
    h.finishSuspending();
    await settle();
    h.advance(COUNT_EVERY_MS * 10);
    assert.deepEqual(h.calls, ['hold', 'suspend']);
    h.work.runs = 0;
    h.advance(COUNT_EVERY_MS);
    assert.deepEqual(h.calls, ['hold', 'suspend', 'restart']);
  });

  test('gone: the core stops, and nothing starts in its place', () => {
    const h = harness({ work: { runs: 3, resumable: 1 } });
    h.see({ kind: 'gone' });
    h.watch.check();
    h.advance(SETTLE_MS);
    assert.deepEqual(h.calls, ['stop']);
    assert.equal(h.watch.state(), 'stopping');
    h.advance(LOOK_EVERY_MS * 3);
    assert.deepEqual(h.calls, ['stop']);
  });

  test('gone while a restart waits: it stops instead', () => {
    const h = harness({ work: { runs: 1, resumable: 0 } });
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS);
    h.see({ kind: 'gone' });
    h.advance(LOOK_EVERY_MS + SETTLE_MS);
    assert.deepEqual(h.calls, ['hold', 'stop']);
  });

  test('two replacements in a row make one restart', () => {
    const h = harness({ work: { runs: 1, resumable: 0 } });
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS);
    h.see({ kind: 'here', id: { ...v2, ino: 300, version: '1.4.0' } });
    h.advance(LOOK_EVERY_MS + SETTLE_MS);
    h.watch.restart();
    h.work.runs = 0;
    h.advance(COUNT_EVERY_MS);
    h.advance(LOOK_EVERY_MS * 3);
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('a newer client’s restart does the same as a replacement, once', () => {
    const h = harness({ work: { runs: 1, resumable: 0 } });
    h.watch.restart();
    h.watch.restart();
    assert.deepEqual(h.calls, ['hold']);
    h.work.runs = 0;
    h.advance(COUNT_EVERY_MS);
    h.watch.restart();
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('with no bundle to note, it never acts on a look, but can still restart', () => {
    const h = harness({ first: { kind: 'unsure' } });
    h.see({ kind: 'gone' });
    h.watch.check();
    h.advance(LOOK_EVERY_MS * 3);
    assert.deepEqual(h.calls, []);
    h.watch.restart();
    assert.deepEqual(h.calls, ['hold', 'restart']);
  });

  test('started while the bundle was swapped: the old code notes the new files, and still starts again', () => {
    // The process loaded 1.2.0; by the time it looked, 1.3.0 was in place.
    const h = harness({ first: { kind: 'here', id: v2 }, running: '1.2.0' });
    assert.equal(h.watch.changed(), true);
    assert.deepEqual(h.calls, []);
    h.advance(SETTLE_MS);
    assert.deepEqual(h.calls, ['hold', 'restart']);
    assert.ok(
      h.logged.includes('Offlane was updated (1.2.0 → 1.3.0); starting again.'),
      h.logged.join('\n'),
    );
    assert.deepEqual(h.updating, ['1.3.0']);
  });

  test('the version running and on disk agree: nothing to do', () => {
    const h = harness({ running: '1.2.0' });
    h.advance(LOOK_EVERY_MS * 5);
    assert.deepEqual(h.calls, []);
    assert.equal(h.watch.changed(), false);
  });

  test('replaced, the log says from which version to which', () => {
    const h = harness({ running: '1.2.0', work: { runs: 1, resumable: 0 } });
    h.see({ kind: 'here', id: v2 });
    h.watch.check();
    h.advance(SETTLE_MS);
    assert.deepEqual(h.logged, [
      'Offlane was updated (1.2.0 → 1.3.0); starting again.',
      'Waiting for the work under way to end first.',
    ]);
  });

  test('it looks every minute', () => {
    assert.equal(LOOK_EVERY_MS, 60_000);
  });

  test('closed, it looks no more', () => {
    const h = harness();
    h.watch.close();
    assert.equal(h.pending(), 0);
    h.see({ kind: 'gone' });
    h.watch.check();
    h.advance(LOOK_EVERY_MS + SETTLE_MS);
    assert.deepEqual(h.calls, []);
  });
});

describe('while a restart waits', () => {
  const context = (principal: Principal) => ({
    principal,
    scopes: scopesFor(principal) as ReadonlySet<Scope>,
    owner: localOwner(1),
    signal: new AbortController().signal,
    audit: () => {},
  });
  const app = context({ kind: 'app' });
  const grant = context({ kind: 'grant', grant: 'g1', name: 'An AI App' });

  function registry(ran: string[]) {
    const made = new Registry({ hidden: [] });
    for (const [name, scope] of [
      ['tools.run', 'tools.run'],
      ['dl.enqueue', 'downloads'],
      ['jobs.list', 'jobs.own'],
      ['toolkits.install', 'toolkits'],
    ] as const) {
      made.add(
        defineMethod({
          name,
          scope,
          params: () => null,
          run: () => void ran.push(name),
        }),
      );
    }
    return made;
  }

  test('new work is refused, with words for a person; the rest still answers', async () => {
    const ran: string[] = [];
    const calls = registry(ran);
    calls.hold(heldWork);
    for (const name of ['tools.run', 'dl.enqueue', 'toolkits.install']) {
      assert.deepEqual(await calls.call(name, app, null), { error: UPDATING });
    }
    assert.deepEqual(await calls.call('jobs.list', app, null), {
      result: undefined,
    });
    assert.deepEqual(ran, ['jobs.list']);
    assert.equal(UPDATING.code, errorCodes.failed);
    assert.doesNotMatch(UPDATING.message, /\//);
  });

  test('a caller without the scope is still told only that it is forbidden', async () => {
    const calls = registry([]);
    calls.hold(heldWork);
    const answer = await calls.call('toolkits.install', grant, null);
    assert.equal(
      'error' in answer ? answer.error.code : null,
      errorCodes.forbidden,
    );
  });

  test('before a hold, new work runs as ever', async () => {
    const ran: string[] = [];
    await registry(ran).call('tools.run', app, null);
    assert.deepEqual(ran, ['tools.run']);
  });

  test('every method held is one the core has', () => {
    const methods = new Set<string>();
    for (const file of readdirMethods()) {
      for (const found of readFileSync(file, 'utf8').matchAll(
        /name: '([a-zA-Z.]+)'/g,
      )) {
        methods.add(found[1]);
      }
    }
    for (const name of NEW_WORK) assert.ok(methods.has(name), name);
  });

  test('no worker is started once the bundle has changed', () => {
    let changed = false;
    const started: string[] = [];
    const fork = ((file: string) => {
      started.push(file);
      return {} as ReturnType<CoreFork>;
    }) as CoreFork;
    const electron = workersFromOwnBundle(
      { fork } as unknown as CoreElectron,
      () => changed,
    );
    electron.fork('/core/pdf-worker.cjs', [], { serviceName: 'Offlane' });
    changed = true;
    assert.throws(
      () =>
        electron.fork('/core/pdf-worker.cjs', [], { serviceName: 'Offlane' }),
      { message: UPDATING.message },
    );
    assert.deepEqual(started, ['/core/pdf-worker.cjs']);
  });
});

/** The files the core's methods are defined in. */
function readdirMethods(): string[] {
  const dir = path.join(__dirname, '..', '..', '..', 'src', 'methods');
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ts'))
    .map((name) => path.join(dir, name));
}

describe('the core’s process, beneath a new version or none', () => {
  function fakeHost(data: string) {
    const calls: string[] = [];
    let willQuit: ((hold: () => void) => void) | null = null;
    const host: CoreHost = {
      packaged: true,
      getPath: (name) => (name === 'userData' ? data : path.join(data, 'Logs')),
      moveProfile: () => {},
      stayOutOfDock: () => {},
      whenReady: async () => {},
      onOpen: () => {},
      onActive: () => {},
      onWillQuit: (listener) => void (willQuit = listener),
      exit: (code) => void calls.push(`exit ${code}`),
    };
    return { host, calls, quit: () => willQuit?.(() => {}) };
  }

  /** The core's process with a fake core, life and watch. `withLife` false
   *  runs it with no life, as some tests do. */
  async function run(
    work: WorkUnderWay = { runs: 0, resumable: 0 },
    { withLife = true, refuse = false } = {},
  ) {
    const { host, calls, quit } = fakeHost(fresh());
    let hooks: BundleHooks | null = null;
    let electron: CoreElectron | null = null;
    let changed = false;
    let join: ((principal: Principal) => void) | null = null;
    let restartWhenIdle: (() => unknown) | null = null;
    let turnedAway: ((why: PeerRefusal) => void) | undefined;
    let woke: (() => void) | undefined;
    const held: string[] = [];
    const registry = {
      hold: (refuse: (name: string) => unknown) => {
        held.push(refuse('tools.run') ? 'tools.run held' : 'nothing held');
      },
    };
    const core = {
      registry,
      start: () => {},
      usage: { coreStarted() {} },
      shutdown: async () => void calls.push('core.shutdown'),
      work: {
        underWay: () => work,
        suspendResumable: async () => void calls.push('suspend'),
      },
    } as unknown as Core;
    const forked: string[] = [];
    await main.runCore({
      host,
      electron: () =>
        ({
          fork: ((file: string) => {
            forked.push(file);
            return {};
          }) as unknown as CoreFork,
        }) as CoreElectron,
      tools: () => ({}) as never,
      compose: (options) => {
        electron = options.electron;
        return core;
      },
      openLog: () => ({ write() {}, close() {} }),
      route: () => {},
      serve: async (_core, context) => {
        turnedAway = context.turnedAway;
        return {
          close: async () => void calls.push('server.close'),
          onJoin: (listener) => void (join = listener),
        };
      },
      life: withLife
        ? (_core, given) => {
            restartWhenIdle = given.restartWhenIdle;
            woke = given.woke;
            return {
              stop: (options: { force: boolean; restart?: boolean }) => {
                calls.push(`life.stop ${JSON.stringify(options)}`);
                if (refuse && !options.force) {
                  return { stopping: false, message: 'x', jobs: [] };
                }
                // As the real life does: Electron's quit runs the shutdown.
                setImmediate(quit);
                return { stopping: true };
              },
              joined: (principal: Principal) =>
                calls.push(`joined ${principal.kind}`),
              ended: () => calls.push('life.ended'),
            } as unknown as CoreLife;
          }
        : null,
      bundle: (given) => {
        hooks = given;
        return {
          check: () => void calls.push('watch.check'),
          restart: () => void calls.push('watch.restart'),
          changed: () => changed,
          state: () => 'watching',
          close: () => void calls.push('watch.close'),
        };
      },
    });
    assert.ok(hooks);
    assert.ok(electron);
    return {
      hooks: hooks as BundleHooks,
      electron: electron as CoreElectron,
      calls,
      held,
      forked,
      join: (principal: Principal) => join?.(principal),
      restartWhenIdle: () => restartWhenIdle?.(),
      turnAway: (why: PeerRefusal) => turnedAway?.(why),
      wake: () => woke?.(),
      change: () => (changed = true),
    };
  }

  test('a new version restarts the core through its own life, as the person’s Restart does, once', async () => {
    const r = await run();
    r.hooks.holdNewWork();
    assert.deepEqual(r.held, ['tools.run held']);
    assert.equal(r.hooks.restart(), true);
    await settle();
    await settle();
    assert.deepEqual(r.calls, [
      'life.stop {"force":false,"restart":true}',
      'server.close',
      'core.shutdown',
      // The life starts the new core here, with the socket let go of.
      'life.ended',
      'watch.close',
      'exit 0',
    ]);
  });

  test('a restart the life turns down is told back, so the watch waits on', async () => {
    const r = await run({ runs: 1, resumable: 0 }, { refuse: true });
    assert.equal(r.hooks.restart(), false);
    await settle();
    assert.deepEqual(r.calls, ['life.stop {"force":false,"restart":true}']);
  });

  test('gone: the core stops, forcing what runs, and nothing is started after it', async () => {
    const r = await run({ runs: 1, resumable: 0 });
    r.hooks.stop();
    await settle();
    await settle();
    assert.deepEqual(r.calls, [
      'life.stop {"force":true}',
      'server.close',
      'core.shutdown',
      'life.ended',
      'watch.close',
      'exit 0',
    ]);
  });

  test('with no life, either stops the core as at quit', async () => {
    const r = await run(undefined, { withLife: false });
    assert.equal(r.hooks.restart(), true);
    await settle();
    await settle();
    assert.deepEqual(r.calls, [
      'server.close',
      'core.shutdown',
      'watch.close',
      'exit 0',
    ]);
  });

  test('a newer client’s restart when idle goes to the watch, and the core says it will wait', async () => {
    const r = await run();
    assert.deepEqual(r.restartWhenIdle(), { stopping: true, whenIdle: true });
    assert.deepEqual(r.calls, ['watch.restart']);
  });

  test('a client let in makes the core look at its bundle again', async () => {
    const r = await run();
    r.join({ kind: 'app' });
    assert.deepEqual(r.calls, ['joined app', 'watch.check']);
  });

  test('a connection turned away, or the Mac waking, makes the core look at its bundle again', async () => {
    const r = await run();
    r.turnAway('unknown-code');
    r.wake();
    assert.deepEqual(r.calls, ['watch.check', 'watch.check']);
  });

  test('work under way, and suspending it, come from the core', async () => {
    const r = await run({ runs: 2, resumable: 1 });
    assert.deepEqual(r.hooks.underWay(), { runs: 2, resumable: 1 });
    await r.hooks.suspendResumable();
    assert.deepEqual(r.calls, ['suspend']);
  });

  test('the core’s workers are refused once the bundle has changed', async () => {
    const r = await run();
    r.electron.fork('/core/pdf-worker.cjs', [], { serviceName: 'Offlane' });
    r.change();
    assert.throws(() =>
      r.electron.fork('/core/pdf-worker.cjs', [], { serviceName: 'Offlane' }),
    );
    assert.deepEqual(r.forked, ['/core/pdf-worker.cjs']);
  });

  test('plain Node, as in tests, has no bundle to note, so workers start as ever', async () => {
    const { host } = fakeHost(fresh());
    let watched = false;
    await main.runCore({
      host,
      electron: () => ({ fork: () => ({}) }) as unknown as CoreElectron,
      tools: () => ({}) as never,
      compose: (options) => {
        options.electron.fork('/core/w.cjs', [], { serviceName: 'Offlane' });
        watched = true;
        return {
          start: () => {},
          usage: { coreStarted() {} },
        } as unknown as Core;
      },
      openLog: () => ({ write() {}, close() {} }),
      route: () => {},
      serve: null,
      life: null,
    });
    assert.ok(watched);
  });
});

describe('never starting again in a loop', () => {
  test('the note of the version a core starts again for is read once', () => {
    const dir = fresh();
    assert.equal(takeUpdateNote(dir), null);
    noteUpdate(dir, '1.3.1');
    assert.equal(takeUpdateNote(dir), '1.3.1');
    assert.equal(takeUpdateNote(dir), null);
    // Nothing that isn't a version is written, or believed.
    noteUpdate(dir, '../1.3.1');
    assert.equal(takeUpdateNote(dir), null);
    writeFileSync(path.join(dir, UPDATE_NOTE), 'not a version');
    assert.equal(takeUpdateNote(dir), null);
  });

  test('the version running is the one loaded, unless starting again for the one on disk didn’t change it', () => {
    assert.equal(runningVersion('1.3.0', '1.3.0', null), '1.3.0');
    // A stale core: it starts again.
    assert.equal(runningVersion('1.3.0', '1.3.1', null), '1.3.0');
    assert.equal(runningVersion('1.3.0', '1.3.1', '1.3.0'), '1.3.0');
    // Started again for 1.3.1, and the new process still says 1.3.0: the
    // two are written differently, and only the files count from now on.
    assert.equal(runningVersion('1.3.0', '1.3.1', '1.3.1'), null);
    assert.equal(runningVersion(null, '1.3.1', null), null);
    assert.equal(runningVersion('1.3 beta', '1.3.1', null), null);
  });
});

describe('the core’s own bundle, watched from its process', () => {
  /** A bundle on disk that says `version`, made the process's own for the
   *  length of `fn`. */
  function asOwnBundle(version: string, fn: (folder: string) => void) {
    const root = fresh();
    const contents = path.join(root, 'Offlane.app', 'Contents');
    const resources = path.join(contents, 'Resources');
    mkdirSync(resources, { recursive: true });
    writeFileSync(path.join(resources, 'app.asar'), 'archive');
    writeFileSync(
      path.join(contents, 'Info.plist'),
      `<key>CFBundleShortVersionString</key><string>${version}</string>`,
    );
    const own = process as { resourcesPath?: string };
    const before = own.resourcesPath;
    own.resourcesPath = resources;
    try {
      fn(path.join(root, 'core'));
    } finally {
      own.resourcesPath = before;
    }
  }

  const hooks = (logged: string[]): BundleHooks => ({
    underWay: () => ({ runs: 0, resumable: 0 }),
    holdNewWork: () => {},
    suspendResumable: async () => {},
    restart: () => true,
    stop: () => {},
    log: (line) => logged.push(line),
  });

  test('a core that loaded another version than the one on disk is stale from its first look', () => {
    asOwnBundle('1.3.1', (folder) => {
      const watch = main.watchOwnBundle(true, hooks([]), {
        loaded: '1.3.0',
        folder,
      });
      try {
        assert.equal(watch.changed(), true);
      } finally {
        watch.close();
      }
    });
  });

  test('started again for that version and still saying another, it takes them as the same', () => {
    asOwnBundle('1.3.1', (folder) => {
      noteUpdate(folder, '1.3.1');
      const logged: string[] = [];
      const watch = main.watchOwnBundle(true, hooks(logged), {
        loaded: '1.3.0',
        folder,
      });
      try {
        assert.equal(watch.changed(), false);
        assert.deepEqual(logged, [
          'Offlane says 1.3.1 on disk and 1.3.0 when loaded; taken as the same version.',
        ]);
        // The note counted once.
        assert.equal(takeUpdateNote(folder), null);
      } finally {
        watch.close();
      }
    });
  });

  test('a core run from a checkout notes nothing', () => {
    asOwnBundle('1.3.1', (folder) => {
      const watch = main.watchOwnBundle(false, hooks([]), {
        loaded: '1.3.0',
        folder,
      });
      try {
        watch.check();
        assert.equal(watch.changed(), false);
      } finally {
        watch.close();
      }
    });
  });
});

describe('the composed core’s work', () => {
  test('counts nothing under way when idle, and suspends what resumes', async () => {
    const home = fresh();
    const unused = () => {
      throw new Error('Not part of this test.');
    };
    const electron: CoreElectron = {
      app: {
        version: () => '0.0.0',
        home,
        downloads: path.join(home, 'Downloads'),
        logs: path.join(home, 'logs'),
        appPath: home,
        resourcesPath: home,
        locale: () => 'en-GB',
        preferredLanguages: () => ['en-GB'],
        systemVersion: () => '15.0.0',
        appForLink: unused,
        quit: () => {},
      },
      keychain: {
        available: async () => false,
        encrypt: unused,
        decrypt: unused,
      },
      fork: unused as unknown as CoreFork,
      shell: { trashItem: unused },
      notifier: {} as CoreElectron['notifier'],
      clipboard: {} as CoreElectron['clipboard'],
      images: {} as CoreElectron['images'],
      onWake: () => {},
    };
    const core = composeCore({
      dataRoot: path.join(home, 'userData'),
      isPackaged: false,
      target: 'darwin-arm64',
      electron,
      tools: bundledTools(),
      launcher: false,
      pageOpen: () => true,
      tempDir: home,
      feed: null,
      env: {},
    });
    try {
      assert.deepEqual(core.work.underWay(), { runs: 0, resumable: 0 });
      await core.work.suspendResumable();
      assert.deepEqual(core.work.underWay(), { runs: 0, resumable: 0 });
    } finally {
      await core.shutdown();
    }
  });
});
