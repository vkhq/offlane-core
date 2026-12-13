// SPDX-License-Identifier: GPL-3.0-or-later
// Today's rules: free time around events that overlap, a day with nothing,
// the reminders due or late, moving one to tomorrow, how long a focus
// lasts, the evening's lines, and the checks of what the helper is sent
// and answers for reminders.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import {
  checkReminderDayRequest,
  checkReminderDayResult,
  checkReminderDoneRequest,
  checkReminderMoveRequest,
  eveningLines,
  focusLength,
  freeGaps,
  gapUnderWay,
  type HelperReminder,
  isEvening,
  todayEvents,
  todayReminders,
  todayWindow,
  tomorrowDue,
} from '../../../shared/agenda/today';
import type { AgendaEvent, HelperEvent } from '../../../shared/agenda/types';

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const ZONE = 'Europe/London';
const NOW = at('2026-12-14T09:00:00Z');

function event(
  start: string,
  end: string,
  fields: Partial<HelperEvent> = {},
): AgendaEvent {
  return agendaEventOf({
    id: `E-${start}`,
    calendar: 'C1',
    title: 'Busy',
    start: at(`2026-12-14T${start}:00Z`),
    end: at(`2026-12-14T${end}:00Z`),
    allDay: false,
    days: null,
    timeZone: null,
    location: '',
    url: '',
    links: [],
    declined: false,
    ...fields,
  });
}

const spans = (gaps: { start: number; end: number }[]) =>
  gaps.map(
    ({ start, end }) =>
      `${new Date(start).toISOString().slice(11, 16)}–${new Date(end).toISOString().slice(11, 16)}`,
  );

describe('free time', () => {
  test('a day with nothing is free from now to the end of the day', () => {
    assert.deepEqual(spans(freeGaps([], NOW, ZONE)), ['09:00–20:00']);
    // Before the day's hours, from their start.
    assert.deepEqual(spans(freeGaps([], at('2026-12-14T06:00:00Z'), ZONE)), [
      '08:00–20:00',
    ]);
    // After them, none.
    assert.deepEqual(freeGaps([], at('2026-12-14T20:30:00Z'), ZONE), []);
  });

  test('events that overlap are taken together', () => {
    const events = [
      event('10:00', '11:00'),
      event('10:30', '12:00'),
      event('11:30', '11:45'),
      event('14:00', '14:20'),
      event('14:40', '15:30'),
    ];
    assert.deepEqual(spans(freeGaps(events, NOW, ZONE)), [
      '09:00–10:00',
      '12:00–14:00',
      '15:30–20:00',
    ]);
  });

  test('gaps under half an hour are left out', () => {
    const events = [event('09:20', '10:00'), event('10:25', '19:45')];
    assert.deepEqual(freeGaps(events, NOW, ZONE), []);
  });

  test('an event under way, all-day events and those declined', () => {
    const allDay = agendaEventOf({
      id: 'A',
      calendar: 'C1',
      title: 'Holiday',
      timeZone: null,
      start: at('2026-12-14T00:00:00Z'),
      end: at('2026-12-15T00:00:00Z'),
      allDay: true,
      days: { first: '2026-12-14', after: '2026-12-15' },
      location: '',
      url: '',
      links: [],
      declined: false,
    });
    const events = [
      event('08:30', '09:45'),
      event('12:00', '13:00', { declined: true }),
      allDay,
    ];
    assert.deepEqual(spans(freeGaps(events, NOW, ZONE)), ['09:45–20:00']);
  });

  test('focus can start only in free time under way', () => {
    const [gap] = freeGaps([event('10:00', '11:00')], NOW, ZONE);
    assert.equal(gapUnderWay(gap, NOW), true);
    assert.equal(gapUnderWay(gap, at('2026-12-14T09:58:00Z')), false);
  });

  test('today’s events: those on today where the Mac is', () => {
    const late = event('23:30', '23:59');
    const tomorrow = agendaEventOf({
      id: 'T',
      calendar: 'C1',
      title: 'Tomorrow',
      timeZone: null,
      start: at('2026-12-15T09:00:00Z'),
      end: at('2026-12-15T10:00:00Z'),
      allDay: false,
      days: null,
      location: '',
      url: '',
      links: [],
      declined: false,
    });
    assert.deepEqual(
      todayEvents([late, tomorrow], NOW, ZONE).map(({ title }) => title),
      ['Busy'],
    );
  });
});

