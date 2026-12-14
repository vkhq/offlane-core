// SPDX-License-Identifier: GPL-3.0-or-later
// The core's clean-ups of its own memory, on a fake clock: the first a while
// after the start; later ones only after a busy spell and a quiet minute, at
// most every ten minutes, and only once the heap has grown; never while it
// isn't quiet; one timer however busy it gets; a few lines in the log at
// most; and nothing more once one took too long, no collection could be
// had, or the core is stopping.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  grownEnough,
  takeCollector,
  Tidy,
  TIDY_EVERY_MS,
  TIDY_FIRST_MS,
  TIDY_GROWTH_BYTES,
  TIDY_LONGEST_MS,
  TIDY_QUIET_MS,
  tidyCore,
  tidyDelay,
  type TidiedCore,
  type TidyClock,
  type TidyDeps,
} from '../../../src/lifecycle/tidy';

const MB = 1024 * 1024;

/** A clock the test moves on, which runs each timer as its time comes. */
function fakeClock() {
  let now = 0;
  let timers: { at: number; fn: () => void }[] = [];
  const clock: TidyClock = {
    now: () => now,
    setTimeout: (fn, ms) => {
      const timer = { at: now + ms, fn };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (timer) => {
      timers = timers.filter((one) => one !== timer);
    },
  };
  return {
    clock,
    get now() {
      return now;
    },
    /** Timers set and not yet run or cleared. */
    get pending() {
      return timers.length;
    },
    /** Moves the clock on by `ms`, running each timer that comes due. */
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = timers
          .filter((timer) => timer.at <= end)
          .sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((timer) => timer !== due);
        now = due.at;
        due.fn();
      }
      // A collection may have taken the clock past the end.
      now = Math.max(now, end);
    },
    /** Moves the clock on without running anything: time a collection
     *  takes. */
    pass(ms: number) {
      now += ms;
    },
  };
}

function tidied(more: Partial<TidyDeps> = {}) {
  const time = fakeClock();
  const state = { quiet: true, heap: 60 * MB, takes: 20, left: 40 * MB };
  const collected: number[] = [];
  const logged: string[] = [];
  let asked = 0;
  const tidy = new Tidy({
    clock: time.clock,
    heap: () => state.heap,
    collector: () => {
      asked += 1;
      return () => {
        collected.push(time.now);
        time.pass(state.takes);
        state.heap = state.left;
      };
    },
    quiet: () => state.quiet,
    log: (line) => void logged.push(line),
    ...more,
  });
  return {
    tidy,
    time,
    state,
    collected,
    logged,
    get asked() {
      return asked;
    },
  };
}

/** Runs the first clean-up, which comes on its own after the start. */
function afterFirst(t: ReturnType<typeof tidied>) {
  t.tidy.start();
  t.time.advance(TIDY_FIRST_MS);
  assert.equal(t.collected.length, 1);
}

describe('when the next clean-up may come', () => {
  test('a quiet minute, and at least ten minutes after the last', () => {
    assert.equal(tidyDelay(1_000, null), TIDY_QUIET_MS);
    assert.equal(tidyDelay(TIDY_EVERY_MS * 2, 0), TIDY_QUIET_MS);
    assert.equal(tidyDelay(60_000, 0), TIDY_EVERY_MS - 60_000);
  });

  test('only once the heap has grown by enough', () => {
    assert.equal(grownEnough(10 * MB, null), true);
    assert.equal(grownEnough(40 * MB + TIDY_GROWTH_BYTES, 40 * MB), true);
    assert.equal(grownEnough(40 * MB + TIDY_GROWTH_BYTES - 1, 40 * MB), false);
  });
});

