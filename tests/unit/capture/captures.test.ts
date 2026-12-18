// SPDX-License-Identifier: GPL-3.0-or-later
// Taking captures on a real temporary folder with a fake helper: two
// displays of different sharpness, Screen Recording missing, the seven-day
// clean-up, and cancelling at each point, which leaves nothing behind.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  CAPTURE_KEEP_MS,
  CAPTURE_WORDS,
  type Capture,
} from '../../../shared/capture/types';
import type {
  HelperCommand,
  HelperRequests,
} from '../../../shared/helper/protocol';
import { CaptureError, Captures } from '../../../src/capture/captures';
import { CAPTURE_LIST, CaptureStore } from '../../../src/capture/store';
import { HelperError, type HelperRun } from '../../../src/helper/run';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'captures-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const LEAVE_OUT = ['app.offlane.desktop'];

/** Two displays: a Retina laptop (1) and a plain monitor beside it (2). */
const DISPLAYS: Record<number, { scale: number; width: number }> = {
  1: { scale: 2, width: 1512 },
  2: { scale: 1, width: 1920 },
};

type Asked = { command: HelperCommand; request: unknown };

interface FakeOptions {
  /** What a pick answers: an area of a display, a window, or Esc. */
  pick?:
    | { kind: 'area'; display: number; rect: [number, number, number, number] }
    | { kind: 'window'; window: number }
    | null;
  /** Fails the take, with this code. */
  fail?: 'failed' | 'unsupported-os';
  /** Holds the pick, or the take once its file is written, until aborted. */
  hold?: 'pick' | 'take';
}

/** A helper that writes a small file for each take, as the real one would,
 *  and notes what it was asked. */
function fakeHelper(options: FakeOptions = {}) {
  const asked: Asked[] = [];
  const held = (signal?: AbortSignal) =>
    new Promise<never>((_resolve, reject) => {
      const stop = () => reject(new HelperError('cancelled', 'Cancelled.'));
      if (signal?.aborted) stop();
      signal?.addEventListener('abort', stop, { once: true });
    });
  const run = (async (command, request, runOptions) => {
    asked.push({ command, request });
    if (command === 'capture-pick') {
      if (options.hold === 'pick') return held(runOptions?.signal);
      const picked = options.pick === undefined ? null : options.pick;
      if (picked?.kind === 'area') {
        const width = DISPLAYS[picked.display].width;
        return { picked: { ...picked, bounds: { width, height: 1000 } } };
      }
      return { picked };
    }
    if (command === 'capture-take') {
      const { target, out } = request as HelperRequests['capture-take'];
      writeFileSync(out, 'picture');
      if (options.fail) throw new HelperError(options.fail, 'No.');
      if (options.hold === 'take') return held(runOptions?.signal);
      if (target.kind === 'area') {
        const { scale } = DISPLAYS[target.display];
        return {
          width: Math.round(target.rect[2] * scale),
          height: Math.round(target.rect[3] * scale),
          scale,
          app: 'Notes',
        };
      }
      return { width: 2880, height: 1800, scale: 2, app: null };
    }
    throw new Error(`Not asked of a capture: ${command}`);
  }) as HelperRun;
  return { run, asked };
}

function setUp(
  options: FakeOptions & {
    allowed?: boolean;
    now?: () => number;
    waits?: number[];
  } = {},
) {
  const dir = path.join(root, `c${dirs++}`);
  const store = new CaptureStore(dir);
  const helper = fakeHelper(options);
  const taken: Capture[] = [];
  let asks = 0;
  const captures = new Captures({
    store,
    helper: helper.run,
    screenRecording: () => options.allowed ?? true,
    askScreenRecording: async () => {
      asks += 1;
    },
    leaveOut: LEAVE_OUT,
    onTaken: (capture) => taken.push(capture),
    now: options.now,
    wait: async (ms) => {
      options.waits?.push(ms);
    },
  });
  return { dir, store, captures, helper, taken, asks: () => asks };
}

const files = (dir: string) =>
  existsSync(dir)
    ? readdirSync(dir).filter((name) => name !== CAPTURE_LIST)
    : [];

