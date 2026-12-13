// SPDX-License-Identifier: GPL-3.0-or-later
// Slow Down and Pause: which processes a row's holds reach (never macOS's,
// another user's or Offlane's), what is kept of each, `taskpolicy`'s
// arguments, and the owner of what is held: a pause kept before it is
// sent, a missed one forgotten, and everything let go on start and quit,
// only for the same process that was held. Every signal and process is a
// fake: no real process is ever touched.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  afterMove,
  groupHold,
  type HeldProcess,
  holdTargets,
  holdText,
  readHeld,
  slowArgs,
} from '../../../shared/system/holds';
import type { ProcessInfo } from '../../../shared/system/processes';
import { Holds, type HoldSignal } from '../../../src/launcher/system/holds';

const UID = 501;
const CONTEXT = { uid: UID, ownPids: new Set([900]) };

const proc = (pid: number, more: Partial<ProcessInfo> = {}): ProcessInfo => ({
  pid,
  ppid: 1,
  uid: UID,
  started: 'Sun Dec 13 12:00:00 2026',
  name: `p${pid}`,
  app: null,
  isApp: false,
  script: null,
  folder: null,
  system: false,
  own: false,
  ...more,
});

const ALL = [
  proc(100, { app: 'Mail', name: 'Mail', isApp: true }),
  proc(101, { app: 'Mail', name: 'Mail Helper' }),
  proc(102, { app: 'Mail', name: 'Mail Root', uid: 0 }),
  proc(200, { name: 'node' }),
  proc(300, { name: 'WindowServer', system: true }),
  proc(900, { name: 'Offlane', own: true }),
  proc(901, { name: 'worker', ppid: 900 }),
];

describe('the decisions', () => {
  test('an app’s processes, or one, and only what may be ended', () => {
    assert.deepEqual(
      holdTargets('app:Mail', ALL, CONTEXT).map(({ pid }) => pid),
      [100, 101],
    );
    assert.deepEqual(
      holdTargets('pid:200', ALL, CONTEXT).map(({ pid }) => pid),
      [200],
    );
    for (const key of ['pid:300', 'pid:900', 'pid:901', 'pid:102', 'x:1']) {
      assert.deepEqual(holdTargets(key, ALL, CONTEXT), [], key);
    }
  });

  test('taskpolicy’s arguments, never for a process that can’t be one', () => {
    assert.deepEqual(slowArgs(200, true), ['-b', '-p', '200']);
    assert.deepEqual(slowArgs(200, false), ['-B', '-p', '200']);
    for (const pid of [0, 1, -5, 1.5, Number.NaN]) {
      assert.equal(slowArgs(pid, true), null);
    }
  });

  test('what is kept after each move', () => {
    const node = ALL[3];
    let held = afterMove([], [node], 'pause');
    assert.deepEqual(held, [
      { pid: 200, started: node.started, name: 'node', paused: true },
    ]);
    held = afterMove(held, [node], 'slow');
    assert.deepEqual(groupHold(held, [node]), { paused: true, slowed: true });
    assert.equal(holdText(groupHold(held, [node])), 'Paused');
    held = afterMove(held, [node], 'resume');
    assert.equal(holdText(groupHold(held, [node])), 'Slowed down');
    held = afterMove(held, [node], 'full-speed');
    assert.deepEqual(held, []);
  });

  test('a later process given the same number isn’t held', () => {
    const held = afterMove([], [ALL[3]], 'pause');
    const later = proc(200, { name: 'node', started: 'Mon Dec 14 9:00:00' });
    assert.deepEqual(groupHold(held, [later]), {
      paused: false,
      slowed: false,
    });
  });

  test('what is read back from disk is checked', () => {
    assert.deepEqual(readHeld('nope'), []);
    assert.deepEqual(
      readHeld([
        { pid: 200, started: 's', name: 'node', paused: true },
        { pid: 200, started: 's', name: 'node', paused: true },
        { pid: 1, started: 's', name: 'launchd', paused: true },
        { pid: 201, started: 's', name: 'idle' },
        { pid: '202', started: 's', name: 'x', slowed: true },
        { pid: 203, started: 's', name: 'y', slowed: true, extra: 1 },
        null,
      ]),
      [
        { pid: 200, started: 's', name: 'node', paused: true },
        { pid: 203, started: 's', name: 'y', slowed: true },
      ],
    );
  });
});