describe('the core’s clean-ups', () => {
  test('the first comes a while after the start, and is logged', () => {
    const t = tidied();
    t.tidy.start();
    t.time.advance(TIDY_FIRST_MS - 1);
    assert.deepEqual(t.collected, []);
    t.time.advance(1);
    assert.deepEqual(t.collected, [TIDY_FIRST_MS]);
    assert.deepEqual(t.logged, [
      'Memory tidied in 20 ms: heap 60.0 MB, then 40.0 MB.',
    ]);
    // Nothing more comes on its own: no timer is left.
    assert.equal(t.time.pending, 0);
    t.time.advance(24 * 60 * 60_000);
    assert.equal(t.collected.length, 1);
  });

  test('the collection is asked for once', () => {
    const t = tidied();
    afterFirst(t);
    for (let n = 0; n < 3; n += 1) {
      t.state.heap = 60 * MB;
      t.tidy.hid();
      t.time.advance(TIDY_EVERY_MS);
    }
    assert.equal(t.collected.length, 4);
    assert.equal(t.asked, 1);
  });

  test('not quiet when the first is due: it waits for the next quiet spell', () => {
    const t = tidied();
    t.tidy.start();
    t.state.quiet = false;
    t.time.advance(TIDY_FIRST_MS);
    assert.deepEqual(t.collected, []);
    assert.equal(t.time.pending, 0);
    t.state.quiet = true;
    t.tidy.hid();
    t.time.advance(TIDY_QUIET_MS - 1);
    assert.deepEqual(t.collected, []);
    t.time.advance(1);
    assert.equal(t.collected.length, 1);
  });

  test('put off at the start, it still waits a quiet minute after each spell', () => {
    const t = tidied();
    t.tidy.start();
    t.state.quiet = false;
    t.time.advance(TIDY_FIRST_MS);
    t.state.quiet = true;
    t.tidy.hid();
    t.time.advance(30_000);
    t.tidy.jobs(1);
    t.time.advance(20_000);
    const ended = t.time.now;
    t.tidy.jobs(0);
    assert.equal(t.time.pending, 1);
    t.time.advance(TIDY_QUIET_MS - 1);
    assert.deepEqual(t.collected, []);
    t.time.advance(1);
    assert.deepEqual(t.collected, [ended + TIDY_QUIET_MS]);
  });

  test('a busy spell’s end before the first is due doesn’t bring it forward', () => {
    const t = tidied();
    t.tidy.start();
    t.tidy.jobs(1);
    t.time.advance(1_000);
    t.tidy.jobs(0);
    t.tidy.hid();
    t.time.advance(TIDY_FIRST_MS - 1_000 - 1);
    assert.deepEqual(t.collected, []);
    t.time.advance(1);
    assert.deepEqual(t.collected, [TIDY_FIRST_MS]);
  });

  test('nothing before the start, however busy', () => {
    const t = tidied();
    t.tidy.jobs(1);
    t.tidy.jobs(0);
    t.tidy.hid();
    assert.equal(t.time.pending, 0);
  });

  test('after the last job ends and a quiet minute, once ten minutes have passed', () => {
    const t = tidied();
    afterFirst(t);
    t.state.heap = 60 * MB;
    // Long after the last: a quiet minute is enough.
    t.time.advance(TIDY_EVERY_MS);
    t.tidy.jobs(2);
    t.tidy.jobs(1);
    assert.equal(t.time.pending, 0);
    const ended = t.time.now;
    t.tidy.jobs(0);
    t.time.advance(TIDY_QUIET_MS);
    assert.deepEqual(t.collected.slice(1), [ended + TIDY_QUIET_MS]);
  });

  test('a spell that ends soon after the last waits until ten minutes have passed', () => {
    const t = tidied();
    afterFirst(t);
    const last = t.time.now;
    t.state.heap = 60 * MB;
    t.time.advance(2 * 60_000);
    t.tidy.hid();
    t.time.advance(TIDY_EVERY_MS - 2 * 60_000 - 1);
    assert.equal(t.collected.length, 1);
    t.time.advance(1);
    assert.deepEqual(t.collected.slice(1), [last + TIDY_EVERY_MS]);
  });

  test('none while the heap hasn’t grown by enough since the last', () => {
    const t = tidied();
    afterFirst(t);
    t.state.heap = 40 * MB + TIDY_GROWTH_BYTES - 1;
    t.tidy.hid();
    t.time.advance(TIDY_EVERY_MS);
    assert.equal(t.collected.length, 1);
    t.state.heap = 40 * MB + TIDY_GROWTH_BYTES;
    t.tidy.hid();
    t.time.advance(TIDY_QUIET_MS);
    assert.equal(t.collected.length, 2);
  });

  test('a show that comes just as it is due puts it off to the next spell', () => {
    const t = tidied();
    afterFirst(t);
    t.state.heap = 60 * MB;
    t.time.advance(TIDY_EVERY_MS);
    t.tidy.hid();
    t.time.advance(TIDY_QUIET_MS - 1);
    // The panel shows in the last moment.
    t.state.quiet = false;
    t.time.advance(1);
    assert.equal(t.collected.length, 1);
    assert.equal(t.time.pending, 0);
    // It hides again: a quiet minute later.
    t.state.quiet = true;
    t.tidy.hid();
    t.time.advance(TIDY_QUIET_MS);
    assert.equal(t.collected.length, 2);
  });

  test('jobs that start and end quickly one after another set one timer', () => {
    const t = tidied();
    afterFirst(t);
    t.state.heap = 60 * MB;
    t.time.advance(TIDY_EVERY_MS);
    let last = 0;
    for (let n = 0; n < 50; n += 1) {
      t.tidy.jobs(1);
      t.time.advance(500);
      last = t.time.now;
      t.tidy.jobs(0);
      assert.equal(t.time.pending, 1);
      t.time.advance(500);
    }
    t.time.advance(TIDY_QUIET_MS);
    assert.deepEqual(t.collected.slice(1), [last + TIDY_QUIET_MS]);
  });

  test('saying the same count again isn’t a spell ending', () => {
    const t = tidied();
    afterFirst(t);
    t.tidy.jobs(0);
    t.tidy.jobs(0);
    assert.equal(t.time.pending, 0);
  });

  test('stopping clears the timer, and nothing comes after', () => {
    const t = tidied();
    t.tidy.start();
    assert.equal(t.time.pending, 1);
    t.tidy.stop();
    assert.equal(t.time.pending, 0);
    t.tidy.hid();
    t.tidy.jobs(1);
    t.tidy.jobs(0);
    t.tidy.start();
    assert.equal(t.time.pending, 0);
    t.time.advance(TIDY_EVERY_MS * 3);
    assert.deepEqual(t.collected, []);
  });

  test('only the first three are logged', () => {
    const t = tidied();
    afterFirst(t);
    for (let n = 0; n < 4; n += 1) {
      t.state.heap = 60 * MB;
      t.tidy.hid();
      t.time.advance(TIDY_EVERY_MS);
    }
    assert.equal(t.collected.length, 5);
    assert.equal(t.logged.length, 3);
  });

  test('one that took too long is said once, and is the last', () => {
    const t = tidied();
    t.state.takes = TIDY_LONGEST_MS + 1;
    afterFirst(t);
    assert.equal(t.logged.length, 2);
    assert.match(t.logged[1], /took 151 ms.*no more this run/);
    t.state.heap = 60 * MB;
    t.tidy.hid();
    assert.equal(t.time.pending, 0);
    t.time.advance(TIDY_EVERY_MS);
    assert.equal(t.collected.length, 1);
    assert.equal(t.logged.length, 2);
  });

  test('just under the limit carries on', () => {
    const t = tidied();
    t.state.takes = TIDY_LONGEST_MS;
    afterFirst(t);
    t.state.heap = 60 * MB;
    t.tidy.hid();
    t.time.advance(TIDY_EVERY_MS);
    assert.equal(t.collected.length, 2);
  });

  test('with no collection to be had, one line, and nothing more', () => {
    const t = tidied({ collector: () => null });
    t.tidy.start();
    t.time.advance(TIDY_FIRST_MS);
    assert.deepEqual(t.logged, [
      "Memory can't be tidied here: V8 gave no collection.",
    ]);
    t.tidy.hid();
    t.time.advance(TIDY_EVERY_MS);
    assert.equal(t.logged.length, 1);
    assert.equal(t.time.pending, 0);
  });

  test('a failure is logged without its stack, and is the last', () => {
    const t = tidied({
      quiet: () => {
        throw new Error('gone');
      },
    });
    t.tidy.start();
    t.time.advance(TIDY_FIRST_MS);
    assert.deepEqual(t.logged, [
      'Tidying memory failed; no more this run: Error: gone',
    ]);
    t.tidy.hid();
    assert.equal(t.time.pending, 0);
  });
});