describe('two displays of different sharpness', () => {
  test('an area is taken at its own display’s scale', async () => {
    const retina = setUp({
      pick: { kind: 'area', display: 1, rect: [100, 100, 400, 300] },
    });
    const sharp = await retina.captures.take('area');
    assert.deepEqual(
      { width: sharp?.width, height: sharp?.height, scale: sharp?.scale },
      { width: 800, height: 600, scale: 2 },
    );
    const plain = setUp({
      pick: { kind: 'area', display: 2, rect: [100, 100, 400, 300] },
    });
    const soft = await plain.captures.take('area');
    assert.deepEqual(
      { width: soft?.width, height: soft?.height, scale: soft?.scale },
      { width: 400, height: 300, scale: 1 },
    );
    assert.equal(soft?.app, 'Notes');
  });

  test('Last Area Again takes the same area of the same display', async () => {
    const { captures, helper } = setUp({
      pick: { kind: 'area', display: 2, rect: [10, 20, 640, 480] },
    });
    await captures.take('area');
    const again = await captures.take('last-area');
    assert.equal(again?.width, 640);
    const takes = helper.asked.filter((one) => one.command === 'capture-take');
    assert.deepEqual(
      takes.map(
        (one) => (one.request as HelperRequests['capture-take']).target,
      ),
      [
        { kind: 'area', display: 2, rect: [10, 20, 640, 480] },
        { kind: 'area', display: 2, rect: [10, 20, 640, 480] },
      ],
    );
    // Picked only the once.
    assert.equal(
      helper.asked.filter((one) => one.command === 'capture-pick').length,
      1,
    );
  });

  test('with no area picked before, there is nothing to take again', async () => {
    const { captures, helper } = setUp();
    await assert.rejects(captures.take('last-area'), {
      message: CAPTURE_WORDS.noArea,
    });
    assert.deepEqual(helper.asked, []);
  });

  test('the last area outlives the core', async () => {
    const first = setUp({
      pick: { kind: 'area', display: 1, rect: [0, 0, 50, 50] },
    });
    await first.captures.take('area');
    const again = new CaptureStore(first.dir);
    assert.deepEqual(await again.lastArea(), {
      display: 1,
      rect: [0, 0, 50, 50],
    });
  });
});

