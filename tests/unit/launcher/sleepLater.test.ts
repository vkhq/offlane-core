// SPDX-License-Identifier: GPL-3.0-or-later
// Sleep Later: what each phrase asks for; the row, which sets nothing as
// the person types; set only by a press in the panel, asked twice, in
// place of one set before; listed and cancelled under Timers; done when it
// comes due on time, and skipped, with the person told, when it comes due
// long after. The Mac is never put to sleep or shut down: both are fakes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Confirm } from '../../../shared/launcher/confirm';
import {
  type PhraseMatch,
  phraseItemId,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import {
  LATER_GRACE_MS,
  laterOf,
  laterTitle,
} from '../../../shared/launcher/sleepLater';
import type { Job } from '../../../shared/launcher/timers';
import {
  LATER_BY_HAND,
  SleepLater,
} from '../../../src/launcher/features/sleepLater';
import { Timers } from '../../../src/launcher/features/timers';
import { Scheduler } from '../../../src/launcher/scheduler';
import { CARDS } from '../../../src/launcher/system/cards';
import { PhraseRows } from '../../../src/launcher/system/phrases';
import { sleepLaterFeature } from '../../../src/launcher/system/sleepLater';
import { Views } from '../../../src/launcher/views';

const MIN = 60_000;
/** Sunday 13 December 2026, 14:00 in London. */
const NOW = Date.UTC(2026, 11, 13, 14, 0);
const CLOCK = { now: NOW, timeZone: 'Europe/London', locale: 'en-GB' };

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

function setup() {
  let now = NOW;
  let jobs: Job[] = [];
  const scheduler = new Scheduler({
    load: () => jobs,
    save: (kept) => {
      jobs = kept;
    },
    run: () => {},
  });
  const done: string[] = [];
  const told: string[] = [];
  const later = new SleepLater({
    scheduler,
    sleepNow: async () => {
      done.push('sleep');
    },
    shutDownNow: () => done.push('shut-down'),
    tell: (title) => told.push(title),
    now: () => now,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
    confirm: new Confirm(() => now),
  });
  const timers = new Timers({
    scheduler,
    views: new Views(() => {}),
    hidePanel: async () => {},
    seen: () => false,
    tell: () => {},
    locale: () => 'en-GB',
    now: () => now,
  });
  return {
    later,
    timers,
    done,
    told,
    jobs: () => jobs,
    tick: (ms: number) => {
      now += ms;
    },
  };
}

describe('what a phrase asks for', () => {
  test('sleep or shut down, in a while or at a time', () => {
    const cases: [string, string, number][] = [
      ['sleep in 30 min', 'Sleep in 30 Minutes', NOW + 30 * MIN],
      ['sleep in 1h 15m', 'Sleep in 1 Hour 15 Minutes', NOW + 75 * MIN],
      ['go to sleep in 2 hours', 'Sleep in 2 Hours', NOW + 120 * MIN],
      ['sleep at 6pm', 'Sleep at 18:00', Date.UTC(2026, 11, 13, 18, 0)],
      ['shut down in 1 hour', 'Shut Down in 1 Hour', NOW + 60 * MIN],
      [
        'shutdown at 11:30',
        'Shut Down at Mon 11:30',
        Date.UTC(2026, 11, 14, 11, 30),
      ],
      ['turn off in 45 min', 'Shut Down in 45 Minutes', NOW + 45 * MIN],
    ];
    for (const [text, title, at] of cases) {
      const ask = laterOf(read(text), CLOCK);
      assert.ok(ask, text);
      assert.equal(laterTitle(ask, CLOCK), title, text);
      assert.equal(ask.at, at, text);
    }
  });

  test('only with a time it can be read as', () => {
    for (const text of [
      'sleep',
      'sleep in',
      'sleep in soon',
      'shut down',
      'sleep in 30 seconds',
    ]) {
      assert.notEqual(readPhrase(CARDS, text)?.card, 'sleep-later', text);
    }
  });
});

describe('setting it', () => {
  const press = (
    one: ReturnType<typeof setup>,
    text: string,
    from: 'panel' | 'link' | 'hotkey' | undefined,
  ) =>
    sleepLaterFeature(one.later).run(
      { action: 'run' } as never,
      read(text),
      {} as never,
      from,
    );

  test('its row sets nothing as the person types', () => {
    const one = setup();
    const [row] = sleepLaterFeature(one.later).rows(read('sleep in 30 min'));
    assert.equal(row.id, phraseItemId('sleep-later', 'set'));
    assert.equal(row.title, 'Sleep in 30 Minutes');
    assert.equal(row.subtitle, 'At 14:30. Cancel it in Timers.');
    assert.equal(row.command, 'pmset sleepnow');
    assert.deepEqual(row.actions, ['run']);
    const [off] = sleepLaterFeature(one.later).rows(read('shut down in 1h'));
    assert.equal(off.command, undefined);
    assert.deepEqual(one.jobs(), []);
  });

  test('only by a press in the panel, asked twice', async () => {
    const one = setup();
    for (const from of ['link', 'hotkey', undefined] as const) {
      for (let at = 0; at < 2; at += 1) {
        assert.deepEqual(await press(one, 'sleep in 30 min', from), {
          kind: 'done',
          hide: false,
          toast: LATER_BY_HAND,
        });
      }
    }
    assert.deepEqual(one.jobs(), []);
    const asked = await press(one, 'sleep in 30 min', 'panel');
    assert.deepEqual(asked, {
      kind: 'done',
      hide: false,
      confirm: true,
      toast: 'Press ↵ again to put the Mac to sleep at 14:30',
    });
    assert.deepEqual(one.jobs(), []);
    const set = await press(one, 'sleep in 30 min', 'panel');
    assert.ok(
      set.kind === 'done' &&
        set.toast?.startsWith('The Mac will sleep at 14:30'),
    );
    assert.deepEqual(
      one.jobs().map(({ kind, at }) => [kind, at]),
      [['sleep-later', NOW + 30 * MIN]],
    );
  });

  test('a second press for other words asks again', async () => {
    const one = setup();
    await press(one, 'sleep in 30 min', 'panel');
    const asked = await press(one, 'shut down in 30 min', 'panel');
    assert.ok(asked.kind === 'done' && asked.confirm);
    assert.deepEqual(one.jobs(), []);
  });

  test('a second takes the place of the first', async () => {
    const one = setup();
    await press(one, 'sleep in 30 min', 'panel');
    await press(one, 'sleep in 30 min', 'panel');
    const [row] = sleepLaterFeature(one.later).rows(read('shut down at 6pm'));
    assert.equal(row.subtitle, 'In place of the one set for 14:30');
    await press(one, 'shut down at 6pm', 'panel');
    await press(one, 'shut down at 6pm', 'panel');
    assert.deepEqual(
      one.jobs().map(({ kind }) => kind),
      ['shut-down-later'],
    );
  });

  test('it is listed and cancelled under Timers', async () => {
    const one = setup();
    await press(one, 'shut down in 1h', 'panel');
    await press(one, 'shut down in 1h', 'panel');
    const [listed] = one.timers.list();
    assert.equal(listed.name, 'Shut Down');
    assert.ok(one.timers.cancel(listed.id));
    assert.deepEqual(one.jobs(), []);
  });

  test('through the phrase’s rows, a press that doesn’t say where it came from sets nothing', async () => {
    const one = setup();
    const rows = new PhraseRows({
      cards: CARDS,
      features: { 'sleep-later': sleepLaterFeature(one.later) },
      locale: () => 'en-GB',
    });
    const section = rows.search('sleep in 30 min');
    assert.ok(section);
    const run = {
      kind: 'phrase' as const,
      itemId: section.items[0].id,
      card: 'sleep-later',
      row: 'set',
      action: 'run' as const,
      query: 'sleep in 30 min',
    };
    await rows.run(run);
    await rows.run(run);
    assert.deepEqual(one.jobs(), []);
    await rows.run(run, 'panel');
    await rows.run(run, 'panel');
    assert.equal(one.jobs().length, 1);
  });
});

describe('when it comes due', () => {
  const job = (kind: string, at: number): Job => ({
    id: 'x',
    at,
    kind,
    payload: {},
  });

  test('on time, it is done', () => {
    const one = setup();
    assert.ok(one.later.due(job('sleep-later', NOW)));
    one.tick(LATER_GRACE_MS);
    assert.ok(one.later.due(job('shut-down-later', NOW)));
    assert.deepEqual(one.done, ['sleep', 'shut-down']);
    assert.deepEqual(one.told, []);
  });

  test('long after, it is skipped, and the person told', () => {
    const one = setup();
    one.tick(LATER_GRACE_MS + 1);
    assert.ok(one.later.due(job('shut-down-later', NOW)));
    assert.ok(one.later.due(job('sleep-later', NOW)));
    assert.deepEqual(one.done, []);
    assert.deepEqual(one.told, [
      'Shut Down Later Skipped',
      'Sleep Later Skipped',
    ]);
  });

  test('anything else is left to others', () => {
    const one = setup();
    assert.equal(one.later.due(job('timer', NOW)), false);
    assert.deepEqual(one.done, []);
  });

  test('what acts on the Mac has no default', () => {
    // Never called: the type check is the test.
    const unmade = () =>
      // @ts-expect-error: sleeping and shutting down must be passed in.
      new SleepLater({
        scheduler: {
          schedule: () => job('', 0),
          cancel: () => false,
          list: () => [],
        },
        tell: () => {},
        now: () => NOW,
        timeZone: () => 'UTC',
        locale: () => 'en-GB',
      });
    assert.equal(typeof unmade, 'function');
  });
});
