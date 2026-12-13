// SPDX-License-Identifier: GPL-3.0-or-later
// The core's Today on a fake helper, a fake Agenda and fake Work Sessions:
// the day as it is, either permission missing, only reminders listed are
// changed, and Focus on This starts a Work Session with a name and length.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import type { HelperReminder } from '../../../shared/agenda/today';
import type { AgendaAccess, AgendaEvent } from '../../../shared/agenda/types';
import type { AgendaWeek } from '../../../src/agenda/agenda';
import {
  Today,
  TODAY_WORDS,
  type TodayHelper,
  type TodaySessions,
} from '../../../src/agenda/today';
import { HelperError } from '../../../src/helper/run';

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const NOW = at('2026-12-14T09:00:00Z');

const standup: AgendaEvent = agendaEventOf({
  id: 'E1',
  calendar: 'C1',
  title: 'Standup',
  start: at('2026-12-14T09:20:00Z'),
  end: at('2026-12-14T09:40:00Z'),
  allDay: false,
  days: null,
  timeZone: null,
  location: '',
  url: '',
  links: [],
  declined: false,
});

const due: HelperReminder = {
  id: 'R1',
  list: 'L1',
  title: 'Send draft',
  due: { kind: 'day', day: '2026-12-14' },
  done: null,
};

function setUp(
  options: {
    calendar?: AgendaAccess;
    reminders?: 'allowed' | 'denied' | 'not-asked' | 'none';
    sessions?: boolean;
    now?: number;
  } = {},
) {
  const calls: unknown[][] = [];
  const begun: [string, number][] = [];
  const helper: TodayHelper = {
    access: async (ask) => {
      calls.push(['access', ask]);
      return options.reminders === 'not-asked' ? 'not-asked' : 'denied';
    },
    day: async (request) => {
      calls.push(['day', request]);
      if (options.reminders === 'denied' || options.reminders === 'not-asked') {
        throw new HelperError('not-enabled', 'no');
      }
      return {
        due: [due],
        done: [{ ...due, id: 'R0', title: 'Pay rent', done: NOW - MIN }],
        truncated: false,
      };
    },
    done: async (request) => {
      calls.push(['done', request]);
      return { changed: true };
    },
    move: async (request) => {
      calls.push(['move', request]);
      return { changed: true };
    },
  };
  const sessions: TodaySessions = {
    running: () => null,
    spentSince: () => [{ goal: 'Writing', worked: 40 * MIN }],
    begin: (goal, length) => {
      begun.push([goal, length]);
      return `Work session until later`;
    },
  };
  const calendar = options.calendar ?? 'allowed';
  const today = new Today({
    agenda: {
      week: async (): Promise<AgendaWeek> => ({
        access: calendar,
        from: 0,
        to: 0,
        events: calendar === 'allowed' ? [standup] : [],
        next: calendar === 'allowed' ? standup : null,
        truncated: false,
      }),
    },
    helper: () => (options.reminders === 'none' ? null : helper),
    sessions: () => (options.sessions === false ? null : sessions),
    now: () => options.now ?? NOW,
    timeZone: () => 'Europe/London',
  });
  return { today, calls, begun };
}

