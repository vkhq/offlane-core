// SPDX-License-Identifier: GPL-3.0-or-later
// Break nudges on a fake clock, a fake idle time and fake notifications,
// with the settings in a real temporary folder: off until turned on, never
// in a call or a recording, and Later and Skip one click each.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  AWAY_MS,
  type BreakHold,
  NUDGE_BUTTONS,
  TICK_MS,
} from '../../../shared/breaks/breaks';
import { BreakNudges } from '../../../src/breaks/nudges';
import type { NoteWindow } from '../../../src/launcher/notify';

const MIN = 60 * 1000;

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'breaks-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

type Listener = (...args: never[]) => void;

/** A notification that remembers what it said and can be answered. */
class FakeNote {
  readonly listeners = new Map<string, Listener>();
  shown = false;
  constructor(
    readonly title: string,
    readonly body: string,
    readonly buttons: readonly string[],
  ) {}
  on(event: string, listener: Listener) {
    this.listeners.set(event, listener);
    return this;
  }
  show() {
    this.shown = true;
  }
  press(index: number) {
    (this.listeners.get('action') as (d: { actionIndex: number }) => void)({
      actionIndex: index,
    });
  }
}

function setUp(options: { hold?: () => Promise<BreakHold | null> } = {}) {
  let now = 0;
  let idle = 0;
  let tick: (() => void) | null = null;
  let stops = 0;
  const notes: FakeNote[] = [];
  let holds = 0;
  const breaks = new BreakNudges({
    file: path.join(folder, 'breaks.json'),
    idleMs: () => idle,
    hold: async () => {
      holds += 1;
      return (await options.hold?.()) ?? null;
    },
    make: ({ title, body, buttons }) => {
      const note = new FakeNote(title, body, buttons);
      notes.push(note);
      return note as unknown as NoteWindow;
    },
    now: () => now,
    every: (fn, ms) => {
      assert.equal(ms, TICK_MS);
      tick = fn;
      return {
        stop: () => {
          stops += 1;
          tick = null;
        },
      };
    },
  });
  /** Runs the clock minute by minute up to `minute`, looking each time. */
  const until = async (minute: number) => {
    while (now < minute * MIN) {
      now += MIN;
      if (tick) await breaks.look();
    }
  };
  return {
    breaks,
    notes,
    until,
    setIdle: (ms: number) => void (idle = ms),
    jump: (ms: number) => void (now += ms),
    ticking: () => tick !== null,
    stops: () => stops,
    holds: () => holds,
  };
}

describe('turning them on and off', () => {
  test('off until turned on: no clock, no nudge', async () => {
    const run = setUp();
    await run.breaks.start();
    assert.equal(run.ticking(), false);
    await run.until(120);
    assert.equal(run.notes.length, 0);
    const state = await run.breaks.state();
    assert.equal(state.settings.on, false);
    assert.equal(state.workingMs, null);
  });

  test('on, kept on disk and started again with the core', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 30 });
    assert.equal(run.ticking(), true);
    const kept = JSON.parse(
      await readFile(path.join(folder, 'breaks.json'), 'utf8'),
    );
    assert.deepEqual(kept, {
      v: 1,
      on: true,
      workMinutes: 30,
      laterMinutes: 10,
    });
    const again = setUp();
    await again.breaks.start();
    assert.equal(again.ticking(), true);
  });

  test('turned off, the clock stops and the stretch is forgotten', async () => {
    const run = setUp();
    await run.breaks.set({ on: true });
    await run.until(20);
    assert.ok(((await run.breaks.state()).workingMs ?? 0) > 0);
    await run.breaks.set({ on: false });
    assert.equal(run.ticking(), false);
    assert.equal(run.stops(), 1);
    assert.equal((await run.breaks.state()).workingMs, null);
  });

  test('a damaged settings file is off', async () => {
    await writeFile(path.join(folder, 'breaks.json'), '{"v":1,"on":tr');
    const run = setUp();
    await run.breaks.start();
    assert.equal(run.ticking(), false);
  });

  test('closed with the core, it stops', async () => {
    const run = setUp();
    await run.breaks.set({ on: true });
    run.breaks.close();
    assert.equal(run.ticking(), false);
    await run.breaks.look();
    assert.equal(run.notes.length, 0);
  });
});