describe('what counts as quiet for the core', () => {
  function core() {
    let hidden: (() => void) | null = null;
    const state = { visible: false, jobs: 0, live: false, stopping: false };
    const fake: TidiedCore = {
      launcher: {
        service: {
          visible: () => state.visible,
          onHidden: (listener) => void (hidden = listener),
        },
      },
      local: { tools: { underWay: () => Array.from({ length: state.jobs }) } },
      work: { live: () => state.live },
    };
    const time = fakeClock();
    const collected: number[] = [];
    const tidy = tidyCore(fake, {
      stopping: () => state.stopping,
      log: () => {},
      clock: time.clock,
      heap: () => 60 * MB,
      collector: () => () => void collected.push(time.now),
    });
    return { tidy, state, time, collected, hide: () => hidden?.() };
  }

  test('the first comes on its own, once quiet', () => {
    const c = core();
    c.time.advance(TIDY_FIRST_MS);
    assert.equal(c.collected.length, 1);
  });

  for (const [what, busy] of [
    ['the launcher shows', { visible: true }],
    ['a tool job is queued or running', { jobs: 1 }],
    ['Speak to Type, a recording or a meeting runs', { live: true }],
    ['the core is stopping', { stopping: true }],
  ] as const) {
    test(`never while ${what}`, () => {
      const c = core();
      Object.assign(c.state, busy);
      c.time.advance(TIDY_FIRST_MS);
      assert.deepEqual(c.collected, []);
    });
  }

  test('the launcher hiding is the end of a busy spell', () => {
    const c = core();
    c.state.visible = true;
    c.time.advance(TIDY_FIRST_MS);
    assert.deepEqual(c.collected, []);
    c.state.visible = false;
    c.hide();
    c.time.advance(TIDY_QUIET_MS);
    assert.equal(c.collected.length, 1);
  });

  test('a launcher that can’t be heard hiding doesn’t stop the start', () => {
    const time = fakeClock();
    const logged: string[] = [];
    const tidy = tidyCore(
      {
        launcher: {
          service: {
            visible: () => false,
            onHidden: () => {
              throw new Error('Not here.');
            },
          },
        },
        local: { tools: { underWay: () => [] } },
        work: { live: () => false },
      },
      {
        stopping: () => false,
        log: (line) => void logged.push(line),
        clock: time.clock,
        heap: () => 0,
        collector: () => () => {},
      },
    );
    assert.ok(tidy.waiting);
    assert.deepEqual(logged, [
      "The launcher hiding won't bring a memory clean-up: Error: Not here.",
    ]);
  });

  test('a core without the launcher is quiet when the rest is', () => {
    const time = fakeClock();
    const collected: number[] = [];
    tidyCore(
      {
        launcher: null,
        local: { tools: { underWay: () => [] } },
        work: { live: () => false },
      },
      {
        stopping: () => false,
        log: () => {},
        clock: time.clock,
        heap: () => 0,
        collector: () => () => void collected.push(time.now),
      },
    );
    time.advance(TIDY_FIRST_MS);
    assert.equal(collected.length, 1);
  });
});

test('V8’s collection can be had under Node, and runs', () => {
  const collect = takeCollector();
  assert.equal(typeof collect, 'function');
  collect!();
  // The collection isn't left where the core's own code could reach it.
  assert.equal((globalThis as { gc?: unknown }).gc, undefined);
});