describe('what is taken, and how', () => {
  test('a window keeps its shadow or not, as the person chose', async () => {
    const { captures, helper, store } = setUp({
      pick: { kind: 'window', window: 77 },
    });
    await captures.take('window');
    await store.setOptions({ delay: 0, shadow: false });
    await captures.take('window');
    await captures.take('window', { shadow: true });
    const shots = helper.asked
      .filter((one) => one.command === 'capture-take')
      .map((one) => (one.request as HelperRequests['capture-take']).target);
    assert.deepEqual(shots, [
      { kind: 'window', window: 77, shadow: true },
      { kind: 'window', window: 77, shadow: false },
      { kind: 'window', window: 77, shadow: true },
    ]);
  });

  test('Offlane’s own windows are left out of every pick and picture', async () => {
    const { captures, helper } = setUp({
      pick: { kind: 'window', window: 3 },
    });
    await captures.take('window');
    await captures.take('screen');
    assert.equal(helper.asked.length, 3);
    for (const { request } of helper.asked) {
      assert.deepEqual((request as { leaveOut: string[] }).leaveOut, LEAVE_OUT);
    }
  });

  test('the delay is waited after picking and before taking', async () => {
    const waits: number[] = [];
    const { captures, helper, store } = setUp({
      waits,
      pick: { kind: 'area', display: 1, rect: [0, 0, 10, 10] },
    });
    await store.setOptions({ delay: 5, shadow: true });
    await captures.take('area');
    await captures.take('screen', { delay: 0 });
    assert.deepEqual(waits, [5000]);
    assert.deepEqual(
      helper.asked.map(({ command }) => command),
      ['capture-pick', 'capture-take', 'capture-take'],
    );
  });

  test('each capture says what it was taken of, listed, told and kept', async () => {
    // A clock that moves on with each capture, so the newest is first.
    let clock = 1_700_000_000_000;
    const { captures, taken, dir } = setUp({
      pick: { kind: 'area', display: 1, rect: [0, 0, 100, 100] },
      now: () => (clock += 1000),
    });
    const area = await captures.take('area');
    // Taken again, the area picked last is an area as any other: never
    // the window of the app in front of it.
    const again = await captures.take('last-area');
    const screen = await captures.take('screen');
    const windows = setUp({ pick: { kind: 'window', window: 9 } });
    const window = await windows.captures.take('window');
    assert.deepEqual(
      [area?.taken, again?.taken, screen?.taken, window?.taken],
      ['area', 'area', 'screen', 'window'],
    );
    assert.deepEqual(
      taken.map((one) => one.taken),
      ['area', 'area', 'screen'],
    );
    assert.deepEqual(
      (await captures.list()).map(({ id, taken }) => ({ id, taken })),
      [screen, again, area].map((one) => ({ id: one?.id, taken: one?.taken })),
    );
    // Written down, so a core started again still knows.
    const reread = new CaptureStore(dir);
    assert.deepEqual(
      (await reread.list()).map(({ taken }) => taken),
      ['screen', 'area', 'area'],
    );
  });

  test('what a capture says it was taken of is what was taken, whatever was asked', async () => {
    // A window given back where an area was asked for is taken as the
    // window it is, so it is kept as one.
    const asked = setUp({ pick: { kind: 'window', window: 5 } });
    const window = await asked.captures.take('area');
    const shot = asked.helper.asked.find(
      (one) => one.command === 'capture-take',
    )?.request as HelperRequests['capture-take'] | undefined;
    assert.deepEqual(shot?.target, { kind: 'window', window: 5, shadow: true });
    assert.equal(window?.taken, 'window');
    // An area given back where a window was asked for is an area.
    const clicked = setUp({
      pick: { kind: 'area', display: 1, rect: [0, 0, 100, 100] },
    });
    const area = await clicked.captures.take('window');
    assert.equal(area?.taken, 'area');
  });

  test('a capture kept by an older Offlane is still listed, saying nothing of what it was taken of', async () => {
    const dir = path.join(root, `c${dirs++}`);
    const id = randomUUID();
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `${id}.png`), 'picture');
    writeFileSync(
      path.join(dir, CAPTURE_LIST),
      JSON.stringify({
        v: 1,
        captures: [
          {
            id,
            kind: 'picture',
            width: 100,
            height: 100,
            scale: 2,
            app: 'Notes',
            at: 1_700_000_000_000,
            file: `${id}.png`,
          },
        ],
      }),
    );
    const store = new CaptureStore(dir);
    const [old] = await store.list();
    assert.equal(old?.id, id);
    assert.equal('taken' in old, false);
    // Swept as kept, not as a leftover.
    assert.deepEqual(await store.sweep(1_700_000_060_000, new Set()), []);
    assert.deepEqual(files(dir), [`${id}.png`]);
  });

  test('each capture is kept by id, and told without its file', async () => {
    const { captures, taken, dir } = setUp();
    const capture = await captures.take('screen');
    assert.ok(capture);
    assert.deepEqual(taken, [capture]);
    assert.equal(JSON.stringify(taken).includes(dir), false);
    assert.equal(JSON.stringify(taken).includes('.png'), false);
    assert.deepEqual(files(dir), [`${capture.id}.png`]);
    assert.deepEqual(await captures.list(), [capture]);
    await captures.remove(capture.id);
    assert.deepEqual(files(dir), []);
    assert.deepEqual(await captures.list(), []);
    await assert.rejects(captures.remove(capture.id), {
      message: CAPTURE_WORDS.gone,
    });
  });
});

