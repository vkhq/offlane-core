// SPDX-License-Identifier: GPL-3.0-or-later
// The core as its own process: the order Electron's settings are made in,
// the real data folder kept apart from the core's own profile, the core put
// together after `ready` and stopped only when Electron quits, with a hard
// stop; and its log, which rotates, never follows a link, never holds a key
// and takes everything the process would have written to its streams.

import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath } from 'node:fs/promises';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { ownerKey } from '../../shared/core/owner';
import type { Principal } from '../../shared/core/principal';
import { APP_OPEN_TOPIC } from '../../shared/core/topics';
import type { CoreHost, OpenAsked } from '../../src/electron/process';
import type { CoreElectron } from '../../src/electron/types';
import type { ComposeOptions, Core } from '../../src/index';
import type { CoreLife } from '../../src/lifecycle';
import {
  AGENT_LABEL,
  RESTART_EXIT_CODE,
  RESTART_NOTE,
} from '../../src/lifecycle/login';
import type * as MainModule from '../../src/main';
import type { ServeContext } from '../../src/serve';
import { ListenError } from '../../src/transport/server';

let main: typeof MainModule;
let dir: string;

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
  main = require('../../src/main') as typeof MainModule;
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'core-main-')));
});

after(() => rmSync(dir, { recursive: true, force: true }));

let made = 0;
const fresh = () => {
  const folder = path.join(dir, `case-${(made += 1)}`);
  mkdirSync(folder, { recursive: true });
  return folder;
};