describe('the day', () => {
  test('events, reminders, free time and focus; nothing asked', async () => {
    const { today, calls } = setUp();
    const day = await today.day();
    assert.equal(day.day, '2026-12-14');
    assert.equal(day.calendar, 'allowed');
    assert.equal(day.reminders, 'allowed');
    assert.deepEqual(
      day.events.map(({ title }) => title),
      ['Standup'],
    );
    assert.deepEqual(
      day.due.map(({ title }) => title),
      ['Send draft'],
    );
    assert.equal(day.gaps.length, 1);
    assert.equal(day.evening, null);
    assert.ok(calls.every(([name, ask]) => name !== 'access' || ask === false));
  });

  test('in the evening, what got done', async () => {
    const { today } = setUp({ now: at('2026-12-14T18:00:00Z') });
    const day = await today.day();
    assert.deepEqual(day.evening, [
      'Ticked off 1 reminder: Pay rent',
      'Focused 40 min: Writing (40 min)',
      'Had 1 event',
    ]);
  });

  test('Calendar not allowed: no events or free time, reminders still', async () => {
    const { today } = setUp({ calendar: 'denied' });
    const day = await today.day();
    assert.equal(day.calendar, 'denied');
    assert.deepEqual(day.events, []);
    assert.equal(day.due.length, 1);
  });

  test('Reminders not allowed: none listed, with why, and never asked', async () => {
    for (const reminders of ['denied', 'not-asked'] as const) {
      const { today, calls } = setUp({ reminders });
      const day = await today.day();
      assert.equal(day.reminders, reminders);
      assert.deepEqual(day.due, []);
      assert.equal(day.events.length, 1);
      assert.deepEqual(calls.at(-1), ['access', false]);
    }
  });

  test('no helper: unavailable, and nothing can be changed', async () => {
    const { today } = setUp({ reminders: 'none' });
    const day = await today.day();
    assert.equal(day.reminders, 'unavailable');
    await assert.rejects(today.tick('R1', true), {
      message: TODAY_WORDS['not-listed'],
    });
  });

  test('asking for Reminders only when told to', async () => {
    const { today, calls } = setUp({ reminders: 'not-asked' });
    assert.equal(await today.allowReminders(), 'not-asked');
    assert.deepEqual(calls, [['access', true]]);
  });
});

describe('changing reminders', () => {
  test('only one Today listed is ticked off, and only one ticked off here back on', async () => {
    const { today, calls } = setUp();
    await assert.rejects(today.tick('R1', true), {
      message: TODAY_WORDS['not-listed'],
    });
    await today.day();
    await assert.rejects(today.tick('R1', false), {
      message: TODAY_WORDS['not-listed'],
    });
    await today.tick('R1', true);
    await today.tick('R1', false);
    await assert.rejects(today.tick('other', true));
    assert.deepEqual(
      calls.filter(([name]) => name === 'done'),
      [
        ['done', { id: 'R1', done: true }],
        ['done', { id: 'R1', done: false }],
      ],
    );
  });

  test('moved to tomorrow, by the day it was due', async () => {
    const { today, calls } = setUp();
    await today.day();
    await today.moveToTomorrow('R1');
    assert.deepEqual(calls.at(-1), [
      'move',
      { id: 'R1', due: { kind: 'day', day: '2026-12-15' } },
    ]);
    // Once moved, it isn't listed for another change.
    await assert.rejects(today.moveToTomorrow('R1'));
  });
});

describe('Focus on This', () => {
  test('a reminder: its name, until the next event', async () => {
    const { today, begun } = setUp();
    await today.day();
    assert.equal(today.focus({ reminder: 'R1' }), 'Work session until later');
    assert.deepEqual(begun, [['Send draft', 20 * MIN]]);
  });

  test('free time under way: until it ends', async () => {
    const { today, begun } = setUp({ now: at('2026-12-14T09:45:00Z') });
    const day = await today.day();
    assert.equal(day.gaps[0].start, at('2026-12-14T09:45:00Z'));
    today.focus({ gapStart: day.gaps[0].start });
    assert.deepEqual(begun, [['Focus Time', (10 * 60 + 15) * MIN]]);
  });

  test('refused for free time not under way, or without Work Sessions', async () => {
    const { today } = setUp({ now: at('2026-12-14T09:45:00Z') });
    await today.day();
    assert.throws(() => today.focus({ gapStart: at('2026-12-14T21:00:00Z') }), {
      message: TODAY_WORDS['no-gap'],
    });
    const none = setUp({ sessions: false });
    await none.today.day();
    assert.throws(() => none.today.focus({ reminder: 'R1' }), {
      message: TODAY_WORDS['no-sessions'],
    });
  });
});
