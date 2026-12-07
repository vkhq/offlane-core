// SPDX-License-Identifier: GPL-3.0-or-later
// Whether the panel keeps its place while hidden, and when what was found
// for it is forgotten. The clock and the timers are fakes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ReturnAfter } from '../../shared/launcher/panel';
import { Place } from '../../src/launcher/features/place';

function made(after: ReturnAfter) {
  const state = {
    after,
    now: 1_000_000,
    forgot: 0,
    timers: new Map<number, { fn: () => void; at: number }>(),
    next: 1,
  };
  const place = new Place({
    after: () => state.after,
    forget: () => {
      state.forgot += 1;
    },
    now: () => state.now,
    setTimer: (fn, ms) => {
      state.timers.set(state.next, { fn, at: state.now + ms });
      return state.next++;
    },
    clearTimer: (timer) => void state.timers.delete(timer as number),
  });
  /** Time passes, and the timers due by then fire. */
  const pass = (ms: number) => {
    state.now += ms;
    for (const [id, timer] of state.timers) {
      if (timer.at > state.now) continue;
      state.timers.delete(id);
      timer.fn();
    }
  };
  return { place, state, pass };
}

describe('the panel’s place while hidden', () => {
  test('at once: forgotten as it hides, and never kept', () => {
    const { place, state } = made(0);
    assert.equal(place.hidden(), false);
    assert.equal(state.forgot, 1);
    assert.equal(state.timers.size, 0);
    assert.equal(place.shown(), false);
    assert.equal(state.forgot, 1);
  });

  test('shown again in time: kept, with nothing forgotten', () => {
    const { place, state, pass } = made(30);
    assert.equal(place.hidden(), true);
    assert.equal(state.forgot, 0);
    pass(29_000);
    assert.equal(place.shown(), true);
    assert.equal(state.forgot, 0);
    // Showing, nothing is forgotten however long it stays.
    assert.equal(state.timers.size, 0);
    pass(120_000);
    assert.equal(state.forgot, 0);
  });

  test('not shown again in time: forgotten when the time is up, once', () => {
    const { place, state, pass } = made(30);
    place.hidden();
    pass(30_000);
    assert.equal(state.forgot, 1);
    assert.equal(place.shown(), false);
    assert.equal(state.forgot, 1);
  });

  test('a timer that stood still while the Mac slept doesn’t keep the place', () => {
    const { place, state } = made(90);
    place.hidden();
    // The clock moved on; the timer never fired.
    state.now += 8 * 60 * 60 * 1000;
    assert.equal(place.shown(), false);
    assert.equal(state.forgot, 1);
    assert.equal(state.timers.size, 0);
  });

  test('never: kept however long, with no timer', () => {
    const { place, state, pass } = made('never');
    assert.equal(place.hidden(), true);
    assert.equal(state.timers.size, 0);
    pass(7 * 24 * 60 * 60 * 1000);
    assert.equal(place.shown(), true);
    assert.equal(state.forgot, 0);
  });

  test('each hide starts its time afresh', () => {
    const { place, state, pass } = made(30);
    place.hidden();
    pass(20_000);
    assert.equal(place.shown(), true);
    place.hidden();
    pass(20_000);
    assert.equal(place.shown(), true);
    assert.equal(state.forgot, 0);
  });

  test('hidden twice with no show between, what was found is forgotten once more and the time starts again', () => {
    const { place, state, pass } = made(30);
    place.hidden();
    pass(10_000);
    place.hidden();
    assert.equal(state.forgot, 1);
    assert.equal(state.timers.size, 1);
    pass(29_000);
    assert.equal(place.shown(), true);
  });

  test('the setting changed to at once while hidden: the place is lost as it shows', () => {
    const { place, state } = made('never');
    place.hidden();
    state.after = 0;
    assert.equal(place.shown(), false);
    assert.equal(state.forgot, 1);
  });

  test('dropped (turned off, reset, another time chosen): forgotten now, once', () => {
    const { place, state, pass } = made(90);
    place.hidden();
    place.drop();
    assert.equal(state.forgot, 1);
    assert.equal(state.timers.size, 0);
    place.drop();
    pass(90_000);
    assert.equal(state.forgot, 1);
    assert.equal(place.shown(), false);
    // Dropped while showing, there is nothing to forget.
    place.drop();
    assert.equal(state.forgot, 1);
  });
});