/** Waits for whatever is already queued to run. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('started as the core', () => {
  test('only --core, exactly, makes the binary the core', () => {
    assert.equal(main.wantsCore(['/Offlane', '--core']), true);
    assert.equal(main.wantsCore(['/Electron', '/app', '--core', '--x']), true);
    for (const argv of [
      ['/Offlane'],
      ['/Offlane', '--core=1'],
      ['/Offlane', '--cores'],
      ['/Offlane', '-core'],
      ['/Offlane', 'core'],
    ]) {
      assert.equal(main.wantsCore(argv), false, argv.join(' '));
    }
  });

  test('its Chromium profile is a folder of its own inside the data folder', () => {
    const data = '/Users/a/Library/Application Support/Offlane';
    const profile = main.coreProfile(data);
    assert.equal(path.dirname(profile), data);
    assert.notEqual(profile, data);
  });

  test('no page of the app is open in it; a client’s is while it is connected', () => {
    assert.equal(main.pageOpenInCore(ownerKey('local', 3)), false);
    assert.equal(main.pageOpenInCore(ownerKey('c0ffee', 3)), true);
    assert.equal(main.pageOpenInCore(ownerKey('c0ffee', 'launcher')), true);
  });
});

describe('the core’s log', () => {
  test('files are put aside oldest first, keeping five', () => {
    assert.deepEqual(main.rotationMoves('/l/core.log', 5), [
      ['/l/core.log.3', '/l/core.log.4'],
      ['/l/core.log.2', '/l/core.log.3'],
      ['/l/core.log.1', '/l/core.log.2'],
      ['/l/core.log', '/l/core.log.1'],
    ]);
    assert.deepEqual(main.rotationMoves('/l/core.log', 1), []);
    assert.equal(main.LOG_FILES, 5);
    assert.equal(main.LOG_BYTES, 1024 * 1024);
  });

  test('an entry is one line, with its time, and never holds an access key', () => {
    const key = `olk_${'A'.repeat(43)}`;
    const entry = main.logEntry(
      new Date('2026-12-03T10:00:00Z'),
      'warn',
      `bad key ${key}\nsecond line`,
    );
    assert.equal(
      entry,
      '2026-12-03T10:00:00.000Z warn  bad key olk_…\n    second line\n',
    );
    assert.doesNotMatch(entry, /A{20}/);
    assert.equal(main.redact('no key here'), 'no key here');
  });

  test('a very long entry is cut', () => {
    const entry = main.logEntry(new Date(0), 'info', 'x'.repeat(100_000));
    assert.ok(entry.length < main.LONGEST_ENTRY + 100);
  });

  test('is written in a folder and file only the person can read', () => {
    const logs = path.join(fresh(), 'logs');
    const log = main.openCoreLog(logs);
    log.write('info', 'hello');
    log.close();
    assert.equal(statSync(logs).mode & 0o777, 0o700);
    const file = path.join(logs, main.LOG_FILE);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.match(readFileSync(file, 'utf8'), /info  hello\n$/);
  });

  test('a full file is put aside, and no more than five are kept', () => {
    const logs = fresh();
    const log = main.openCoreLog(logs, { bytes: 200 });
    for (let n = 0; n < 60; n += 1)
      log.write('info', `entry ${n} ${'.'.repeat(40)}`);
    log.close();
    const files = readdirSync(logs).sort();
    assert.deepEqual(files, [
      'core.log',
      'core.log.1',
      'core.log.2',
      'core.log.3',
      'core.log.4',
    ]);
    for (const file of files) {
      assert.ok(statSync(path.join(logs, file)).size <= 200, file);
    }
    // The newest is in the file being written; the oldest are gone.
    assert.match(readFileSync(path.join(logs, 'core.log'), 'utf8'), /entry 59/);
    const all = files
      .map((file) => readFileSync(path.join(logs, file), 'utf8'))
      .join('');
    assert.doesNotMatch(all, /entry 0 /);
  });

  test('a file cleared away is started again', () => {
    const logs = fresh();
    let time = 0;
    const log = main.openCoreLog(logs, { now: () => new Date(time) });
    log.write('info', 'before');
    unlinkSync(path.join(logs, main.LOG_FILE));
    time += 61_000;
    log.write('info', 'after');
    log.close();
    const text = readFileSync(path.join(logs, main.LOG_FILE), 'utf8');
    assert.doesNotMatch(text, /before/);
    assert.match(text, /after/);
  });

  test('never writes through a link put in its place', () => {
    const logs = fresh();
    const elsewhere = path.join(fresh(), 'someone-elses-file');
    writeFileSync(elsewhere, 'untouched');
    symlinkSync(elsewhere, path.join(logs, main.LOG_FILE));
    const log = main.openCoreLog(logs);
    log.write('error', 'should not land anywhere');
    log.close();
    assert.equal(readFileSync(elsewhere, 'utf8'), 'untouched');
    assert.ok(lstatSync(path.join(logs, main.LOG_FILE)).isSymbolicLink());
  });

  test('a folder that can’t be made loses entries without throwing', () => {
    const file = path.join(fresh(), 'a-file');
    writeFileSync(file, '');
    const log = main.openCoreLog(path.join(file, 'logs'));
    assert.doesNotThrow(() => log.write('info', 'lost'));
    log.close();
    assert.doesNotThrow(() => log.write('info', 'after close'));
  });
});

describe('what the process writes', () => {
  /** A process with nothing of the real one's. */
  function fakeTarget() {
    const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
    const add = (event: string, listener: (...args: unknown[]) => void) => {
      listeners.set(event, [...(listeners.get(event) ?? []), listener]);
    };
    const target = {
      console: {} as Record<string, unknown>,
      stdout: {
        on: (event: string, l: () => void) => add(`stdout:${event}`, l),
      },
      stderr: {
        on: (event: string, l: () => void) => add(`stderr:${event}`, l),
      },
      on: add,
    };
    return { target, listeners };
  }

  test('the real target is the process’s own console and streams', () => {
    // Node's console is the global one: process has no console of its own,
    // which a fake target could hide.
    const target = main.processOutput();
    assert.equal(target.console, console);
    assert.equal(target.stdout, process.stdout);
    assert.equal(target.stderr, process.stderr);
    assert.equal(typeof target.on, 'function');
  });

  test('the console goes to the log, at its level, and never to a stream', () => {
    const written: [string, string][] = [];
    const log = {
      write: (level: string, text: string) => written.push([level, text]),
      close: () => {},
    };
    const { target, listeners } = fakeTarget();
    main.routeOutput(log, target);
    (target.console.log as Function)('a %s', 'thing', { n: 1 });
    (target.console.warn as Function)('careful');
    (target.console.error as Function)(new Error('broke'));
    assert.deepEqual(written[0], ['info', 'a thing { n: 1 }']);
    assert.deepEqual(written[1], ['warn', 'careful']);
    assert.equal(written[2][0], 'error');
    assert.match(written[2][1], /broke/);
    // A reader that went away fails nothing.
    assert.equal(listeners.get('stdout:error')?.length, 1);
    assert.equal(listeners.get('stderr:error')?.length, 1);
  });

  test('an error nothing caught is written down, not shown in a window', () => {
    const written: string[] = [];
    const log = {
      write: (_: string, text: string) => written.push(text),
      close() {},
    };
    const { target, listeners } = fakeTarget();
    main.routeOutput(log, target);
    // Electron shows its error window only when nothing listens for these.
    for (const event of ['uncaughtException', 'unhandledRejection']) {
      assert.equal(listeners.get(event)?.length, 1, event);
    }
    listeners.get('uncaughtException')![0](new Error('thrown'));
    listeners.get('unhandledRejection')![0](new Error('rejected'));
    assert.match(written[0], /^Uncaught: .*thrown/);
    assert.match(written[1], /^Unhandled rejection: .*rejected/);
  });
});

