// SPDX-License-Identifier: GPL-3.0-or-later
// Ending a process from the launcher: who may never be ended, how it is
// asked twice, a number macOS gave to a later process, an app asked to
// quit, Force End once it is still there, and a server that comes back.
// Every request but the panel's is refused, and so is every id not handed
// out this show. The processes, the signals, the ports and the clock are
// all fakes: no real process is signalled.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { describe, test } from 'node:test';

import {
  CAME_BACK_MS,
  COULDNT_END,
  DOCKER_NOTE,
  END_WAIT_MS,
  ENDED_ALREADY,
  type EndContext,
  endQuestion,
  endsForGood,
  familyOf,
  isDocker,
  mayEndFrom,
  NOT_BY_HAND,
  PROTECTION_TEXT,
  protectionOf,
  sameProcess,
} from '../../../shared/system/endProcess';
import {
  type ProcessInfo,
  readProcesses,
} from '../../../shared/system/processes';
import {
  type EndNews,
  type EndSignal,
  isAlive,
  ProcessEnder,
  type QuitAnswer,
  sendSignal,
} from '../../../src/system/endProcess';
import { PS_ARGS, PS_TABLE } from '../../fixtures/processes';

const UID = 501;
/** The fixture's processes, with a watcher (nodemon) and its server added,
 *  and Offlane's core and a helper it started. */
function processesNow(): ProcessInfo[] {
  const base = readProcesses(PS_TABLE, PS_ARGS, ['/Applications/Offlane.app']);
  const made = (
    pid: number,
    ppid: number,
    name: string,
    script: string | null,
    extra: Partial<ProcessInfo> = {},
  ): ProcessInfo => ({
    pid,
    ppid,
    uid: UID,
    started: '2026-12-13T12:00:00',
    name,
    app: null,
    isApp: false,
    script,
    folder: null,
    system: false,
    own: false,
    ...extra,
  });
  return [
    ...base,
    made(1000, 702, 'node', 'nodemon'),
    made(1001, 1000, 'node', 'server.js'),
    made(1100, 1, 'Electron', null),
    made(1101, 1100, 'offlane-helper', null),
    made(1200, 1, 'com.docker.backend', null),
  ];
}

const CONTEXT: EndContext = { uid: UID, ownPids: new Set([1100]) };

const find = (all: readonly ProcessInfo[], pid: number) => {
  const found = all.find((one) => one.pid === pid);
  assert.ok(found, `no ${pid}`);
  return found;
};

describe('which may be ended', () => {
  const all = processesNow();

  test('the person’s own processes may', () => {
    for (const pid of [800, 801, 900, 910, 1000, 1001, 612, 615]) {
      assert.equal(
        protectionOf(find(all, pid), all, CONTEXT),
        null,
        String(pid),
      );
    }
  });

  test('macOS’s own never', () => {
    for (const pid of [1, 401, 482, 700]) {
      assert.equal(
        protectionOf(find(all, pid), all, CONTEXT),
        'macos',
        String(pid),
      );
    }
  });

  test('another user’s never', () => {
    assert.equal(protectionOf(find(all, 701), all, CONTEXT), 'other-user');
  });

  test('Offlane, its core and what they started never', () => {
    for (const pid of [950, 1100, 1101]) {
      assert.equal(
        protectionOf(find(all, pid), all, CONTEXT),
        'offlane',
        String(pid),
      );
    }
  });

  test('only from the panel', () => {
    assert.equal(mayEndFrom('panel'), true);
    for (const from of ['link', 'hotkey', 'script', 'ai', undefined, 'Panel']) {
      assert.equal(mayEndFrom(from), false, String(from));
    }
  });

  test('the same process: its number, start and name', () => {
    const one = find(all, 800);
    assert.equal(sameProcess(one, { ...one }), true);
    assert.equal(
      sameProcess(one, { ...one, started: '2026-12-13T12:30:00' }),
      false,
    );
    assert.equal(sameProcess(one, { ...one, name: 'python3' }), false);
  });
});

describe('what is asked', () => {
  const all = processesNow();

  test('it names what is ended', () => {
    assert.equal(
      endQuestion(find(all, 800), 3000),
      'Press again to end next on port 3000',
    );
    assert.equal(
      endQuestion(find(all, 612)),
      'Press again to end Visual Studio Code',
    );
    assert.equal(
      endQuestion(find(all, 900), 5432, true),
      'Press again to force postgres on port 5432 to end',
    );
  });

  test('Docker says every container stops', () => {
    const docker = find(all, 1200);
    assert.equal(isDocker(docker), true);
    assert.equal(isDocker(find(all, 800)), false);
    assert.equal(
      endQuestion(docker, 8080),
      `Press again to end com.docker.backend on port 8080. ${DOCKER_NOTE}`,
    );
  });
});

