// SPDX-License-Identifier: GPL-3.0-or-later
// Tweaks: which are on, and running those that are. The tweaks are fakes
// that write down what is done to them, and macOS's permissions are a
// table: nothing is asked of the real Mac.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type {
  NeedState,
  TweakNeed,
  TweakSpec,
} from '../../../shared/tweaks/types';
import {
  type FeatureTweak,
  type OwnTweak,
  STOPPED_WORKING,
  type TweakContext,
  Tweaks,
} from '../../../src/tweaks';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tweaks-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newFile = () => path.join(root, String((dirs += 1)), 'tweaks.json');

/** Tweaks kept on in a file, as an earlier core left it. */
function keptOn(file: string, ...ids: string[]): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify({
      v: 1,
      tweaks: Object.fromEntries(ids.map((id) => [id, { on: true }])),
    }),
  );
}

const spec = (id: string, more: Partial<TweakSpec> = {}): TweakSpec => ({
  id,
  group: 'everyday',
  title: 'A Tweak',
  detail: 'Does a thing.',
  needs: [],
  ...more,
});

interface Fake extends OwnTweak {
  ctx: TweakContext | null;
  starts: number;
}

function own(
  id: string,
  log: string[],
  more: Partial<TweakSpec> & {
    startThrows?: boolean;
    stopThrows?: boolean;
  } = {},
): Fake {
  const { startThrows, stopThrows, ...rest } = more;
  const fake: Fake = {
    spec: spec(id, rest),
    ctx: null,
    starts: 0,
    start(ctx) {
      fake.ctx = ctx;
      fake.starts += 1;
      log.push(`start ${id} ${JSON.stringify(ctx.options())}`.trim());
      if (startThrows) throw new Error('/Users/someone/private went wrong');
    },
    stop() {
      log.push(`stop ${id}`);
      if (stopThrows) throw new Error('could not stop');
    },
  };
  return fake;
}

function setUp(
  options: { file?: string; macos?: string | null; askGrants?: boolean } = {},
) {
  const file = options.file ?? newFile();
  const states = new Map<TweakNeed, NeedState>();
  const asked: TweakNeed[] = [];
  const logs: string[] = [];
  let changes = 0;
  const tweaks = new Tweaks({
    file,
    need: (need) => states.get(need) ?? 'missing',
    ask: (need) => {
      asked.push(need);
      if (options.askGrants) states.set(need, 'granted');
    },
    macos: () => (options.macos === undefined ? '15.0' : options.macos),
    changed: () => {
      changes += 1;
    },
    log: (message) => logs.push(message),
  });
  return { tweaks, file, states, asked, logs, changes: () => changes };
}

const rowOf = async (tweaks: Tweaks, id: string) => {
  const row = (await tweaks.list()).find((one) => one.id === id);
  assert.ok(row, id);
  return row;
};

