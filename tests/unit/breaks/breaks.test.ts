// SPDX-License-Identifier: GPL-3.0-or-later
// Break nudges' rules on a fake clock: when a stretch of work starts and
// ends, when a nudge is due, and what Later and Skip do.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  AWAY_MS,
  BREAK_DEFAULTS,
  type BreakClock,
  checkBreakChange,
  heldBack,
  HELD_MS,
  later,
  lookAtClock,
  NO_STRETCH,
  nudged,
  nudgeWords,
  readBreakSettings,
  skipped,
  workedFor,
} from '../../../shared/breaks/breaks';

const MIN = 60 * 1000;
const on = { ...BREAK_DEFAULTS, on: true };

/** Looks once a minute from `from` to `to` minutes, with no idle time,
 *  and gives the clock and the minutes a nudge was due at. */
function work(clock: BreakClock, from: number, to: number) {
  const due: number[] = [];
  for (let minute = from; minute <= to; minute += 1) {
    const looked = lookAtClock(clock, minute * MIN, 0, on);
    clock = looked.clock;
    if (looked.due) {
      due.push(minute);
      clock = nudged(clock, minute * MIN, on);
    }
  }
  return { clock, due };
}

describe('the clock', () => {
  test('off, nothing is ever due and nothing is kept', () => {
    const looked = lookAtClock(
      { since: 0, seen: 0, quietUntil: null },
      120 * MIN,
      0,
      BREAK_DEFAULTS,
    );
    assert.equal(looked.due, false);
    assert.deepEqual(looked.clock, NO_STRETCH);
  });

  test('a nudge after the stretch chosen, then each Later after', () => {
    const { due } = work({ ...NO_STRETCH }, 0, 75);
    assert.deepEqual(due, [50, 60, 70]);
  });

  test('time away counts as a break', () => {
    let { clock } = work({ ...NO_STRETCH }, 0, 40);
    // Five minutes with no key or pointer: the stretch ends.
    const looked = lookAtClock(clock, 45 * MIN, AWAY_MS, on);
    assert.equal(looked.clock.since, null);
    clock = looked.clock;
    // Back at 46: a new stretch, due 50 minutes on.
    const back = work(clock, 46, 100);
    assert.deepEqual(back.due.slice(0, 1), [96]);
  });

  test('a short pause is still work', () => {
    const { clock } = work({ ...NO_STRETCH }, 0, 40);
    const looked = lookAtClock(clock, 41 * MIN, AWAY_MS - 1, on);
    assert.equal(looked.clock.since, 0);
  });

  test('the Mac asleep, or the core not running, is a break', () => {
    const { clock } = work({ ...NO_STRETCH }, 0, 45);
    // No look for six minutes: the Mac slept.
    const woke = lookAtClock(clock, 51 * MIN, 0, on);
    assert.equal(woke.due, false);
    // Back at the Mac as it woke: a new stretch from then.
    assert.equal(woke.clock.since, 51 * MIN);
    assert.deepEqual(work(woke.clock, 52, 101).due, [101]);
  });

  test('a clock set back is a break, never a nudge', () => {
    const { clock } = work({ ...NO_STRETCH }, 0, 49);
    const looked = lookAtClock(clock, 10 * MIN, 0, on);
    assert.equal(looked.due, false);
    assert.equal(looked.clock.since, 10 * MIN);
  });

  test('a nudge waits for the person to be at the Mac', () => {
    const { clock } = work({ ...NO_STRETCH }, 0, 49);
    assert.equal(lookAtClock(clock, 50 * MIN, 2 * MIN, on).due, false);
    assert.equal(lookAtClock(clock, 50 * MIN, 30 * 1000, on).due, true);
  });

  test('a stretch starts when the person came back, not when looked at', () => {
    const looked = lookAtClock({ ...NO_STRETCH }, 10 * MIN, 30 * 1000, on);
    assert.equal(looked.clock.since, 10 * MIN - 30 * 1000);
  });

  test('held back, it is looked at again a little later', () => {
    const { clock } = work({ ...NO_STRETCH }, 0, 49);
    const due = lookAtClock(clock, 50 * MIN, 0, on);
    assert.equal(due.due, true);
    const held = heldBack(due.clock, 50 * MIN);
    assert.equal(lookAtClock(held, 51 * MIN, 0, on).due, false);
    assert.equal(lookAtClock(held, 50 * MIN + HELD_MS, 0, on).due, true);
  });

  test('Later waits as long as chosen; Skip starts a new stretch', () => {
    const { clock } = work({ ...NO_STRETCH }, 0, 50);
    let waited = later(clock, 50 * MIN, { ...on, laterMinutes: 5 });
    for (let minute = 51; minute < 55; minute += 1) {
      const looked = lookAtClock(waited, minute * MIN, 0, on);
      assert.equal(looked.due, false, String(minute));
      waited = looked.clock;
    }
    assert.equal(lookAtClock(waited, 55 * MIN, 0, on).due, true);
    const skip = skipped(clock, 50 * MIN);
    assert.deepEqual(work(skip, 51, 100).due, [100]);
  });
});

describe('settings', () => {
  test('a change only of known fields within their limits', () => {
    assert.deepEqual(checkBreakChange({ on: true, workMinutes: 25 }), {
      on: true,
      workMinutes: 25,
    });
    assert.deepEqual(checkBreakChange({}), {});
    for (const bad of [
      null,
      [],
      { on: 'yes' },
      { workMinutes: 14 },
      { workMinutes: 181 },
      { workMinutes: 30.5 },
      { laterMinutes: 4 },
      { laterMinutes: 61 },
      { v: 1 },
      { more: 1 },
    ]) {
      assert.equal(checkBreakChange(bad), null, JSON.stringify(bad));
    }
  });

  test('read back field by field; anything damaged is off', () => {
    assert.deepEqual(readBreakSettings(null), BREAK_DEFAULTS);
    assert.deepEqual(readBreakSettings({ v: 2, on: true }), BREAK_DEFAULTS);
    assert.deepEqual(
      readBreakSettings({ v: 1, on: true, workMinutes: 2, laterMinutes: 15 }),
      { ...BREAK_DEFAULTS, on: true, laterMinutes: 15 },
    );
  });
});

describe('words', () => {
  test('how long, as a person says it', () => {
    assert.equal(workedFor(50 * MIN), '50 minutes');
    assert.equal(workedFor(1 * MIN), '1 minute');
    assert.equal(workedFor(0), '1 minute');
    assert.equal(workedFor(60 * MIN), '1 hour');
    assert.equal(workedFor(80 * MIN), '1 hour 20 minutes');
    assert.equal(workedFor(121 * MIN), '2 hours 1 minute');
    assert.equal(nudgeWords(50 * MIN).title, 'Time for a Break');
    assert.match(nudgeWords(50 * MIN).body, /50 minutes/);
  });
});