describe('the family', () => {
  const all = processesNow();

  test('a watcher is what ends its server for good', () => {
    assert.equal(endsForGood(1001, all, CONTEXT)?.pid, 1000);
    // npm's node, started from the shell, runs next's server.
    assert.equal(endsForGood(801, all, CONTEXT)?.pid, 800);
    // Started from the shell itself: it is its own end.
    assert.equal(endsForGood(900, all, CONTEXT)?.pid, 900);
    assert.equal(endsForGood(4242, all, CONTEXT), null);
  });

  test('never up into an app, or something that may not be ended', () => {
    assert.equal(endsForGood(615, all, CONTEXT)?.pid, 615);
    assert.equal(endsForGood(1101, all, CONTEXT)?.pid, 1101);
  });

  test('never up into an app’s helper, which runs other things too', () => {
    const server = { ...find(all, 1001), pid: 1300, ppid: 615 };
    const now = [...all, server];
    assert.equal(endsForGood(1300, now, CONTEXT)?.pid, 1300);
    assert.deepEqual(
      familyOf(1300, now, CONTEXT).filter((step) => step.end),
      [{ name: 'server.js', end: true }],
    );
  });

  test('from the terminal down, the one that ends it marked', () => {
    assert.deepEqual(familyOf(801, all, CONTEXT), [
      { name: 'Terminal' },
      { name: 'login' },
      { name: 'zsh' },
      { name: 'next', end: true },
      { name: 'start-server.js' },
    ]);
    assert.deepEqual(familyOf(1001, all, CONTEXT).slice(-2), [
      { name: 'nodemon', end: true },
      { name: 'server.js' },
    ]);
  });

  test('nothing marked where nothing may be ended', () => {
    assert.deepEqual(familyOf(1101, all, CONTEXT), [
      { name: 'Electron' },
      { name: 'offlane-helper' },
    ]);
  });

  test('a loop of parents ends', () => {
    const looped = [{ ...find(all, 1000), ppid: 1001 }, find(all, 1001)];
    assert.ok(familyOf(1001, looped, CONTEXT).length <= 2);
    assert.ok(endsForGood(1001, looped, CONTEXT));
  });
});

/** An ender over fake processes, signals, ports and clock. */
function made(
  options: {
    withPorts?: boolean;
    wait?: (ms: number) => Promise<void>;
  } = {},
) {
  const state = {
    now: 1_000_000,
    all: processesNow(),
    /** Processes that ignore the usual signal to end. */
    stubborn: new Set<number>(),
    /** Who starts again once ended, as whom. */
    respawn: new Map<number, ProcessInfo>(),
    /** Port to the pids listening on it. */
    ports: new Map<number, number[]>([[3000, [1001]]]),
    ids: 0,
  };
  const signals: [number, EndSignal][] = [];
  const quits: [number, boolean][] = [];
  const news: EndNews[] = [];
  const gone = (pid: number) => {
    state.all = state.all.filter((one) => one.pid !== pid);
    for (const [port, pids] of state.ports) {
      state.ports.set(
        port,
        pids.filter((one) => one !== pid),
      );
    }
    const again = state.respawn.get(pid);
    if (again) {
      state.all.push(again);
      for (const [port, pids] of state.ports) {
        if (pids.length === 0) state.ports.set(port, [again.pid]);
      }
    }
  };
  const ender = new ProcessEnder({
    processes: { list: async () => state.all },
    uid: UID,
    ownPids: () => new Set([1100]),
    signal: (pid, signal) => {
      signals.push([pid, signal]);
      if (!state.all.some((one) => one.pid === pid)) return false;
      if (signal === 'SIGKILL' || !state.stubborn.has(pid)) gone(pid);
      return true;
    },
    alive: (pid) => state.all.some((one) => one.pid === pid),
    quitApp: (pid, force) => {
      quits.push([pid, force]);
      gone(pid);
      return 'asked';
    },
    ...(options.withPorts === false
      ? {}
      : { listeners: async (port: number) => state.ports.get(port) ?? [] }),
    tell: (one) => news.push(one),
    newId: () => `process:${(state.ids += 1)}`,
    wait: async (ms) => {
      await options.wait?.(ms);
      state.now += ms;
    },
    now: () => state.now,
    log: () => {},
  });
  const hand = (pid: number, port?: number) =>
    ender.hand(find(state.all, pid), state.all, port);
  return { ender, state, signals, quits, news, hand, gone };
}