describe('running the core', () => {
  /** Electron's app as the core uses it, recording what was asked. */
  function fakeHost(data: string) {
    const calls: string[] = [];
    let ready!: () => void;
    const readied = new Promise<void>((resolve) => (ready = resolve));
    let willQuit: ((hold: () => void) => void) | null = null;
    let opened: ((asked: OpenAsked) => void) | null = null;
    let activated: (() => void) | null = null;
    const exits: number[] = [];
    let held = 0;
    const host: CoreHost = {
      packaged: true,
      getPath: (name) => {
        calls.push(`getPath ${name}`);
        return name === 'userData' ? data : path.join(data, 'Logs');
      },
      moveProfile: (folder) => calls.push(`moveProfile ${folder}`),
      stayOutOfDock: () => calls.push('stayOutOfDock'),
      whenReady: () => {
        calls.push('whenReady');
        return readied;
      },
      onOpen: (listener) => void (opened = listener),
      onActive: (listener) => void (activated = listener),
      onWillQuit: (listener) => {
        calls.push('onWillQuit');
        willQuit = listener;
      },
      exit: (code) => {
        calls.push(`exit ${code}`);
        exits.push(code);
      },
    };
    return {
      host,
      calls,
      exits,
      ready,
      held: () => held,
      /** What Electron does as it quits: asks, and is held or not. */
      quit: () => willQuit?.(() => (held += 1)),
      /** What macOS asks of the process as the app's bundle. */
      open: (asked: OpenAsked) => opened?.(asked),
      /** The process becoming the active app. */
      activate: () => activated?.(),
    };
  }

  /** A core that records starting and stopping. */
  function fakeCore(
    calls: string[],
    stopping?: Promise<void>,
    starts: string[] = [],
  ): Core {
    return {
      start: () => calls.push('core.start'),
      usage: { coreStarted: (start: string) => void starts.push(start) },
      shutdown: async () => {
        calls.push('core.shutdown');
        await stopping;
        calls.push('core.stopped');
      },
    } as unknown as Core;
  }

  const noLog = { write() {}, close() {} };

  function deps(
    fake: ReturnType<typeof fakeHost>,
    more: Partial<MainModule.RunCoreDeps> = {},
  ): Partial<MainModule.RunCoreDeps> {
    return {
      host: fake.host,
      electron: () => ({}) as CoreElectron,
      tools: () => ({}) as never,
      compose: () => {
        fake.calls.push('compose');
        return fakeCore(fake.calls);
      },
      openLog: () => {
        fake.calls.push('openLog');
        return noLog;
      },
      route: () => fake.calls.push('route'),
      // The core's own life is tested on its own (lifecycle.test.ts).
      life: null,
      // No socket unless a test gives its own.
      serve: null,
      ...more,
    };
  }

  test('keeps the real data folder, then moves its profile and stays out of the Dock, all before ready', async () => {
    const data = fresh();
    const fake = fakeHost(data);
    let options: ComposeOptions | null = null;
    const running = main.runCore(
      deps(fake, {
        compose: (given) => {
          options = given;
          fake.calls.push('compose');
          return fakeCore(fake.calls);
        },
      }),
    );
    await settle();
    // Nothing is put together before ready.
    assert.ok(!fake.calls.includes('compose'));
    fake.ready();
    await running;
    assert.deepEqual(fake.calls.slice(0, 7), [
      'getPath userData',
      'getPath logs',
      `moveProfile ${path.join(data, 'core-profile')}`,
      'stayOutOfDock',
      'openLog',
      'route',
      'onWillQuit',
    ]);
    // Kept out of the Dock again once ready, before anything else.
    assert.deepEqual(fake.calls.slice(7), [
      'whenReady',
      'stayOutOfDock',
      'compose',
      'core.start',
    ]);
    assert.ok(options);
    const given = options as ComposeOptions;
    assert.equal(given.dataRoot, data);
    assert.equal(given.isPackaged, true);
    // The launcher's service runs here from the start, with no screen: what
    // it does by itself needs no face connected.
    assert.equal(given.launcher, true);
    assert.equal(given.launcherAlone, true);
    assert.equal(given.pageOpen, main.pageOpenInCore);
    assert.deepEqual(fake.exits, []);
  });

  test('gives the socket its data folder, build and version, and stops once when another core takes it', async () => {
    const data = fresh();
    const fake = fakeHost(data);
    fake.ready();
    let given: ServeContext | null = null;
    await main.runCore(
      deps(fake, {
        serve: async (_core, context) => {
          given = context;
          return { close: async () => void fake.calls.push('server.close') };
        },
      }),
    );
    const context = given as ServeContext | null;
    assert.ok(context);
    assert.equal(context.userData, data);
    assert.equal(context.packaged, true);
    assert.match(context.version, /^\d+\.\d+\.\d+/);
    context.lost();
    context.lost();
    await settle();
    await settle();
    assert.deepEqual(fake.calls.slice(-4), [
      'server.close',
      'core.shutdown',
      'core.stopped',
      'exit 0',
    ]);
    assert.deepEqual(fake.exits, [0]);
  });

  test('serves the core once it is put together, and closes that first when stopping', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    const running = await main.runCore(
      deps(fake, {
        serve: async (core) => {
          assert.ok(core);
          fake.calls.push('serve');
          return { close: async () => void fake.calls.push('server.close') };
        },
      }),
    );
    assert.ok(running.server);
    assert.deepEqual(fake.calls.slice(-3), ['compose', 'serve', 'core.start']);
    fake.quit();
    await settle();
    await settle();
    assert.deepEqual(fake.calls.slice(-4), [
      'server.close',
      'core.shutdown',
      'core.stopped',
      'exit 0',
    ]);
  });

  test('makes its own life before serving, serves before the work starts, and tells the life who joins', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    const joined: string[] = [];
    let join!: (principal: { kind: 'app' }) => void;
    let clients: () => readonly unknown[] = () => [];
    await main.runCore(
      deps(fake, {
        life: (_core, given) => {
          fake.calls.push('life');
          clients = given.clients;
          return {
            joined: (principal: { kind: string }) =>
              joined.push(principal.kind),
            ended: () => {},
          } as unknown as CoreLife;
        },
        serve: async () => {
          fake.calls.push('serve');
          return {
            close: async () => {},
            clients: () => [{ kind: 'app' }],
            onJoin: (listener) => void (join = listener),
          };
        },
      }),
    );
    assert.deepEqual(fake.calls.slice(-4), [
      'compose',
      'life',
      'serve',
      'core.start',
    ]);
    // Who is connected comes from the socket, once it serves.
    assert.deepEqual(clients(), [{ kind: 'app' }]);
    join({ kind: 'app' });
    assert.deepEqual(joined, ['app']);
  });

  test('a quit is held until the core has stopped, and a second quit stops nothing twice', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => (finish = resolve));
    await main.runCore(
      deps(fake, {
        compose: () => {
          fake.calls.push('compose');
          return fakeCore(fake.calls, slow);
        },
      }),
    );
    fake.quit();
    fake.quit();
    await settle();
    assert.equal(fake.held(), 2);
    assert.deepEqual(fake.exits, []);
    assert.equal(
      fake.calls.filter((call) => call === 'core.shutdown').length,
      1,
    );
    finish();
    await settle();
    await settle();
    assert.deepEqual(fake.exits, [0]);
  });

  test('a quit while it starts waits for it, then stops it before its work starts', async () => {
    const fake = fakeHost(fresh());
    const running = main.runCore(deps(fake));
    await settle();
    fake.quit();
    await settle();
    assert.deepEqual(fake.exits, []);
    fake.ready();
    await running;
    await settle();
    await settle();
    assert.deepEqual(fake.calls.slice(-4), [
      'compose',
      'core.shutdown',
      'core.stopped',
      'exit 0',
    ]);
    // Nothing was resumed only to be suspended again at once.
    assert.ok(!fake.calls.includes('core.start'));
  });

  test('a shutdown that never ends is cut off after its time', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    await main.runCore(
      deps(fake, {
        stopMs: 20,
        compose: () => fakeCore(fake.calls, new Promise(() => {})),
      }),
    );
    fake.quit();
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.deepEqual(fake.exits, [0]);
    assert.ok(!fake.calls.includes('core.stopped'));
  });

  test('a core that can’t be put together ends the process with 1', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    await assert.rejects(
      main.runCore(
        deps(fake, {
          compose: () => {
            throw new Error('no data folder');
          },
        }),
      ),
      /no data folder/,
    );
    assert.deepEqual(fake.exits, [1]);
  });

  test('a server that can’t start stops the core it was given, then ends with 1', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    await assert.rejects(
      main.runCore(
        deps(fake, {
          serve: async () => {
            throw new Error('already running');
          },
        }),
      ),
    );
    assert.deepEqual(fake.calls.slice(-3), [
      'core.shutdown',
      'core.stopped',
      'exit 1',
    ]);
    // Another core runs: this one never started its own work.
    assert.ok(!fake.calls.includes('core.start'));
  });

  test('a busy file a crashed core left is removed once the socket is this core’s, and this core’s goes as it stops', async () => {
    const data = fresh();
    const file = path.join(data, 'core-busy.json');
    writeFileSync(file, '{"pid":1,"jobs":3}\n');
    writeFileSync(path.join(data, 'core-busy.json.77.partial'), '{"pid"');
    const fake = fakeHost(data);
    fake.ready();
    await main.runCore(
      deps(fake, {
        serve: async () => {
          // Not yet: until the socket is this core's, another core may run.
          assert.ok(existsSync(file));
          return { close: async () => {} };
        },
      }),
    );
    assert.ok(!existsSync(file));
    assert.deepEqual(
      readdirSync(data).filter((name) => name.startsWith('core-busy')),
      [],
    );
    // As though jobs were running as the person quit.
    writeFileSync(file, `{"pid":${process.pid},"jobs":2}\n`);
    fake.quit();
    await settle();
    await settle();
    assert.deepEqual(fake.exits, [0]);
    assert.ok(!existsSync(file));
  });

  test('a core that finds another running leaves that one’s busy file alone', async () => {
    const data = fresh();
    const file = path.join(data, 'core-busy.json');
    writeFileSync(file, '{"pid":1,"jobs":3}\n');
    const fake = fakeHost(data);
    fake.ready();
    await assert.rejects(
      main.runCore(
        deps(fake, {
          serve: async () => {
            throw new Error('already running');
          },
        }),
      ),
    );
    assert.deepEqual(fake.exits, [1]);
    assert.equal(readFileSync(file, 'utf8'), '{"pid":1,"jobs":3}\n');
  });

  test('a server that can’t start, over a core that won’t stop, still ends the process', async () => {
    const fake = fakeHost(fresh());
    fake.ready();
    await assert.rejects(
      main.runCore(
        deps(fake, {
          stopMs: 20,
          compose: () => fakeCore(fake.calls, new Promise(() => {})),
          serve: async () => {
            throw new Error('already running');
          },
        }),
      ),
    );
    assert.deepEqual(fake.exits, [1]);
  });

  test('its start and stop are written in its log', async () => {
    const data = fresh();
    const fake = fakeHost(data);
    fake.ready();
    await main.runCore(deps(fake, { openLog: main.openCoreLog }));
    fake.quit();
    await settle();
    await settle();
    const text = readFileSync(path.join(data, 'Logs', main.LOG_FILE), 'utf8');
    assert.match(text, /starting/);
    assert.match(text, /Running\./);
    assert.match(text, /Stopped\./);
    assert.ok(existsSync(path.join(data, 'Logs')));
  });

  describe('opened again through macOS', () => {
    /** A core whose events are recorded, a server whose app follows
     *  `app:open` or not, and a clock the test moves. */
    function opening(
      more: {
        packaged?: boolean;
        env?: Record<string, string | undefined>;
      } = {},
    ) {
      const fake = fakeHost(fresh());
      (fake.host as { packaged: boolean }).packaged = more.packaged ?? true;
      const told: unknown[] = [];
      const starts: number[] = [];
      let clock = 1_000_000;
      let appFollows = false;
      let follow: ((topic: string, principal: Principal) => void) | null = null;
      const given = deps(fake, {
        env: more.env ?? {},
        now: () => clock,
        startApp: () => void starts.push(clock),
        compose: () =>
          ({
            ...fakeCore(fake.calls),
            hub: {
              emit: (topic: string, data: unknown) =>
                void told.push({ topic, data }),
            },
          }) as unknown as Core,
        serve: async () => ({
          close: async () => {},
          clients: () => (appFollows ? [{ kind: 'app' as const }] : []),
          follows: (topic, kind) =>
            topic === APP_OPEN_TOPIC && kind === 'app' && appFollows,
          onFollow: (listener) => void (follow = listener),
        }),
      });
      return {
        fake,
        given,
        told,
        starts,
        wait: (ms: number) => void (clock += ms),
        /** The app connects and follows `app:open`. */
        appFollows: () => {
          appFollows = true;
          follow?.(APP_OPEN_TOPIC, { kind: 'app' });
        },
      };
    }

    test('is kept out of the Dock again once ready, when activated and when opened again', async () => {
      const it = opening();
      const count = () =>
        it.fake.calls.filter((call) => call === 'stayOutOfDock').length;
      const running = main.runCore(it.given);
      await settle();
      assert.equal(count(), 1);
      it.fake.ready();
      await running;
      assert.equal(count(), 2);
      it.fake.activate();
      assert.equal(count(), 3);
      it.fake.open({ kind: 'reopen' });
      assert.equal(count(), 4);
      it.fake.open({ kind: 'link', url: 'offlane://tool/x' });
      it.fake.open({ kind: 'file', path: '/Users/a/b.pdf' });
      assert.equal(count(), 6);
    });

    test('with no app connected, opening it again starts the app, at most once in 10 s', async () => {
      const it = opening();
      it.fake.ready();
      await main.runCore(it.given);
      it.fake.open({ kind: 'reopen' });
      it.fake.open({ kind: 'reopen' });
      assert.equal(it.starts.length, 1);
      it.wait(9_999);
      it.fake.open({ kind: 'reopen' });
      assert.equal(it.starts.length, 1);
      it.wait(1);
      it.fake.open({ kind: 'reopen' });
      assert.equal(it.starts.length, 2);
      assert.deepEqual(it.told, []);
      // Opened again three times while it started is one window to show.
      it.appFollows();
      assert.deepEqual(it.told, [
        { topic: APP_OPEN_TOPIC, data: { kind: 'reopen' } },
      ]);
    });

    test('with the app connected and following, each is passed to it and nothing is started', async () => {
      const it = opening();
      it.fake.ready();
      await main.runCore(it.given);
      it.appFollows();
      it.fake.open({ kind: 'reopen' });
      it.fake.open({ kind: 'link', url: 'offlane://tool/x' });
      it.fake.open({ kind: 'file', path: '/Users/a/b.pdf' });
      assert.deepEqual(it.starts, []);
      assert.deepEqual(it.told, [
        { topic: APP_OPEN_TOPIC, data: { kind: 'reopen' } },
        {
          topic: APP_OPEN_TOPIC,
          data: { kind: 'link', url: 'offlane://tool/x' },
        },
        {
          topic: APP_OPEN_TOPIC,
          data: { kind: 'files', files: ['/Users/a/b.pdf'] },
        },
      ]);
    });

    test('links and files that came before the app, even before ready, are passed on in order once it follows', async () => {
      const it = opening();
      const running = main.runCore(it.given);
      // Before ready: the core isn't put together yet.
      it.fake.open({ kind: 'link', url: 'offlane://one' });
      it.fake.ready();
      await running;
      it.fake.open({ kind: 'file', path: '/a' });
      it.fake.open({ kind: 'link', url: 'https://elsewhere.example/' });
      it.fake.open({ kind: 'link', url: 'offlane://two' });
      assert.equal(it.starts.length, 1);
      assert.deepEqual(it.told, []);
      it.appFollows();
      assert.deepEqual(
        it.told.map((event) => (event as { data: unknown }).data),
        [
          { kind: 'link', url: 'offlane://one' },
          { kind: 'files', files: ['/a'] },
          { kind: 'link', url: 'offlane://two' },
        ],
      );
      // Told once: following again tells nothing more.
      it.appFollows();
      assert.equal(it.told.length, 3);
    });

    test('what waits is dropped after 60 s', async () => {
      const it = opening();
      it.fake.ready();
      await main.runCore(it.given);
      it.fake.open({ kind: 'link', url: 'offlane://old' });
      it.wait(30_000);
      it.fake.open({ kind: 'link', url: 'offlane://newer' });
      it.wait(30_001);
      it.appFollows();
      assert.deepEqual(
        it.told.map((event) => (event as { data: unknown }).data),
        [{ kind: 'link', url: 'offlane://newer' }],
      );
    });

    test('never starts the app in the tests’ hidden mode, nor from a core run from a checkout', async () => {
      for (const more of [
        { env: { OFFLANE_HIDDEN: '1' } },
        { packaged: false },
      ]) {
        const it = opening(more);
        it.fake.ready();
        await main.runCore(it.given);
        it.fake.open({ kind: 'reopen' });
        it.fake.open({ kind: 'link', url: 'offlane://x' });
        assert.deepEqual(it.starts, []);
        // A development app that connects is still told.
        it.appFollows();
        assert.equal(it.told.length, 2);
      }
    });
  });

  describe('started at login', () => {
    const atLogin = ['/x/Offlane', '--core', '--login'];

    /** A core with a launcher that is on or off, recording warming. */
    function loginCore(calls: string[], on = true): Core {
      return {
        ...fakeCore(calls),
        launcher: {
          service: {
            warm: async () => void calls.push('warm'),
            isOn: () => on,
          },
        },
      } as unknown as Core;
    }

    function loginDeps(
      fake: ReturnType<typeof fakeHost>,
      more: Partial<MainModule.RunCoreDeps> = {},
    ): Partial<MainModule.RunCoreDeps> {
      return deps(fake, {
        argv: atLogin,
        env: {},
        compose: () => {
          fake.calls.push('compose');
          return loginCore(fake.calls);
        },
        serve: async () => {
          fake.calls.push('serve');
          return { close: async () => {}, clients: () => [] };
        },
        openApp: async () => void fake.calls.push('openApp'),
        ...more,
      });
    }

    /** Lets the warming and the opening run. */
    const opened = async () => {
      for (let i = 0; i < 5; i += 1) await settle();
    };

    test('opens the app once, after listening and warming the launcher, and says so in its status', async () => {
      const fake = fakeHost(fresh());
      fake.ready();
      let login: (() => unknown) | null = null;
      await main.runCore(
        loginDeps(fake, {
          life: (_core, given) => {
            login = given.login;
            return { joined() {}, ended() {} } as unknown as CoreLife;
          },
        }),
      );
      await opened();
      assert.deepEqual(fake.calls.slice(-5), [
        'compose',
        'serve',
        'core.start',
        'warm',
        'openApp',
      ]);
      assert.deepEqual(login!(), {
        startedAtLogin: true,
        appOpenFailed: false,
      });
    });

    test('a start not at login opens nothing', async () => {
      const fake = fakeHost(fresh());
      fake.ready();
      let login: (() => unknown) | null = null;
      await main.runCore(
        loginDeps(fake, {
          argv: ['/x/Offlane', '--core'],
          life: (_core, given) => {
            login = given.login;
            return { joined() {}, ended() {} } as unknown as CoreLife;
          },
        }),
      );
      await opened();
      assert.ok(!fake.calls.includes('warm'));
      assert.ok(!fake.calls.includes('openApp'));
      assert.deepEqual(login!(), {
        startedAtLogin: false,
        appOpenFailed: false,
      });
    });

    test('not when the launcher is off, nor when the app is already connected', async () => {
      const off = fakeHost(fresh());
      off.ready();
      await main.runCore(
        loginDeps(off, { compose: () => loginCore(off.calls, false) }),
      );
      const there = fakeHost(fresh());
      there.ready();
      await main.runCore(
        loginDeps(there, {
          serve: async () => ({
            close: async () => {},
            clients: () => [{ kind: 'app' }],
          }),
        }),
      );
      await opened();
      assert.ok(off.calls.includes('warm'));
      assert.ok(!off.calls.includes('openApp'));
      assert.ok(there.calls.includes('warm'));
      assert.ok(!there.calls.includes('openApp'));
    });

    test('a failure to open is in the status, and not tried again', async () => {
      const fake = fakeHost(fresh());
      fake.ready();
      let tries = 0;
      let login: (() => unknown) | null = null;
      await main.runCore(
        loginDeps(fake, {
          openApp: async () => {
            tries += 1;
            throw new Error('Opening Offlane failed (1).');
          },
          life: (_core, given) => {
            login = given.login;
            return { joined() {}, ended() {} } as unknown as CoreLife;
          },
        }),
      );
      await opened();
      assert.equal(tries, 1);
      assert.deepEqual(login!(), { startedAtLogin: true, appOpenFailed: true });
      assert.deepEqual(fake.exits, []);
    });

    test('says once how it was started: at login, by the app, or again after a restart', async () => {
      /** What a core started with `argv` over `data` says of its start. */
      const startOf = async (data: string, argv: string[]) => {
        const fake = fakeHost(data);
        fake.ready();
        const starts: string[] = [];
        await main.runCore(
          loginDeps(fake, {
            argv,
            compose: () =>
              ({
                ...loginCore(fake.calls),
                ...fakeCore(fake.calls, undefined, starts),
              }) as unknown as Core,
          }),
        );
        await opened();
        return { starts, calls: fake.calls };
      };

      assert.deepEqual((await startOf(fresh(), atLogin)).starts, ['login']);
      assert.deepEqual(
        (await startOf(fresh(), ['/x/Offlane', '--core'])).starts,
        ['app'],
      );

      // A restart's note is read once, for this and for leaving the app
      // as it was.
      const data = fresh();
      mkdirSync(path.join(data, 'core'), { recursive: true });
      writeFileSync(path.join(data, 'core', RESTART_NOTE), String(Date.now()));
      const again = await startOf(data, atLogin);
      assert.deepEqual(again.starts, ['restart']);
      assert.ok(!again.calls.includes('openApp'));
      assert.ok(!existsSync(path.join(data, 'core', RESTART_NOTE)));

      // A note left where nothing reads it isn't believed by a start that
      // wasn't at login, and stays for the one it was left for.
      const other = fresh();
      mkdirSync(path.join(other, 'core'), { recursive: true });
      writeFileSync(path.join(other, 'core', RESTART_NOTE), String(Date.now()));
      assert.deepEqual(
        (await startOf(other, ['/x/Offlane', '--core'])).starts,
        ['app'],
      );
      assert.ok(existsSync(path.join(other, 'core', RESTART_NOTE)));
    });

    test('under launchd a restart ends with the restart code, and the core started again leaves the app as it was', async () => {
      const data = fresh();
      const fake = fakeHost(data);
      fake.ready();
      let launchd: boolean | null = null;
      await main.runCore(
        loginDeps(fake, {
          env: { XPC_SERVICE_NAME: AGENT_LABEL },
          life: (_core, given) => {
            launchd = given.launchd;
            return {
              joined() {},
              ended: () => void fake.calls.push('life.ended'),
              restarting: true,
            } as unknown as CoreLife;
          },
        }),
      );
      await opened();
      assert.equal(launchd, true);
      fake.quit();
      await opened();
      assert.deepEqual(fake.exits, [RESTART_EXIT_CODE]);
      assert.ok(existsSync(path.join(data, 'core', RESTART_NOTE)));

      // launchd starts it again, with --login once more.
      const again = fakeHost(data);
      again.ready();
      await main.runCore(
        loginDeps(again, { env: { XPC_SERVICE_NAME: AGENT_LABEL } }),
      );
      await opened();
      assert.ok(!again.calls.includes('openApp'));
      assert.ok(!existsSync(path.join(data, 'core', RESTART_NOTE)));
    });

    test('not under launchd, a restart ends with 0 and leaves no note', async () => {
      const data = fresh();
      const fake = fakeHost(data);
      fake.ready();
      await main.runCore(
        loginDeps(fake, {
          life: () =>
            ({
              joined() {},
              ended() {},
              restarting: true,
            }) as unknown as CoreLife,
        }),
      );
      fake.quit();
      await opened();
      assert.deepEqual(fake.exits, [0]);
      assert.ok(!existsSync(path.join(data, 'core', RESTART_NOTE)));
    });

    test('Stop under launchd ends with 0, so launchd leaves it stopped', async () => {
      const fake = fakeHost(fresh());
      fake.ready();
      await main.runCore(
        loginDeps(fake, {
          env: { XPC_SERVICE_NAME: AGENT_LABEL },
          life: () =>
            ({
              joined() {},
              ended() {},
              restarting: false,
            }) as unknown as CoreLife,
        }),
      );
      fake.quit();
      await opened();
      assert.deepEqual(fake.exits, [0]);
    });

    test('another core already serving ends one started at login with 0, and one info line', async () => {
      for (const env of [{ XPC_SERVICE_NAME: AGENT_LABEL }, {}]) {
        for (const fault of ['already-running', 'starting'] as const) {
          const fake = fakeHost(fresh());
          fake.ready();
          const lines: string[] = [];
          await assert.rejects(
            main.runCore(
              loginDeps(fake, {
                env,
                openLog: () => ({
                  write: (level: string, line: string) =>
                    void lines.push(`${level} ${line}`),
                  close() {},
                }),
                serve: async () => {
                  throw new ListenError(fault);
                },
              }),
            ),
          );
          assert.deepEqual(fake.exits, [0]);
          assert.ok(!fake.calls.includes('openApp'));
          assert.ok(!fake.calls.includes('core.start'));
          // That it ends, once, and no error.
          assert.deepEqual(
            lines.filter((line) => line.includes('Already running')),
            ['info Already running; this one ends.'],
          );
          assert.ok(!lines.some((line) => line.startsWith('error')));
        }
      }
    });

    test('any other start that finds a core serving keeps its error: with 1, or with 0 under launchd', async () => {
      for (const [env, code] of [
        [{ XPC_SERVICE_NAME: AGENT_LABEL }, 0],
        [{}, 1],
      ] as const) {
        const fake = fakeHost(fresh());
        fake.ready();
        const lines: string[] = [];
        await assert.rejects(
          main.runCore(
            loginDeps(fake, {
              argv: ['/x/Offlane', '--core'],
              env,
              openLog: () => ({
                write: (level: string, line: string) =>
                  void lines.push(`${level} ${line}`),
                close() {},
              }),
              serve: async () => {
                throw new ListenError('already-running');
              },
            }),
          ),
        );
        assert.deepEqual(fake.exits, [code]);
        assert.ok(
          lines.some((line) => line.startsWith('error Could not start')),
        );
        assert.ok(!lines.some((line) => line.includes('Already running')));
      }
      // Started at login, a failure of another kind is still an error.
      const fake = fakeHost(fresh());
      fake.ready();
      const lines: string[] = [];
      await assert.rejects(
        main.runCore(
          loginDeps(fake, {
            openLog: () => ({
              write: (level: string, line: string) =>
                void lines.push(`${level} ${line}`),
              close() {},
            }),
            serve: async () => {
              throw new ListenError('occupied');
            },
          }),
        ),
      );
      assert.deepEqual(fake.exits, [1]);
      assert.ok(lines.some((line) => line.startsWith('error Could not start')));
    });

    test('a quit while it warms opens nothing', async () => {
      const fake = fakeHost(fresh());
      fake.ready();
      let warmed!: () => void;
      await main.runCore(
        loginDeps(fake, {
          compose: () =>
            ({
              ...fakeCore(fake.calls),
              launcher: {
                service: {
                  warm: () =>
                    new Promise<void>((resolve) => (warmed = resolve)),
                  isOn: () => true,
                },
              },
            }) as unknown as Core,
        }),
      );
      await settle();
      fake.quit();
      warmed();
      await opened();
      assert.ok(!fake.calls.includes('openApp'));
      assert.deepEqual(fake.exits, [0]);
    });
  });
});