describe('refusals', () => {
  test('without Screen Recording nothing is taken, and it is asked for', async () => {
    const { captures, helper, dir, asks } = setUp({ allowed: false });
    await assert.rejects(captures.take('area'), (error: unknown) => {
      assert.ok(error instanceof CaptureError);
      assert.equal(error.reason, 'allow');
      assert.equal(error.message, CAPTURE_WORDS.allow);
      return true;
    });
    assert.equal(asks(), 1);
    assert.deepEqual(helper.asked, []);
    assert.deepEqual(files(dir), []);
  });

  test('a second capture is refused while one is under way', async () => {
    const { captures } = setUp({ hold: 'pick' });
    const first = captures.take('area');
    await assert.rejects(captures.take('screen'), {
      message: CAPTURE_WORDS.busy,
    });
    captures.cancel();
    assert.equal(await first, null);
  });

  test('a helper that fails leaves no picture, and says so plainly', async () => {
    const { captures, dir } = setUp({ fail: 'failed' });
    await assert.rejects(captures.take('screen'), {
      message: CAPTURE_WORDS.failed,
    });
    assert.deepEqual(files(dir), []);
    assert.deepEqual(await captures.list(), []);
    // And the next capture can be taken.
    assert.equal(captures.busy, false);
  });

  test('a Mac older than macOS 14 is told so', async () => {
    const { captures } = setUp({ fail: 'unsupported-os' });
    await assert.rejects(captures.take('screen'), {
      message: CAPTURE_WORDS.tooOld,
    });
  });

  test('Esc picks nothing, and nothing is kept', async () => {
    const { captures, helper, dir, taken } = setUp({ pick: null });
    assert.equal(await captures.take('area'), null);
    assert.deepEqual(
      helper.asked.map(({ command }) => command),
      ['capture-pick'],
    );
    assert.deepEqual(files(dir), []);
    assert.deepEqual(taken, []);
  });
});

