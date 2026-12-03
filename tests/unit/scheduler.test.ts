import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_TIMERS,
  Timers,
} from '../../main/launcher/service/features/timers';
import { type Clock, Scheduler } from '../../main/launcher/service/scheduler';
import { Views } from '../../main/launcher/service/views';
import { durationOf } from '../../shared/launcher/calc/time';
import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  type Job,
  MINUTE,
  NEW_TIMER_ID,
  readJobs,
  readTimer,
  timerItemId,
  writeLeft,
  writeLength,
} from '../../shared/launcher/timers';
import type { RunResult } from '../../shared/launcher/types';
import type { ViewPatch } from '../../shared/launcher/views';

const t0 = Date.UTC(2026, 10, 30, 12);

/** A clock that only moves when told to. Asleep, time passes but waits stand
 *  still. */
class FakeClock implements Clock {
  time = t0;
  private waits: { left: number; done: () => void }[] = [];

  now = () => this.time;
  wait = (ms: number, done: () => void) => {
    const entry = { left: ms, done };
    this.waits.push(entry);
    return () => {
      this.waits = this.waits.filter((one) => one !== entry);
    };
  };
  pending = () => this.waits.length;
  sleep(ms: number) {
    this.time += ms;
  }
  pass(ms: number) {
    let left = ms;
    for (;;) {
      const next = [...this.waits].sort((a, b) => a.left - b.left)[0];
      const step = next ? Math.min(next.left, left) : left;
      this.time += step;
      left -= step;
      for (const one of this.waits) one.left -= step;
      if (!next || next.left > 0) return;
      this.waits = this.waits.filter((one) => one !== next);
      next.done();
    }
  }
}

function make(kept: Job[] = []) {
  const clock = new FakeClock();
  const ran: string[] = [];
  const state = { jobs: kept, saves: 0 };
  const scheduler = new Scheduler({
    load: () => state.jobs,
    save: (jobs) => {
      state.jobs = jobs;
      state.saves += 1;
    },
    run: (job) => {
      ran.push(`${job.kind}@${clock.now() - t0}`);
      if (job.kind === 'fails') throw new Error('no');
    },
    clock,
  });
  return { clock, ran, scheduler, state };
}

describe('Scheduler', () => {
  test('does each at its time, waiting for only the next', () => {
    const { clock, ran, scheduler, state } = make();
    scheduler.arm();
    scheduler.schedule('b', t0 + 2000);
    scheduler.schedule('a', t0 + 1000);
    assert.equal(clock.pending(), 1);
    assert.deepEqual(
      scheduler.list().map(({ kind }) => kind),
      ['a', 'b'],
    );
    clock.pass(999);
    assert.deepEqual(ran, []);
    clock.pass(1);
    assert.deepEqual(ran, ['a@1000']);
    clock.pass(5000);
    assert.deepEqual(ran, ['a@1000', 'b@2000']);
    assert.deepEqual(state.jobs, []);
    assert.equal(clock.pending(), 0);
  });

  test('one cancelled isn’t done', () => {
    const { clock, ran, scheduler } = make();
    scheduler.arm();
    const { id } = scheduler.schedule('a', t0 + 1000);
    assert.equal(scheduler.cancel(id), true);
    assert.equal(scheduler.cancel(id), false);
    clock.pass(5000);
    assert.deepEqual(ran, []);
  });

  test('what came due while it wasn’t running is done as it starts', () => {
    const job = { id: 'x', at: t0 - 5000, kind: 'old', payload: {} };
    const later = { id: 'y', at: t0 + 100, kind: 'later', payload: {} };
    const { clock, ran, scheduler } = make([later, job]);
    assert.deepEqual(ran, []);
    scheduler.arm();
    assert.deepEqual(ran, ['old@0']);
    clock.pass(100);
    assert.deepEqual(ran, ['old@0', 'later@100']);
  });

  test('what came due in sleep is done on waking, once', () => {
    const { clock, ran, scheduler } = make();
    scheduler.arm();
    scheduler.schedule('a', t0 + 1000);
    clock.sleep(60_000);
    assert.deepEqual(ran, []);
    scheduler.arm();
    assert.deepEqual(ran, ['a@60000']);
    clock.pass(60_000);
    assert.equal(ran.length, 1);
  });

  test('a far one is waited for in parts', () => {
    const { clock, ran, scheduler } = make();
    scheduler.arm();
    const days = 40 * 24 * 60 * MINUTE;
    scheduler.schedule('a', t0 + days);
    clock.pass(days - 1);
    assert.deepEqual(ran, []);
    clock.pass(1);
    assert.equal(ran.length, 1);
  });

  test('one that fails doesn’t stop the rest, nor is done again', () => {
    const { clock, ran, scheduler, state } = make();
    scheduler.arm();
    const error = console.error;
    console.error = () => {};
    try {
      scheduler.schedule('fails', t0 + 10);
      scheduler.schedule('a', t0 + 10);
      clock.pass(1000);
    } finally {
      console.error = error;
    }
    assert.deepEqual(ran, ['fails@10', 'a@10']);
    assert.deepEqual(state.jobs, []);
  });

  test('nothing runs before it starts, nor after it stops', () => {
    const { clock, ran, scheduler } = make();
    scheduler.schedule('a', t0 + 10);
    clock.pass(100);
    assert.deepEqual(ran, []);
    scheduler.arm();
    assert.equal(ran.length, 1);
    scheduler.schedule('b', t0 + 200);
    scheduler.stop();
    clock.pass(1000);
    assert.equal(ran.length, 1);
  });
});

