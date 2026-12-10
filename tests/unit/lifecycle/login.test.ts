// SPDX-License-Identifier: GPL-3.0-or-later
// The core started at login: once listening it warms the launcher and opens
// the app in the background, once, unless the launcher is off or the app is
// already there; a failure is said and not tried again. Under launchd a
// restart ends with the restart code and leaves a note, so the core started
// again doesn't open the app the person may have quit; and another core
// already serving ends this one with 0, so launchd doesn't try it again.

import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  afterStop,
  AGENT_LABEL,
  backgroundAppCommand,
  failedStartCode,
  foundRunningAtLogin,
  LoginStart,
  noteRestart,
  RESTART_EXIT_CODE,
  RESTART_NOTE,
  RESTART_NOTE_MS,
  runOpen,
  startedByLaunchd,
  takeRestartNote,
  wantsLogin,
  WARM_MS,
  type LoginClock,
  type LoginDeps,
} from '../../../src/lifecycle/login';
import { ListenError } from '../../../src/transport/server';

let dir: string;
before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'core-login-')));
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

describe('how it was started', () => {
  test('only --login, exactly, is a start at login', () => {
    assert.equal(wantsLogin(['/x/Offlane', '--core', '--login']), true);
    assert.equal(wantsLogin(['/x/Offlane', '--core']), false);
    assert.equal(wantsLogin(['/x/Offlane', '--core', '--login=1']), false);
  });

  test('only the agent’s own label is launchd; one the app passes on isn’t', () => {
    assert.equal(startedByLaunchd({ XPC_SERVICE_NAME: AGENT_LABEL }), true);
    assert.equal(startedByLaunchd({}), false);
    assert.equal(startedByLaunchd({ XPC_SERVICE_NAME: '0' }), false);
    assert.equal(
      startedByLaunchd({
        XPC_SERVICE_NAME: `application.${AGENT_LABEL}.123.456`,
      }),
      false,
    );
  });
});

describe('ending', () => {
  test('a restart under launchd ends with the restart code and starts nothing', () => {
    assert.deepEqual(afterStop({ restarting: true, launchd: true }), {
      code: RESTART_EXIT_CODE,
      relaunch: false,
    });
    assert.notEqual(RESTART_EXIT_CODE, 0);
  });

  test('a restart otherwise starts the new core itself and ends with 0', () => {
    assert.deepEqual(afterStop({ restarting: true, launchd: false }), {
      code: 0,
      relaunch: true,
    });
  });

  test('Stop ends with 0 either way, so launchd leaves it stopped', () => {
    for (const launchd of [true, false]) {
      assert.deepEqual(afterStop({ restarting: false, launchd }), {
        code: 0,
        relaunch: false,
      });
    }
  });

  test('under launchd, another core serving ends this one with 0; anything else with 1', () => {
    const running = new ListenError('already-running');
    const starting = new ListenError('starting');
    const occupied = new ListenError('occupied');
    assert.equal(failedStartCode(running, true), 0);
    assert.equal(failedStartCode(starting, true), 0);
    assert.equal(failedStartCode(occupied, true), 1);
    assert.equal(failedStartCode(new Error('no data folder'), true), 1);
    assert.equal(failedStartCode(running, false), 1);
  });

  test('started at login, only another core serving or starting is found running', () => {
    const running = new ListenError('already-running');
    const starting = new ListenError('starting');
    assert.equal(foundRunningAtLogin(running, true), true);
    assert.equal(foundRunningAtLogin(starting, true), true);
    assert.equal(foundRunningAtLogin(new ListenError('occupied'), true), false);
    assert.equal(
      foundRunningAtLogin(new Error('already-running'), true),
      false,
    );
    assert.equal(foundRunningAtLogin(running, false), false);
    assert.equal(foundRunningAtLogin(starting, false), false);
  });
});