describe('handing out', () => {
  test('one that may not be ended gets no id', () => {
    const { hand } = made();
    for (const pid of [1, 401, 701, 950, 1100, 1101]) {
      assert.equal(hand(pid), null, String(pid));
    }
  });

  test('the same id all show, and a new one the next', () => {
    const { ender, hand } = made();
    const first = hand(1001, 3000);
    assert.equal(hand(1001, 3000), first);
    assert.notEqual(hand(1001), first);
    assert.equal(ender.has(first), true);
    ender.clear();
    assert.equal(ender.has(first), false);
    const next = hand(1001, 3000);
    assert.notEqual(next, first);
  });

  test('ids can’t be guessed', () => {
    const ender = new ProcessEnder({
      processes: { list: async () => [] },
      uid: UID,
      ownPids: () => new Set(),
      quitApp: () => 'refused',
      signal: () => false,
      alive: () => false,
    });
    const all = processesNow();
    const one = ender.hand(find(all, 900), all);
    const two = ender.hand(find(all, 910), all);
    assert.match(one ?? '', /^process:[0-9a-f-]{36}$/);
    assert.notEqual(one, two);
  });
});

describe('refused', () => {
  test('from a link, a hotkey, a script or an AI app, even with an id', async () => {
    const { ender, hand, signals } = made();
    const id = hand(1001, 3000);
    for (const from of ['link', 'hotkey', 'script', 'ai'] as const) {
      for (let press = 0; press < 2; press += 1) {
        assert.deepEqual(await ender.end(id, { from }), {
          kind: 'refused',
          why: NOT_BY_HAND,
        });
        assert.deepEqual(await ender.end(id, { from, force: true }), {
          kind: 'refused',
          why: NOT_BY_HAND,
        });
      }
    }
    assert.deepEqual(signals, []);
  });

  test('an id not handed out, or from a show before', async () => {
    const { ender, hand, signals } = made();
    for (const id of ['process:1', 'process:999', 42, null, '']) {
      assert.deepEqual(await ender.end(id, { from: 'panel' }), {
        kind: 'refused',
        why: NOT_BY_HAND,
      });
    }
    const id = hand(1001, 3000);
    assert.equal((await ender.end(id, { from: 'panel' })).kind, 'ask');
    ender.clear();
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'refused',
      why: NOT_BY_HAND,
    });
    assert.deepEqual(signals, []);
  });

  test('a process whose number is now another’s', async () => {
    const { ender, hand, state, signals } = made();
    const id = hand(1001, 3000);
    assert.equal((await ender.end(id, { from: 'panel' })).kind, 'ask');
    // It ended, and macOS gave its number to a later process.
    state.all = state.all.map((one) =>
      one.pid === 1001 ? { ...one, started: '2026-12-13T12:05:00' } : one,
    );
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'refused',
      why: ENDED_ALREADY,
    });
    assert.deepEqual(signals, []);
    assert.equal(ender.has(id), false);
  });

  test('one that has ended', async () => {
    const { ender, hand, gone, signals } = made();
    const id = hand(900);
    gone(900);
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'refused',
      why: ENDED_ALREADY,
    });
    assert.deepEqual(signals, []);
  });

  test('one that may no longer be ended, as it is read now', async () => {
    const { ender, hand, state, signals } = made();
    const id = hand(900);
    state.all = state.all.map((one) =>
      one.pid === 900 ? { ...one, uid: 0 } : one,
    );
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'refused',
      why: PROTECTION_TEXT['other-user'],
    });
    assert.deepEqual(signals, []);
  });
});