describe('readJobs', () => {
  test('keeps what is sound, and drops the rest', () => {
    const good = { id: 'a', at: t0, kind: 'timer', payload: { name: 'Tea' } };
    const read = readJobs([
      good,
      { ...good },
      { ...good, id: 'b', at: 'soon' },
      { ...good, id: 'c', kind: 'No Such' },
      { ...good, id: '../x' },
      { ...good, id: 'd', payload: { name: {}, n: 1 } },
      null,
    ]);
    assert.deepEqual(read, [good, { ...good, id: 'd', payload: { n: 1 } }]);
    assert.deepEqual(readJobs({}), []);
  });
});

describe('durationOf', () => {
  for (const [text, minutes] of [
    ['25m', 25],
    ['25', 25],
    ['25 minutes', 25],
    ['90s', 1.5],
    ['1h 30m', 90],
    ['1h30', 90],
    ['1 hour and 5 min', 65],
    ['1.5h', 90],
    ['an hour', 60],
    ['half an hour', 30],
    ['1:30', 1.5],
    ['1:30:00', 90],
  ] as const) {
    test(text, () => assert.equal(durationOf(text), minutes * MINUTE));
  }
  test('a comma, where that is how it is written', () =>
    assert.equal(durationOf('1,5h', 'de-DE'), 90 * MINUTE));
  for (const text of ['', 'tea', '2 days', '1 month', '5 kg', '1:75', 'm']) {
    test(`not “${text}”`, () => assert.equal(durationOf(text), null));
  }
});

describe('readTimer', () => {
  for (const [text, minutes, name] of [
    ['timer 25m', 25, ''],
    ['Timer 25', 25, ''],
    ['timer 5 min', 5, ''],
    ['timer 10 green tea', 10, 'green tea'],
    ['timer 4 min for tea', 4, 'tea'],
    ['timer for 1h 30m', 90, ''],
    ['set a timer for 10 minutes', 10, ''],
    ['set a 10 minute timer', 10, ''],
    ['10 min timer', 10, ''],
    ['10-min timer for eggs', 10, 'eggs'],
    ['start timer 1:30', 1.5, ''],
  ] as const) {
    test(text, () =>
      assert.deepEqual(readTimer(text), { duration: minutes * MINUTE, name }),
    );
  }
  for (const text of [
    'timer',
    'timers',
    'timer tea',
    'timer 0',
    'timer 25h',
    'timer 2 days',
    'egg timer',
    '25m',
    'video timer 5',
  ]) {
    test(`not “${text}”`, () => assert.equal(readTimer(text), null));
  }
});

test('how long, and what is left', () => {
  assert.equal(writeLength(25 * MINUTE), '25 min');
  assert.equal(writeLength(90_000), '1 min 30 s');
  assert.equal(writeLength(90 * MINUTE), '1 h 30 min');
  assert.equal(writeLeft(25 * MINUTE), '25:00');
  assert.equal(writeLeft(59_001), '1:00');
  assert.equal(writeLeft(999), '0:01');
  assert.equal(writeLeft(0), '0:00');
  assert.equal(writeLeft(-5), '0:00');
  assert.equal(writeLeft(65 * MINUTE), '1:05:00');
});

function makeTimers() {
  const clock = new FakeClock();
  const state = { jobs: [] as Job[], seen: true, hidden: 0 };
  const told: string[] = [];
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => void patches.push(patch));
  const scheduler: Scheduler = new Scheduler({
    load: () => state.jobs,
    save: (jobs) => {
      state.jobs = jobs;
    },
    run: (job) => timers.ended(job),
    clock,
  });
  const timers: Timers = new Timers({
    scheduler,
    views,
    hidePanel: async () => {
      state.hidden += 1;
    },
    seen: () => state.seen,
    tell: (title, body) => void told.push(`${title}: ${body}`),
    locale: () => 'en-GB',
    now: clock.now,
  });
  scheduler.arm();
  return { clock, state, told, patches, views, scheduler, timers };
}

const toast = (result: RunResult) =>
  result.kind === 'done' ? result.toast : undefined;