describe('a nudge', () => {
  test('after the stretch chosen, gently, with Later and Skip', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(49);
    assert.equal(run.notes.length, 0);
    await run.until(50);
    assert.equal(run.notes.length, 1);
    const [note] = run.notes;
    assert.equal(note?.shown, true);
    assert.equal(note?.title, 'Time for a Break');
    assert.match(note?.body ?? '', /50 minutes/);
    assert.deepEqual(note?.buttons, NUDGE_BUTTONS);
  });

  test('Later is one click, and nudges again after the time chosen', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50, laterMinutes: 5 });
    await run.until(50);
    run.notes[0]?.press(0);
    await run.until(54);
    assert.equal(run.notes.length, 1);
    await run.until(55);
    assert.equal(run.notes.length, 2);
    assert.match(run.notes[1]?.body ?? '', /55 minutes/);
  });

  test('Skip is one click, and a new stretch starts', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(50);
    run.notes[0]?.press(1);
    await run.until(99);
    assert.equal(run.notes.length, 1);
    await run.until(100);
    assert.equal(run.notes.length, 2);
  });

  test('left unanswered, it comes again as Later would', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50, laterMinutes: 10 });
    await run.until(59);
    assert.equal(run.notes.length, 1);
    await run.until(60);
    assert.equal(run.notes.length, 2);
  });

  test('a face can send Later and Skip too', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(50);
    run.breaks.skip();
    assert.equal((await run.breaks.state()).workingMs, 0);
    // An old note's buttons answered after don't change the new stretch.
    run.notes[0]?.press(0);
    await run.until(99);
    assert.equal(run.notes.length, 1);
  });

  test('time away from the Mac is a break', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(40);
    run.setIdle(AWAY_MS);
    await run.until(46);
    run.setIdle(0);
    await run.until(95);
    assert.equal(run.notes.length, 0);
    await run.until(97);
    assert.equal(run.notes.length, 1);
  });

  test('the Mac asleep is a break', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(45);
    // Asleep for an hour: no look at all meanwhile.
    run.jump(60 * MIN);
    await run.until(150);
    assert.equal(run.notes.length, 0);
    await run.until(156);
    assert.equal(run.notes.length, 1);
  });
});

describe('never at the wrong moment', () => {
  for (const hold of ['call', 'recording'] as const) {
    test(`held back during a ${hold}, shown once it ends`, async () => {
      let busy = true;
      const run = setUp({ hold: async () => (busy ? hold : null) });
      await run.breaks.set({ on: true, workMinutes: 50 });
      await run.until(80);
      assert.equal(run.notes.length, 0);
      // Asked only as a nudge is due, and then every two minutes.
      assert.ok(run.holds() <= 16, String(run.holds()));
      busy = false;
      await run.until(82);
      assert.equal(run.notes.length, 1);
      assert.match(run.notes[0]?.body ?? '', /1 hour 2[12] minutes/);
    });
  }

  test('not knowing whether there is a call holds it back', async () => {
    const run = setUp({
      hold: async () => {
        throw new Error('The helper isn’t there');
      },
    });
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(70);
    assert.equal(run.notes.length, 0);
  });

  test('a call that ends with the stretch, as the person left, shows nothing', async () => {
    let answer: (hold: BreakHold | null) => void = () => {};
    const run = setUp({
      hold: () => new Promise((done) => (answer = done)),
    });
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(49);
    // The check is under way when nudges are turned off.
    const looking = (async () => {
      await run.until(50);
    })();
    await new Promise((done) => setImmediate(done));
    await run.breaks.set({ on: false });
    answer(null);
    await looking;
    assert.equal(run.notes.length, 0);
  });

  test('the hold is asked only when a nudge is due', async () => {
    const run = setUp();
    await run.breaks.set({ on: true, workMinutes: 50 });
    await run.until(49);
    assert.equal(run.holds(), 0);
  });
});