describe('ending', () => {
  test('asked twice, then the usual signal; it ends and stays ended', async () => {
    const { ender, hand, signals, news, state } = made();
    const id = hand(1001, 3000);
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'ask',
      question: 'Press again to end server.js on port 3000',
    });
    assert.deepEqual(signals, []);
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'ending',
      name: 'server.js on port 3000',
    });
    assert.deepEqual(signals, [[1001, 'SIGTERM']]);
    await ender.idle();
    assert.deepEqual(news, [
      { kind: 'ended', id, name: 'server.js on port 3000' },
    ]);
    // Its port was looked at again, after the wait.
    assert.ok(state.now >= 1_000_000 + CAME_BACK_MS);
    assert.equal(ender.has(id), false);
  });

  test('the second press counts only for the id the first named', async () => {
    const { ender, hand, signals } = made();
    const server = hand(1001, 3000);
    const postgres = hand(900, 5432);
    assert.equal((await ender.end(server, { from: 'panel' })).kind, 'ask');
    assert.equal((await ender.end(postgres, { from: 'panel' })).kind, 'ask');
    assert.equal((await ender.end(server, { from: 'panel' })).kind, 'ask');
    assert.deepEqual(signals, []);
    // Nor does End Process's press count for Force End.
    assert.equal(
      (await ender.end(server, { from: 'panel', force: true })).kind,
      'ask',
    );
    assert.deepEqual(signals, []);
  });

  test('a link’s press between the two doesn’t count', async () => {
    const { ender, hand, signals } = made();
    const id = hand(900);
    assert.equal((await ender.end(id, { from: 'panel' })).kind, 'ask');
    assert.equal((await ender.end(id, { from: 'link' })).kind, 'refused');
    assert.equal((await ender.end(id, { from: 'panel' })).kind, 'ending');
    assert.deepEqual(signals, [[900, 'SIGTERM']]);
  });

  test('an app is asked to quit, so it can offer to save', async () => {
    const { ender, hand, signals, quits } = made();
    const id = hand(612);
    await ender.end(id, { from: 'panel' });
    await ender.end(id, { from: 'panel' });
    await ender.idle();
    assert.deepEqual(quits, [[612, false]]);
    assert.deepEqual(signals, []);
  });

  test('still there after the wait: Force End, at once', async () => {
    const { ender, hand, signals, news, state } = made({ withPorts: false });
    state.stubborn.add(900);
    const id = hand(900, 5432);
    await ender.end(id, { from: 'panel' });
    const started = state.now;
    await ender.end(id, { from: 'panel' });
    await ender.idle();
    assert.ok(state.now - started >= END_WAIT_MS);
    assert.deepEqual(news, [
      { kind: 'still-running', id, name: 'postgres on port 5432' },
    ]);
    assert.equal(ender.forceOffered(id), true);
    // Asked twice already: the force goes with one press.
    assert.equal(
      (await ender.end(id, { from: 'panel', force: true })).kind,
      'ending',
    );
    await ender.idle();
    assert.deepEqual(signals, [
      [900, 'SIGTERM'],
      [900, 'SIGKILL'],
    ]);
    assert.deepEqual(news.at(-1), {
      kind: 'ended',
      id,
      name: 'postgres on port 5432',
    });
  });

  test('Force End before anything else is asked twice too', async () => {
    const { ender, hand, signals } = made();
    const id = hand(910);
    assert.deepEqual(await ender.end(id, { from: 'panel', force: true }), {
      kind: 'ask',
      question: 'Press again to force http.server to end',
    });
    await ender.end(id, { from: 'panel', force: true });
    assert.deepEqual(signals, [[910, 'SIGKILL']]);
  });

  test('a number given to another while it was waited for isn’t forced', async () => {
    const { ender, hand, news, state } = made({ withPorts: false });
    state.stubborn.add(900);
    const id = hand(900);
    await ender.end(id, { from: 'panel' });
    await ender.end(id, { from: 'panel' });
    // It ends, and its number goes to another before the wait is out.
    state.all = state.all.map((one) =>
      one.pid === 900 ? { ...one, started: '2026-12-13T12:30:00' } : one,
    );
    await ender.idle();
    assert.equal(news.at(-1)?.kind, 'ended');
    assert.equal(ender.forceOffered(id), false);
  });

  test('one that comes back: its watcher is offered', async () => {
    const { ender, hand, news, state, signals } = made();
    // nodemon starts the server again, under a new number.
    state.respawn.set(1001, {
      ...find(state.all, 1001),
      pid: 1002,
      started: '2026-12-13T12:10:00',
    });
    const id = hand(1001, 3000);
    await ender.end(id, { from: 'panel' });
    await ender.end(id, { from: 'panel' });
    await ender.idle();
    assert.deepEqual(news, [
      {
        kind: 'came-back',
        id,
        name: 'server.js on port 3000',
        parentId: 'process:2',
        parentName: 'nodemon',
      },
    ]);
    // The watcher can be ended as any process handed out.
    await ender.end('process:2', { from: 'panel' });
    await ender.end('process:2', { from: 'panel' });
    assert.deepEqual(signals, [
      [1001, 'SIGTERM'],
      [1000, 'SIGTERM'],
    ]);
  });

  test('one that comes back after the panel hid: nothing is handed out', async () => {
    const { ender, hand, news, state } = made();
    state.respawn.set(1001, {
      ...find(state.all, 1001),
      pid: 1002,
      started: '2026-12-13T12:10:00',
    });
    const id = hand(1001, 3000);
    await ender.end(id, { from: 'panel' });
    await ender.end(id, { from: 'panel' });
    ender.clear();
    await ender.idle();
    assert.deepEqual(news, [
      { kind: 'came-back', id, name: 'server.js on port 3000' },
    ]);
    assert.equal(ender.has('process:2'), false);
  });

  test('a press while it is being ended sends nothing more', async () => {
    let release = () => {};
    const held = new Promise<void>((done) => {
      release = done;
    });
    const { ender, hand, signals } = made({ wait: () => held });
    const id = hand(1001, 3000);
    await ender.end(id, { from: 'panel' });
    await ender.end(id, { from: 'panel' });
    assert.equal((await ender.end(id, { from: 'panel' })).kind, 'ending');
    assert.equal(
      (await ender.end(id, { from: 'panel', force: true })).kind,
      'ending',
    );
    release();
    await ender.idle();
    assert.deepEqual(signals, [[1001, 'SIGTERM']]);
  });
});