describe('reminders due or late', () => {
  const reminder = (
    id: string,
    fields: Partial<HelperReminder>,
  ): HelperReminder => ({
    id,
    list: 'L1',
    title: id,
    due: null,
    done: null,
    ...fields,
  });

  test('the late first, then those due today; none undated, done or later', () => {
    const listed = todayReminders(
      [
        reminder('today', { due: { kind: 'day', day: '2026-12-14' } }),
        reminder('at four', {
          due: { kind: 'timed', at: at('2026-12-14T16:00:00Z') },
        }),
        reminder('this morning', {
          due: { kind: 'timed', at: at('2026-12-14T08:00:00Z') },
        }),
        reminder('last week', { due: { kind: 'day', day: '2026-12-07' } }),
        reminder('tomorrow', { due: { kind: 'day', day: '2026-12-15' } }),
        reminder('no date', {}),
        reminder('done', {
          due: { kind: 'day', day: '2026-12-14' },
          done: NOW,
        }),
      ],
      NOW,
      ZONE,
    );
    assert.deepEqual(
      listed.map(({ id, late }) => [id, late]),
      [
        ['last week', true],
        ['this morning', true],
        ['today', false],
        ['at four', false],
      ],
    );
  });

  test('a title from someone else is cleaned', () => {
    const [one] = todayReminders(
      [
        reminder('R', {
          title: 'Pay‮ now\n',
          due: { kind: 'day', day: '2026-12-14' },
        }),
      ],
      NOW,
      ZONE,
    );
    assert.equal(one.title, 'Pay now');
  });

  test('moved to tomorrow, at the same time of day', () => {
    assert.deepEqual(
      tomorrowDue({ kind: 'day', day: '2026-12-07' }, NOW, ZONE),
      {
        kind: 'day',
        day: '2026-12-15',
      },
    );
    assert.deepEqual(
      tomorrowDue({ kind: 'timed', at: at('2026-12-10T16:30:00Z') }, NOW, ZONE),
      { kind: 'timed', at: at('2026-12-15T16:30:00Z') },
    );
    // Across the clocks changing, by the wall: 16:30 stays 16:30.
    const march = at('2027-03-27T12:00:00Z');
    assert.deepEqual(
      tomorrowDue(
        { kind: 'timed', at: at('2027-03-27T16:30:00Z') },
        march,
        ZONE,
      ),
      { kind: 'timed', at: at('2027-03-28T15:30:00Z') },
    );
  });
});

describe('Focus on This', () => {
  test('half an hour, or until the next event, never under five minutes', () => {
    assert.equal(focusLength(30 * MIN, [], NOW), 30 * MIN);
    assert.equal(
      focusLength(30 * MIN, [event('09:20', '10:00')], NOW),
      20 * MIN,
    );
    assert.equal(
      focusLength(30 * MIN, [event('09:02', '10:00')], NOW),
      5 * MIN,
    );
    // An event under way doesn't cut it short.
    assert.equal(
      focusLength(30 * MIN, [event('08:30', '09:30')], NOW),
      30 * MIN,
    );
  });
});

describe('the evening', () => {
  test('from five o’clock where the Mac is', () => {
    assert.equal(isEvening(at('2026-12-14T16:59:00Z'), ZONE), false);
    assert.equal(isEvening(at('2026-12-14T17:00:00Z'), ZONE), true);
    assert.equal(
      isEvening(at('2026-12-14T17:30:00Z'), 'America/New_York'),
      false,
    );
  });

  test('a few lines on what got done', () => {
    const evening = at('2026-12-14T18:00:00Z');
    assert.deepEqual(
      eveningLines({
        done: [
          { title: 'Send draft' },
          { title: 'Call Priya' },
          { title: 'Pay rent' },
          { title: 'Book train' },
        ],
        focus: [
          { goal: 'Writing', worked: 70 * MIN },
          { goal: 'Review', worked: 25 * MIN },
        ],
        events: [
          event('10:00', '11:00'),
          event('19:00', '20:00'),
          event('12:00', '13:00', { declined: true }),
        ],
        now: evening,
      }),
      [
        'Ticked off 4 reminders: Send draft, Call Priya, Pay rent and 1 more',
        'Focused 1 h 35 min: Writing (1 h 10 min), Review (25 min)',
        'Had 1 event',
      ],
    );
  });

  test('a day with nothing done says so', () => {
    assert.deepEqual(
      eveningLines({ done: [], focus: [], events: [], now: NOW }),
      ['Nothing ticked off or focused on yet'],
    );
  });
});

describe('what the helper is sent and answers', () => {
  const window = todayWindow(NOW, ZONE);

  test('requests of the right shape only', () => {
    const good = { before: window.to, doneFrom: window.from, doneTo: NOW };
    assert.deepEqual(checkReminderDayRequest(good), good);
    for (const bad of [
      { ...good, extra: 1 },
      { ...good, doneTo: window.from },
      { ...good, doneFrom: 0 },
      { before: 'soon', doneFrom: window.from, doneTo: NOW },
    ]) {
      assert.equal(checkReminderDayRequest(bad), null, JSON.stringify(bad));
    }
    assert.deepEqual(checkReminderDoneRequest({ id: 'R', done: false }), {
      id: 'R',
      done: false,
    });
    assert.equal(checkReminderDoneRequest({ id: 'R' }), null);
    assert.equal(checkReminderDoneRequest({ id: 'R\u0000', done: true }), null);
    assert.equal(
      checkReminderMoveRequest({
        id: 'R',
        due: { kind: 'day', day: '2026-02-30' },
      }),
      null,
    );
  });

  test('answers that don’t fit are refused whole', () => {
    const one = { id: 'R', list: 'L', title: 'T', due: null, done: null };
    assert.deepEqual(
      checkReminderDayResult({ due: [one], done: [], truncated: false }),
      {
        due: [one],
        done: [],
        truncated: false,
      },
    );
    for (const bad of [
      { due: [{ ...one, notes: 'x' }], done: [], truncated: false },
      { due: [{ ...one, title: 'x'.repeat(601) }], done: [], truncated: false },
      {
        due: [{ ...one, due: { kind: 'day', day: 'today' } }],
        done: [],
        truncated: false,
      },
      {
        due: Array.from({ length: 501 }, () => one),
        done: [],
        truncated: false,
      },
      { due: [], done: [] },
    ]) {
      assert.equal(checkReminderDayResult(bad), null);
    }
  });
});