describe('Timers', () => {
  test('one typed runs, and tells when it ends', async () => {
    const { clock, state, told, timers } = makeTimers();
    const result = await timers.startTyped('timer 1m tea');
    assert.deepEqual(result, { kind: 'done', hide: true });
    assert.equal(state.hidden, 1);
    assert.equal(timers.list()[0].name, 'tea');
    clock.pass(MINUTE - 1);
    assert.deepEqual(told, []);
    clock.pass(1);
    assert.deepEqual(told, ['tea: 1 min is up.']);
    assert.deepEqual(timers.list(), []);
  });

  test('with no menu bar icon, the panel stays to say so', async () => {
    const { state, timers } = makeTimers();
    state.seen = false;
    assert.equal(
      toast(await timers.startTyped('timer 5m')),
      'Timer set for 5 min',
    );
    assert.equal(state.hidden, 0);
  });

  test('what isn’t a timer isn’t started', async () => {
    const { state, timers } = makeTimers();
    await assert.rejects(timers.startTyped('rm -rf'), /Say how long/);
    assert.deepEqual(state.jobs, []);
  });

  test('a late one says when it ended', async () => {
    const { clock, told, scheduler, timers } = makeTimers();
    await timers.startTyped('timer 10m');
    const ends = timers.endsAt(timers.list()[0]);
    clock.sleep(60 * MINUTE);
    scheduler.arm();
    assert.deepEqual(told, [`Timer: It ended at ${ends}.`]);
  });

  test('a Pomodoro is 25 minutes, then a 5 minute break', async () => {
    const { clock, told, timers } = makeTimers();
    await timers.pomodoro();
    assert.equal(toast(await timers.pomodoro()), 'A Pomodoro is running');
    clock.pass(25 * MINUTE);
    assert.deepEqual(told, ['Pomodoro: 25 min is up. Take a 5 min break.']);
    assert.equal(timers.list()[0].name, 'Pomodoro Break');
    clock.pass(5 * MINUTE);
    assert.equal(told[1], 'Pomodoro: The break is over.');
    assert.deepEqual(timers.list(), []);
  });

  test('its break isn’t started if that was slept through too', async () => {
    const { clock, told, scheduler, timers } = makeTimers();
    await timers.pomodoro();
    clock.sleep(60 * MINUTE);
    scheduler.arm();
    assert.equal(told.length, 1);
    assert.deepEqual(timers.list(), []);
  });

  test('cancelled from its row, which goes from the list', async () => {
    const { clock, told, patches, timers } = makeTimers();
    await timers.startTyped('timer 10m tea');
    await timers.startTyped('timer 5m');
    timers.view();
    const [, tea] = timers.list();
    assert.equal(timers.has(timerItemId(tea.id)), true);
    assert.equal(
      toast(timers.cancelItem(timerItemId(tea.id))),
      'tea cancelled',
    );
    const patch = patches.at(-1);
    assert.ok(patch?.op === 'set-items');
    assert.deepEqual(
      patch.payload[0].items.map(({ title }) => title),
      ['Timer'],
    );
    assert.throws(() => timers.cancelItem(timerItemId(tea.id)), /has ended/);
    clock.pass(20 * MINUTE);
    assert.deepEqual(told, ['Timer: 5 min is up.']);
  });

  test('other things scheduled aren’t timers', () => {
    const { scheduler, timers, told, clock } = makeTimers();
    const job = scheduler.schedule('sweep', t0 + 10);
    assert.deepEqual(timers.list(), []);
    assert.equal(timers.cancel(job.id), false);
    clock.pass(100);
    assert.deepEqual(told, []);
  });

  test('not more than there is room for', async () => {
    const { timers } = makeTimers();
    for (let i = 0; i < MAX_TIMERS; i += 1) await timers.startTyped('timer 5m');
    await assert.rejects(timers.startTyped('timer 5m'), /at most/);
    await assert.rejects(timers.pomodoro(), /at most/);
  });

  test('from the form, once it makes sense', async () => {
    const { timers, views } = makeTimers();
    const pushed = timers.form();
    assert.ok(pushed.kind === 'push');
    const wrong = await views.submit(pushed.viewId, {
      duration: 'soon',
      name: '',
    });
    assert.ok(wrong.kind === 'errors' && wrong.errors.duration);
    await views.submit(pushed.viewId, { duration: '1h 30m', name: 'Bread' });
    const [timer] = timers.list();
    assert.equal(timer.name, 'Bread');
    assert.equal(timer.at, t0 + 90 * MINUTE);
  });
});

test('the page can only name a timer main has', () => {
  const known = { has: (id: string) => id === 'timer:a' };
  const check = (itemId: string, action: string) =>
    checkRunRequest({ itemId, action, query: 'timer 5m' }, new Set(), known);
  assert.equal(check(NEW_TIMER_ID, 'start-timer')?.kind, 'new-timer');
  assert.equal(check('timer:a', 'cancel-timer')?.kind, 'timer');
  assert.equal(check('timer:b', 'cancel-timer'), null);
  assert.equal(check('timer:a', 'start-timer'), null);
  assert.equal(check(NEW_TIMER_ID, 'cancel-timer'), null);
  assert.deepEqual(
    describeActions({ kind: 'timer', itemId: 'timer:a' }).map((a) => a.title),
    ['Cancel Timer'],
  );
});