describe('when it can’t be done', () => {
  /** An ender over the fixtures whose app answers as given, and what it
   *  was asked and sent. */
  const withApp = (answer: QuitAnswer) => {
    const all = processesNow();
    const quits: number[] = [];
    const signals: [number, EndSignal][] = [];
    const ender = new ProcessEnder({
      processes: { list: async () => all },
      uid: UID,
      ownPids: () => new Set(),
      quitApp: (pid) => {
        quits.push(pid);
        return answer;
      },
      signal: (pid, signal) => {
        signals.push([pid, signal]);
        return false;
      },
      alive: () => true,
      log: () => {},
    });
    return { ender, quits, signals, id: ender.hand(find(all, 612), all) };
  };

  test('an app that can’t be asked is never sent a signal instead', async () => {
    const { ender, quits, signals, id } = withApp('refused');
    await ender.end(id, { from: 'panel' });
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'refused',
      why: COULDNT_END,
    });
    assert.deepEqual(quits, [612]);
    assert.deepEqual(signals, []);
    assert.equal(ender.has(id), true);
  });

  test('an app macOS doesn’t list is sent the signal', async () => {
    const { ender, quits, signals, id } = withApp('not-an-app');
    await ender.end(id, { from: 'panel' });
    await ender.end(id, { from: 'panel' });
    assert.deepEqual(quits, [612]);
    assert.deepEqual(signals, [[612, 'SIGTERM']]);
  });

  test('a signal that fails is said plainly, and logged without its name', async () => {
    const all = processesNow();
    const logged: unknown[] = [];
    const ender = new ProcessEnder({
      processes: { list: async () => all },
      uid: UID,
      ownPids: () => new Set(),
      quitApp: () => 'refused',
      signal: () => {
        throw Object.assign(new Error('kill EPERM'), { code: 'EPERM' });
      },
      alive: () => true,
      log: (message, error) => logged.push(message, error),
    });
    const id = ender.hand(find(all, 900), all);
    await ender.end(id, { from: 'panel' });
    assert.deepEqual(await ender.end(id, { from: 'panel' }), {
      kind: 'refused',
      why: COULDNT_END,
    });
    assert.ok(!JSON.stringify(logged).includes('postgres'));
  });
});

describe('the signals themselves', () => {
  test('only on a process this test started', async () => {
    const child = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)'],
      {
        stdio: 'ignore',
      },
    );
    const exited = new Promise<NodeJS.Signals | null>((done) =>
      child.once('exit', (_code, signal) => done(signal)),
    );
    try {
      assert.ok(child.pid);
      assert.equal(isAlive(child.pid), true);
      assert.equal(sendSignal(child.pid, 'SIGTERM'), true);
      assert.equal(await exited, 'SIGTERM');
      assert.equal(isAlive(child.pid), false);
      assert.equal(sendSignal(child.pid, 'SIGTERM'), false);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