describe('Tweaks', () => {
  test('start those on once the core is up, in the order added, and stop them last started first', async () => {
    const log: string[] = [];
    const file = newFile();
    keptOn(file, 'a', 'c');
    const { tweaks } = setUp({ file });
    for (const id of ['a', 'b', 'c']) tweaks.add(own(id, log));
    // Nothing starts before the core is up.
    assert.deepEqual(log, []);
    await tweaks.start();
    assert.deepEqual(log, ['start a {}', 'start c {}']);
    await tweaks.set({ id: 'b', on: true });
    assert.deepEqual(log.slice(2), ['start b {}']);
    assert.equal(tweaks.isRunning('b'), true);
    await tweaks.stop();
    assert.deepEqual(log.slice(3), ['stop b', 'stop c', 'stop a']);
    // Stopped, nothing starts again, though it may still be turned on.
    await tweaks.start();
    await tweaks.set({ id: 'b', on: true });
    assert.equal(log.length, 6);
    assert.equal(tweaks.isRunning('a'), false);
  });

  test('turned off, a tweak stops and stays off after a restart', async () => {
    const log: string[] = [];
    const { tweaks, file } = setUp();
    tweaks.add(own('a', log));
    await tweaks.start();
    const on = await tweaks.set({ id: 'a', on: true });
    assert.deepEqual([on.on, on.running], [true, true]);
    const off = await tweaks.set({ id: 'a', on: false });
    assert.deepEqual([off.on, off.running], [false, false]);
    assert.deepEqual(log, ['start a {}', 'stop a']);
    const again = setUp({ file });
    again.tweaks.add(own('a', log));
    await again.tweaks.start();
    assert.equal((await rowOf(again.tweaks, 'a')).on, false);
    assert.equal(log.length, 2);
  });

  test('one missing a permission doesn’t start, says what it is missing, and starts once it has it', async () => {
    const log: string[] = [];
    const file = newFile();
    keptOn(file, 'keys');
    const { tweaks, states, asked } = setUp({ file });
    tweaks.add(
      own('keys', log, { needs: ['input-monitoring', 'accessibility'] }),
    );
    states.set('accessibility', 'granted');
    await tweaks.start();
    // Never asked for at start, only when the person turns it on.
    assert.deepEqual(asked, []);
    assert.deepEqual(log, []);
    let row = await rowOf(tweaks, 'keys');
    assert.deepEqual([row.on, row.running], [true, false]);
    assert.deepEqual(row.missing, ['input-monitoring']);
    assert.equal(row.error, undefined);
    // Turned on again by the person: macOS is asked for only what's missing.
    await tweaks.set({ id: 'keys', on: true });
    assert.deepEqual(asked, ['input-monitoring']);
    assert.deepEqual(log, []);
    // Allowed in System Settings meanwhile: the next look starts it.
    states.set('input-monitoring', 'granted');
    row = await rowOf(tweaks, 'keys');
    assert.deepEqual([row.running, row.missing], [true, []]);
    assert.deepEqual(log, ['start keys {}']);
    // Taken away again: it stops, and waits, still on.
    states.set('accessibility', 'missing');
    row = await rowOf(tweaks, 'keys');
    assert.deepEqual(
      [row.on, row.running, row.missing],
      [true, false, ['accessibility']],
    );
    assert.deepEqual(log.slice(1), ['stop keys']);
  });

  test('one whose permission can’t be read doesn’t start', async () => {
    const log: string[] = [];
    const { tweaks, states } = setUp();
    tweaks.add(own('cam', log, { needs: ['camera'] }));
    states.set('camera', 'unknown');
    await tweaks.start();
    const row = await tweaks.set({ id: 'cam', on: true });
    assert.deepEqual(
      [row.on, row.running, row.missing],
      [true, false, ['camera']],
    );
    assert.deepEqual(log, []);
  });

  test('one given its permission as it is turned on starts at once', async () => {
    const log: string[] = [];
    const { tweaks, asked } = setUp({ askGrants: true });
    tweaks.add(own('keys', log, { needs: ['input-monitoring'] }));
    await tweaks.start();
    const row = await tweaks.set({ id: 'keys', on: true });
    assert.deepEqual(asked, ['input-monitoring']);
    assert.equal(row.running, true);
  });

  test('one that throws as it starts is stopped, turned off and reported, and the others keep running', async () => {
    const log: string[] = [];
    const file = newFile();
    keptOn(file, 'a', 'bad', 'c');
    const { tweaks, logs, changes } = setUp({ file });
    const bad = own('bad', log, { startThrows: true });
    tweaks.add(own('a', log));
    tweaks.add(bad);
    tweaks.add(own('c', log));
    await tweaks.start();
    // What it set up before it threw is let go of.
    assert.deepEqual(log, [
      'start a {}',
      'start bad {}',
      'stop bad',
      'start c {}',
    ]);
    assert.equal(tweaks.isRunning('a'), true);
    assert.equal(tweaks.isRunning('c'), true);
    assert.ok(changes() > 0);
    const row = await rowOf(tweaks, 'bad');
    assert.deepEqual(
      [row.on, row.running, row.error],
      [false, false, STOPPED_WORKING],
    );
    // What went wrong is logged, never shown: it may hold a path.
    assert.ok(logs.some((line) => line.includes('went wrong')));
    assert.doesNotMatch(row.error ?? '', /Users/);
    // Kept off for the next start.
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).tweaks.bad, {
      on: false,
      options: {},
    });
    // Turned on again by the person, it is tried again.
    await tweaks.set({ id: 'bad', on: true });
    assert.equal(bad.starts, 2);
  });

  test('one that says it stopped working is stopped and turned off; an earlier start’s word is ignored', async () => {
    const log: string[] = [];
    const { tweaks } = setUp();
    const a = own('a', log);
    tweaks.add(a);
    tweaks.add(own('b', log));
    await tweaks.start();
    await tweaks.set({ id: 'a', on: true });
    await tweaks.set({ id: 'b', on: true });
    const first = a.ctx;
    a.ctx?.failed(new Error('/Volumes/x gone'));
    const row = await rowOf(tweaks, 'a');
    assert.deepEqual(
      [row.on, row.running, row.error],
      [false, false, STOPPED_WORKING],
    );
    assert.equal(tweaks.isRunning('b'), true);
    // Started again, the first start failing again changes nothing.
    await tweaks.set({ id: 'a', on: true });
    first?.failed(new Error('late'));
    const again = await rowOf(tweaks, 'a');
    assert.deepEqual([again.running, again.error], [true, undefined]);
    assert.deepEqual(log, ['start a {}', 'start b {}', 'stop a', 'start a {}']);
  });

  test('one whose stop throws is let go of, and the rest still stop', async () => {
    const log: string[] = [];
    const file = newFile();
    keptOn(file, 'a', 'b');
    const { tweaks, logs } = setUp({ file });
    tweaks.add(own('a', log));
    tweaks.add(own('b', log, { stopThrows: true }));
    await tweaks.start();
    await tweaks.stop();
    assert.deepEqual(log.slice(2), ['stop b', 'stop a']);
    assert.ok(logs.some((line) => line.includes('couldn’t stop')));
  });

  test('one for a newer macOS is refused, with nothing changed', async () => {
    const log: string[] = [];
    const { tweaks, file } = setUp({ macos: '14.2' });
    tweaks.add(own('new', log, { minMacOS: '14.4' }));
    await tweaks.start();
    await assert.rejects(
      tweaks.set({ id: 'new', on: true }),
      /Needs macOS 14.4 or later/,
    );
    const row = await rowOf(tweaks, 'new');
    assert.deepEqual(
      [row.on, row.error],
      [false, 'Needs macOS 14.4 or later.'],
    );
    assert.throws(() => readFileSync(file));
    // Turning it off is never refused.
    await tweaks.set({ id: 'new', on: false });
  });

  test('new settings start it again with them; settings it can’t take are refused, with nothing changed', async () => {
    const log: string[] = [];
    const { tweaks, file } = setUp();
    tweaks.add(
      own('opt', log, {
        options: [
          {
            id: 'mode',
            label: 'Mode',
            kind: 'dropdown',
            value: 'a',
            options: [
              { value: 'a', label: 'A' },
              { value: 'b', label: 'B' },
            ],
          },
        ],
      }),
    );
    await tweaks.start();
    await tweaks.set({ id: 'opt', on: true });
    const row = await tweaks.set({
      id: 'opt',
      on: true,
      options: { mode: 'b' },
    });
    assert.deepEqual(row.values, { mode: 'b' });
    assert.deepEqual(log, [
      'start opt {"mode":"a"}',
      'stop opt',
      'start opt {"mode":"b"}',
    ]);
    // The same settings again: left running.
    await tweaks.set({ id: 'opt', on: true, options: { mode: 'b' } });
    assert.equal(log.length, 3);
    const before = readFileSync(file, 'utf8');
    await assert.rejects(
      tweaks.set({ id: 'opt', on: false, options: { mode: 'c' } }),
    );
    await assert.rejects(
      tweaks.set({ id: 'opt', on: false, options: { other: 'a' } }),
    );
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.equal(tweaks.isRunning('opt'), true);
  });

  test('a change that can’t be saved is refused whole', async () => {
    const log: string[] = [];
    const blocker = path.join(root, `blocker-${(dirs += 1)}`);
    writeFileSync(blocker, 'a file, not a folder');
    const { tweaks } = setUp({ file: path.join(blocker, 'tweaks.json') });
    tweaks.add(own('a', log));
    await tweaks.start();
    await assert.rejects(tweaks.set({ id: 'a', on: true }), {
      message: 'Your tweaks couldn’t be saved.',
    });
    assert.deepEqual(log, []);
    assert.equal((await rowOf(tweaks, 'a')).on, false);
  });

  test('a file that can’t be read leaves every tweak off', async () => {
    const log: string[] = [];
    const file = newFile();
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, '{ not json');
    const { tweaks } = setUp({ file });
    tweaks.add(own('a', log));
    await tweaks.start();
    assert.equal((await rowOf(tweaks, 'a')).on, false);
    assert.deepEqual(log, []);
  });

  test('one added after the core is up starts if it is on', async () => {
    const log: string[] = [];
    const file = newFile();
    keptOn(file, 'late');
    const { tweaks } = setUp({ file });
    await tweaks.start();
    tweaks.add(own('late', log));
    await tweaks.list();
    assert.deepEqual(log, ['start late {}']);
    assert.throws(() => tweaks.add(own('late', log)), /twice/);
  });

  test('a settings reset stops every tweak, turns it off and deletes the file', async () => {
    const log: string[] = [];
    const file = newFile();
    keptOn(file, 'a', 'b');
    const { tweaks } = setUp({ file });
    tweaks.add(own('a', log));
    tweaks.add(own('b', log));
    await tweaks.start();
    await tweaks.reset();
    assert.deepEqual(log.slice(2), ['stop b', 'stop a']);
    assert.throws(() => readFileSync(file), { code: 'ENOENT' });
    for (const row of await tweaks.list()) {
      assert.deepEqual([row.id, row.on, row.running], [row.id, false, false]);
    }
    assert.equal(log.length, 4);
  });

  test('a tweak this Mac doesn’t have is refused', async () => {
    const { tweaks } = setUp();
    await tweaks.start();
    await assert.rejects(
      tweaks.set({ id: 'nope', on: true }),
      /isn’t on this Mac/,
    );
  });

  test('a switch from before is changed through its feature, which keeps it', async () => {
    const writes: [boolean, unknown][] = [];
    let on = false;
    let refuse: string | null = null;
    const feature: FeatureTweak = {
      spec: spec('old', {
        needs: ['bluetooth'],
        options: [{ id: 'x', label: 'X', kind: 'checkbox', value: false }],
      }),
      kept: {
        read: () => ({ on, options: { x: on } }),
        write: (next, options) => {
          if (refuse) throw new Error(refuse);
          writes.push([next, options]);
          on = next;
        },
      },
    };
    const { tweaks, file, states, asked } = setUp();
    tweaks.add(feature);
    await tweaks.start();
    let row = await tweaks.set({ id: 'old', on: true, options: { x: true } });
    assert.deepEqual(writes, [[true, { x: true }]]);
    assert.deepEqual(
      [row.on, row.running, row.missing],
      [true, false, ['bluetooth']],
    );
    // Its feature asks for what it needs; nothing is kept here.
    assert.deepEqual(asked, []);
    assert.throws(() => readFileSync(file));
    states.set('bluetooth', 'granted');
    row = await rowOf(tweaks, 'old');
    assert.deepEqual([row.on, row.running, row.missing], [true, true, []]);
    // Refused by the feature: nothing changes, and the reason is passed on.
    refuse = 'This Mac can’t switch Bluetooth';
    await assert.rejects(tweaks.set({ id: 'old', on: false }), /can’t switch/);
    assert.equal((await rowOf(tweaks, 'old')).on, true);
    // Changed by the feature itself (its old switch): the list follows.
    on = false;
    assert.equal((await rowOf(tweaks, 'old')).on, false);
    // A stop asks nothing of it.
    await tweaks.stop();
    assert.equal(writes.length, 1);
  });
});