describe('opening the app', () => {
  const bundle = '/Applications/Offlane.app';
  const binary = `${bundle}/Contents/MacOS/Offlane`;

  test('a packaged app is opened through Launch Services as a new instance, behind, hidden, in the background', () => {
    assert.deepEqual(
      backgroundAppCommand({
        execPath: binary,
        argv: [binary, '--core', '--login'],
        packaged: true,
      }),
      {
        file: '/usr/bin/open',
        args: ['-n', '-g', '-j', '-a', bundle, '--args', '--background'],
      },
    );
  });

  test('nothing is opened for a packaged binary outside a bundle', () => {
    assert.equal(
      backgroundAppCommand({
        execPath: '/tmp/Offlane',
        argv: ['/tmp/Offlane', '--core', '--login'],
        packaged: true,
      }),
      null,
    );
  });

  test('a development build is started again without the core’s own arguments', () => {
    assert.deepEqual(
      backgroundAppCommand({
        execPath: '/dev/electron',
        argv: ['/dev/electron', '/dev/app', '--core', '--login'],
        packaged: false,
      }),
      { file: '/dev/electron', args: ['/dev/app', '--background'] },
    );
  });

  test('a program waited for opens when it ends with 0, and fails otherwise', async () => {
    await runOpen({ file: '/bin/sh', args: ['-c', 'exit 0'] }, { waits: true });
    await assert.rejects(
      runOpen({ file: '/bin/sh', args: ['-c', 'exit 3'] }, { waits: true }),
      /failed \(3\)/,
    );
  });

  test('one that never ends is given up on', async () => {
    await assert.rejects(
      runOpen(
        { file: '/bin/sh', args: ['-c', 'sleep 5'] },
        { waits: true, timeoutMs: 50 },
      ),
      /too long/,
    );
  });

  test('one not waited for opens once started; one that can’t start fails', async () => {
    await runOpen(
      { file: '/bin/sh', args: ['-c', 'exit 0'] },
      { waits: false },
    );
    await assert.rejects(
      runOpen({ file: path.join(dir, 'nothing-here'), args: [] }),
      /ENOENT/,
    );
  });
});

describe('the note a restart leaves', () => {
  test('is believed once, just after', () => {
    const folder = path.join(fresh(), 'core');
    noteRestart(folder, 1_000_000);
    assert.equal(statSync(path.join(folder, RESTART_NOTE)).mode & 0o777, 0o600);
    assert.equal(statSync(folder).mode & 0o777, 0o700);
    assert.equal(takeRestartNote(folder, 1_000_000 + 10_000), true);
    assert.equal(existsSync(path.join(folder, RESTART_NOTE)), false);
    assert.equal(takeRestartNote(folder, 1_000_000 + 10_000), false);
  });

  test('isn’t believed when old, from later, or not a time; and goes', () => {
    const folder = fresh();
    const note = path.join(folder, RESTART_NOTE);
    noteRestart(folder, 1_000_000);
    assert.equal(
      takeRestartNote(folder, 1_000_000 + RESTART_NOTE_MS + 1),
      false,
    );
    noteRestart(folder, 1_000_000);
    assert.equal(takeRestartNote(folder, 999_000), false);
    writeFileSync(note, 'soon');
    assert.equal(takeRestartNote(folder, 1_000_000), false);
    assert.equal(existsSync(note), false);
  });

  test('is never written or read through a link', () => {
    const folder = fresh();
    const target = path.join(folder, 'elsewhere');
    writeFileSync(target, String(1_000_000));
    symlinkSync(target, path.join(folder, RESTART_NOTE));
    assert.throws(() => noteRestart(folder, 2_000_000));
    assert.equal(readFileSync(target, 'utf8'), String(1_000_000));
    assert.equal(takeRestartNote(folder, 1_000_000), false);
    // The link is taken away, never what it points to.
    assert.equal(existsSync(path.join(folder, RESTART_NOTE)), false);
    assert.equal(existsSync(target), true);
  });
});