describe('cancel', () => {
  test('while picking', async () => {
    const { captures, helper } = setUp({ hold: 'pick' });
    const taking = captures.take('window');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(captures.cancel(), true);
    assert.equal(await taking, null);
    assert.equal(
      helper.asked.some(({ command }) => command === 'capture-take'),
      false,
    );
    assert.equal(captures.cancel(), false);
  });

  test('while waiting the delay, nothing is taken', async () => {
    const dir = path.join(root, `c${dirs++}`);
    const helper = fakeHelper({
      pick: { kind: 'area', display: 1, rect: [0, 0, 10, 10] },
    });
    const captures = new Captures({
      store: new CaptureStore(dir),
      helper: helper.run,
      screenRecording: () => true,
      askScreenRecording: async () => {},
      leaveOut: LEAVE_OUT,
    });
    const taking = captures.take('area', { delay: 10 });
    while (!helper.asked.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    captures.cancel();
    assert.equal(await taking, null);
    assert.deepEqual(
      helper.asked.map(({ command }) => command),
      ['capture-pick'],
    );
    assert.deepEqual(files(dir), []);
  });

  test('while the picture is being written, it is deleted', async () => {
    const { captures, helper, dir } = setUp({ hold: 'take' });
    const taking = captures.take('screen');
    while (!helper.asked.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(files(dir).length, 1);
    captures.cancel();
    assert.equal(await taking, null);
    assert.deepEqual(files(dir), []);
    assert.deepEqual(await captures.list(), []);
  });

  test('by the caller going: a method’s signal ends it too', async () => {
    const { captures } = setUp({ hold: 'pick' });
    const gone = new AbortController();
    const taking = captures.take('area', { signal: gone.signal });
    gone.abort();
    assert.equal(await taking, null);
    assert.equal(captures.busy, false);
  });

  test('the core stopping ends it', async () => {
    const { captures } = setUp({ hold: 'pick' });
    const taking = captures.take('area');
    captures.stop();
    assert.equal(await taking, null);
  });
});

describe('the seven-day clean-up', () => {
  test('captures seven days old go, with their files', async () => {
    let now = 1_000 * 24 * 60 * 60_000;
    const { captures, dir } = setUp({ now: () => now });
    const old = await captures.take('screen');
    now += CAPTURE_KEEP_MS - 60_000;
    const recent = await captures.take('screen');
    assert.ok(old && recent);
    assert.deepEqual(await captures.sweep(), []);
    now += 60_000;
    assert.deepEqual(await captures.sweep(), [old.id]);
    assert.deepEqual(files(dir), [`${recent.id}.png`]);
    assert.deepEqual(
      (await captures.list()).map(({ id }) => id),
      [recent.id],
    );
    // As the list on disk says, for the next start.
    const list = JSON.parse(readFileSync(path.join(dir, CAPTURE_LIST), 'utf8'));
    assert.deepEqual(
      list.captures.map(({ id }: { id: string }) => id),
      [recent.id],
    );
  });

  test('leftovers of a core that stopped half-way are swept', async () => {
    const { captures, dir, store } = setUp();
    const kept = await captures.take('screen');
    assert.ok(kept);
    writeFileSync(path.join(dir, 'half-written.png'), 'x');
    writeFileSync(path.join(dir, `${CAPTURE_LIST}.123.tmp`), '{');
    rmSync(path.join(dir, `${kept.id}.png`));
    assert.deepEqual(await captures.sweep(), [kept.id]);
    assert.deepEqual(files(dir), []);
    assert.deepEqual(await store.list(), []);
  });

  test('a picture being written is left alone', async () => {
    const { captures, helper, dir } = setUp({ hold: 'take' });
    const taking = captures.take('screen');
    while (!helper.asked.length) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    await new Promise((resolve) => setImmediate(resolve));
    await captures.sweep();
    assert.equal(files(dir).length, 1);
    captures.cancel();
    await taking;
  });

  test('a capture kept while old ones are swept is never swept', async () => {
    // The sweep is met at each point it waits at.
    for (let turns = 0; turns < 40; turns++) {
      const { store, dir } = setUp();
      await store.setLastArea({ display: 1, rect: [0, 0, 10, 10] });
      const id = randomUUID();
      const file = `${id}.png`;
      const writing = new Set([file]);
      writeFileSync(path.join(dir, file), 'x');
      const sweeping = store.sweep(Date.now(), writing);
      for (let i = 0; i < turns; i++) {
        await new Promise((resolve) =>
          i % 2 ? setImmediate(resolve) : process.nextTick(resolve),
        );
      }
      await store.add({
        id,
        kind: 'picture',
        width: 1,
        height: 1,
        scale: 1,
        at: Date.now(),
        file,
      });
      writing.delete(file);
      assert.deepEqual(await sweeping, []);
      assert.deepEqual(files(dir), [file]);
      assert.deepEqual(
        (await store.list()).map((one) => one.id),
        [id],
      );
    }
  });

  test('a list that can’t be read is set aside and starts empty, and its pictures go', async () => {
    const dir = path.join(root, `c${dirs++}`);
    const first = new Captures({
      store: new CaptureStore(dir),
      helper: fakeHelper().run,
      screenRecording: () => true,
      askScreenRecording: async () => {},
      leaveOut: LEAVE_OUT,
    });
    await first.take('screen');
    writeFileSync(path.join(dir, CAPTURE_LIST), 'not json');
    const second = new Captures({
      store: new CaptureStore(dir),
      helper: fakeHelper().run,
      screenRecording: () => true,
      askScreenRecording: async () => {},
      leaveOut: LEAVE_OUT,
    });
    await second.sweep();
    // The list itself is kept beside, as it was, for someone to look at.
    const left = files(dir);
    assert.equal(left.length, 1);
    assert.match(left[0], /^captures\.json\.unreadable-\d+$/);
    assert.equal(readFileSync(path.join(dir, left[0]), 'utf8'), 'not json');
    assert.deepEqual(await second.list(), []);
  });

  test('clearing deletes the folder and all in it', async () => {
    const { captures, store, dir } = setUp({
      pick: { kind: 'area', display: 1, rect: [0, 0, 10, 10] },
    });
    await captures.take('area');
    await store.clear();
    assert.equal(existsSync(dir), false);
    assert.equal(await store.lastArea(), null);
    assert.deepEqual(await store.list(), []);
  });
});

describe('what the helper noted of a recording', () => {
  test('is read from a file of its own; a link in its place is refused', async () => {
    const dir = realpathSync(
      mkdtempSync(path.join(tmpdir(), 'offlane-notes-')),
    );
    try {
      const store = new CaptureStore(dir);
      await store.load();
      const file = await store.notesPath('rec1');
      assert.equal(await store.readNotes('rec1'), null);
      writeFileSync(file, '');
      assert.equal(await store.readNotes('rec1'), null);
      writeFileSync(file, '{"t":"begin"}\n');
      assert.equal(await store.readNotes('rec1'), '{"t":"begin"}\n');
      // The same words elsewhere, with a link to them in the notes' place.
      const elsewhere = path.join(dir, 'elsewhere.notes');
      writeFileSync(elsewhere, '{"t":"begin"}\n');
      rmSync(file);
      symlinkSync(elsewhere, file);
      assert.equal(await store.readNotes('rec1'), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