/** The owner, with fakes that record what would be sent. */
function setup(live: ProcessInfo[] = ALL, reached = true) {
  let kept: HeldProcess[] = [];
  const sent: string[] = [];
  const keptWhenSent: number[] = [];
  const holds = new Holds({
    signal: (pid: number, signal: HoldSignal) => {
      sent.push(`${signal} ${pid}`);
      keptWhenSent.push(kept.length);
      return reached;
    },
    slow: async (pid, on) => {
      sent.push(`${on ? 'slow' : 'full'} ${pid}`);
      return reached;
    },
    processes: { list: async () => live },
    kept: {
      get: () => kept,
      set: (held) => {
        kept = held;
      },
    },
  });
  return {
    holds,
    sent,
    keptWhenSent,
    kept: () => kept,
    keep: (held: HeldProcess[]) => {
      kept = held;
    },
  };
}

describe('the owner', () => {
  test('a pause is kept on disk before it is sent', async () => {
    const one = setup();
    assert.equal(await one.holds.apply([ALL[3]], 'pause'), 1);
    assert.deepEqual(one.sent, ['SIGSTOP 200']);
    assert.deepEqual(one.keptWhenSent, [1]);
    assert.equal(one.holds.held().length, 1);
  });

  test('a pause that reached nothing is forgotten', async () => {
    const one = setup(ALL, false);
    assert.equal(await one.holds.apply([ALL[3]], 'pause'), 0);
    assert.deepEqual(one.kept(), []);
  });

  test('everything is let go, but only the same process', async () => {
    const later = proc(201, { name: 'other', started: 'later' });
    const one = setup([...ALL, later]);
    one.keep([
      { pid: 200, started: ALL[3].started, name: 'node', paused: true },
      { pid: 100, started: ALL[0].started, name: 'Mail', slowed: true },
      // Ended, and its number given to another since.
      { pid: 201, started: 'before', name: 'gone', paused: true },
    ]);
    await one.holds.letGoAll();
    assert.deepEqual(one.sent, ['SIGCONT 200', 'full 100']);
    assert.deepEqual(one.kept(), []);
  });

  test('all is kept for next time if the processes can’t be read', async () => {
    const one = setup();
    const held: HeldProcess[] = [
      { pid: 200, started: ALL[3].started, name: 'node', paused: true },
    ];
    one.keep(held);
    const failing = new Holds({
      signal: () => true,
      slow: async () => true,
      processes: {
        list: async () => {
          throw new Error('ps failed');
        },
      },
      kept: { get: () => one.kept(), set: (next) => one.keep(next) },
    });
    const errors = console.error;
    console.error = () => {};
    try {
      await failing.letGoAll();
    } finally {
      console.error = errors;
    }
    assert.deepEqual(one.kept(), held);
  });

  test('one about to be ended is woken with the rest of its app', async () => {
    const one = setup();
    await one.holds.apply([ALL[0], ALL[1], ALL[3]], 'pause');
    await one.holds.apply([ALL[0]], 'slow');
    one.sent.length = 0;
    one.holds.wake(100);
    assert.deepEqual(one.sent.sort(), ['SIGCONT 100', 'SIGCONT 101']);
    assert.deepEqual(
      one
        .kept()
        .map(({ pid, paused, slowed }) => [pid, paused === true, slowed])
        .sort(),
      [
        [100, false, true],
        [200, true, undefined],
      ],
    );
    // Nothing is sent to one that isn't paused.
    one.sent.length = 0;
    one.holds.wake(100);
    one.holds.wake(999);
    assert.deepEqual(one.sent, []);
  });

  test('on quitting, every pause is continued at once', async () => {
    const one = setup();
    one.keep([
      { pid: 200, started: ALL[3].started, name: 'node', paused: true },
      { pid: 100, started: ALL[0].started, name: 'Mail', slowed: true },
    ]);
    one.holds.letGoNow();
    // Sent before anything is awaited.
    assert.deepEqual(one.sent, ['SIGCONT 200']);
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(one.sent.includes('full 100'));
    assert.deepEqual(one.kept(), []);
  });
});