describe('at login', () => {
  /** A clock whose timers run only when told. */
  function fakeClock() {
    const due: { fn: () => void; ms: number }[] = [];
    const clock: LoginClock = {
      setTimeout: (fn, ms) => {
        const one = { fn, ms };
        due.push(one);
        return one;
      },
      clearTimeout: (timer) => {
        const at = due.indexOf(timer as (typeof due)[number]);
        if (at >= 0) due.splice(at, 1);
      },
    };
    return {
      clock,
      pending: () => due.length,
      waits: () => due.map(({ ms }) => ms),
      fire: () => {
        for (const one of due.splice(0)) one.fn();
      },
    };
  }

  function start(more: Partial<LoginDeps> = {}) {
    const calls: string[] = [];
    const lines: string[] = [];
    const time = fakeClock();
    const login = new LoginStart({
      warm: async () => void calls.push('warm'),
      launcherOn: () => true,
      appConnected: () => false,
      openApp: async () => void calls.push('openApp'),
      restarted: () => false,
      log: (line) => lines.push(line),
      clock: time.clock,
      ...more,
    });
    return { login, calls, lines, time };
  }

  test('warms the launcher, then opens the app once, however often asked', async () => {
    const { login, calls, time } = start();
    assert.deepEqual(login.status(), {
      startedAtLogin: true,
      appOpenFailed: false,
    });
    await Promise.all([login.run(), login.run()]);
    await login.run();
    assert.deepEqual(calls, ['warm', 'openApp']);
    assert.equal(login.step(), 'opened');
    // Its wait for warming is put away once warmed.
    assert.equal(time.pending(), 0);
  });

  test('is busy until it has opened the app or decided not to, so nothing else starts a second', async () => {
    let opened!: () => void;
    const { login } = start({
      openApp: () => new Promise<void>((resolve) => (opened = resolve)),
    });
    assert.equal(login.busy, true);
    const running = login.run();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(login.step(), 'opening');
    assert.equal(login.busy, true);
    opened();
    await running;
    assert.equal(login.busy, false);
    for (const more of [
      { launcherOn: () => false },
      { restarted: () => true },
      {
        openApp: async () => {
          throw new Error('no');
        },
      },
    ]) {
      const other = start(more);
      await other.login.run();
      assert.equal(other.login.busy, false);
    }
    const cancelled = start();
    cancelled.login.cancel();
    assert.equal(cancelled.login.busy, false);
  });

  test('not when the launcher is off', async () => {
    const { login, calls } = start({ launcherOn: () => false });
    await login.run();
    assert.deepEqual(calls, ['warm']);
    assert.equal(login.step(), 'not-needed');
    assert.equal(login.status().appOpenFailed, false);
  });

  test('not when the app is already connected, even if it came while warming', async () => {
    let connected = false;
    const { login, calls } = start({
      warm: async () => {
        calls.push('warm');
        connected = true;
      },
      appConnected: () => connected,
    });
    await login.run();
    assert.deepEqual(calls, ['warm']);
    assert.equal(login.step(), 'not-needed');
  });

  test('not when this start is a restart', async () => {
    const { login, calls } = start({ restarted: () => true });
    await login.run();
    assert.deepEqual(calls, []);
    assert.equal(login.step(), 'not-needed');
  });

  test('a failure is reported, not retried', async () => {
    let tries = 0;
    const { login, lines } = start({
      openApp: async () => {
        tries += 1;
        throw new Error('Opening Offlane failed (1).');
      },
    });
    await login.run();
    await login.run();
    assert.equal(tries, 1);
    assert.deepEqual(login.status(), {
      startedAtLogin: true,
      appOpenFailed: true,
    });
    assert.ok(lines.some((line) => /couldn’t be opened/.test(line)));
  });

  test('warming that takes too long holds the app up no longer than its time', async () => {
    const { login, calls, time } = start({ warm: () => new Promise(() => {}) });
    const running = login.run();
    await settle();
    assert.deepEqual(calls, []);
    assert.deepEqual(time.waits(), [WARM_MS]);
    time.fire();
    await running;
    assert.deepEqual(calls, ['openApp']);
  });

  test('warming that fails still opens the app', async () => {
    const { login, calls, lines } = start({
      warm: async () => {
        throw new Error('no database');
      },
    });
    await login.run();
    assert.deepEqual(calls, ['openApp']);
    assert.ok(lines.some((line) => /no database/.test(line)));
  });

  test('a core stopping while it warms opens nothing', async () => {
    let warmed!: () => void;
    const { login, calls } = start({
      warm: () => new Promise<void>((resolve) => (warmed = resolve)),
    });
    const running = login.run();
    await settle();
    login.cancel();
    warmed();
    await running;
    assert.deepEqual(calls, []);
    assert.equal(login.step(), 'cancelled');
  });
});
