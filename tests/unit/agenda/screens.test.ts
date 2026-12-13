// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda on screen: the countdown's words, the menu bar line, the rows
// by day, the Next Event row in main search, and when the one notification
// before an event is due, off until turned on and once for each event.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import {
  ALERT_DEFAULTS,
  type AlertSettings,
  agendaSections,
  alertButtons,
  alertsDue,
  alertWords,
  checkAlertChange,
  countdownWords,
  eventActions,
  isAgendaId,
  keptSent,
  menuBarLine,
  nextEventRow,
  readAlertSettings,
  readSent,
  SENT_KEPT_MS,
} from '../../../shared/agenda/screens';
import type { AgendaEvent, HelperEvent } from '../../../shared/agenda/types';

const at = (iso: string) => Date.parse(iso);
const MIN = 60_000;
const NOW = at('2026-12-14T09:00:00Z');
const ctx = { now: NOW, timeZone: 'Europe/London', locale: 'en-GB' };

function event(fields: Partial<HelperEvent> = {}): AgendaEvent {
  return agendaEventOf({
    id: 'E1',
    calendar: 'C1',
    title: 'Standup',
    start: at('2026-12-14T09:30:00Z'),
    end: at('2026-12-14T10:00:00Z'),
    allDay: false,
    days: null,
    timeZone: 'Europe/London',
    location: '',
    url: 'https://meet.google.com/abc-defg-hij',
    links: [],
    declined: false,
    ...fields,
  });
}

describe('the countdown', () => {
  const span = (startMin: number, endMin = startMin + 30) => ({
    start: NOW + startMin * MIN,
    end: NOW + endMin * MIN,
  });

  test('in minutes, hours and days ahead', () => {
    assert.equal(countdownWords(span(5), NOW), 'in 5 min');
    // A few seconds away is a minute away, never none.
    assert.equal(
      countdownWords({ start: NOW + 1000, end: NOW + MIN }, NOW),
      'in 1 min',
    );
    assert.equal(countdownWords(span(60), NOW), 'in 1 h');
    assert.equal(countdownWords(span(80), NOW), 'in 1 h 20 min');
    assert.equal(countdownWords(span(24 * 60), NOW), 'in 1 day');
    assert.equal(countdownWords(span(3 * 24 * 60 + 5), NOW), 'in 3 days');
  });

  test('under way and over', () => {
    assert.equal(countdownWords(span(0), NOW + 20_000), 'now');
    assert.equal(countdownWords(span(-4), NOW), 'started 4 min ago');
    assert.equal(countdownWords(span(-90, 30), NOW), 'started 1 h 30 min ago');
    assert.equal(countdownWords(span(-60, -30), NOW), 'ended');
  });
});

describe('the menu bar line', () => {
  test('the next event and its countdown, its title cut short', () => {
    assert.equal(menuBarLine(event(), NOW), 'Standup · in 30 min');
    const long = event({
      title: 'A very long title for a weekly planning call',
    });
    const line = menuBarLine(long, NOW) ?? '';
    assert.ok(line.startsWith('A very long title for a…'), line);
  });

  test('nothing when there is no event, or none for hours', () => {
    assert.equal(menuBarLine(null, NOW), null);
    const later = event({
      start: NOW + 7 * 60 * MIN,
      end: NOW + 8 * 60 * MIN,
    });
    assert.equal(menuBarLine(later, NOW), null);
  });
});

describe('the notification before an event', () => {
  const on: AlertSettings = { ...ALERT_DEFAULTS, on: true, minutes: 5 };
  const never = () => false;

  test('off until turned on', () => {
    assert.equal(ALERT_DEFAULTS.on, false);
    assert.equal(ALERT_DEFAULTS.menuBar, false);
    const soon = event({ start: NOW + MIN, end: NOW + 30 * MIN });
    assert.deepEqual(alertsDue([soon], NOW, ALERT_DEFAULTS, never), []);
    assert.deepEqual(
      readAlertSettings({ on: 'yes', minutes: 7 }),
      ALERT_DEFAULTS,
    );
    assert.deepEqual(readAlertSettings(null), ALERT_DEFAULTS);
  });

  test('due only within the minutes chosen, and up to a minute late', () => {
    const due = (startMin: number) =>
      alertsDue(
        [
          event({
            start: NOW + startMin * MIN,
            end: NOW + (startMin + 30) * MIN,
          }),
        ],
        NOW,
        on,
        never,
      ).length;
    assert.equal(due(6), 0);
    assert.equal(due(5), 1);
    assert.equal(due(1), 1);
    assert.equal(due(0), 1);
    assert.equal(due(-0.5), 1);
    assert.equal(due(-1), 0);
  });

  test('once: an event told of is never due again', () => {
    const soon = event({ start: NOW + 2 * MIN, end: NOW + 30 * MIN });
    const told = new Set<string>();
    const first = alertsDue([soon], NOW, on, (one) => told.has(one.id));
    assert.equal(first.length, 1);
    told.add(soon.id);
    assert.deepEqual(
      alertsDue([soon], NOW + MIN, on, (one) => told.has(one.id)),
      [],
    );
  });

  test('never for an all-day event, or one declined', () => {
    const allDay = event({
      allDay: true,
      start: NOW + MIN,
      days: { first: '2026-12-14', after: '2026-12-15' },
    });
    const declined = event({ start: NOW + MIN, declined: true });
    assert.deepEqual(alertsDue([allDay, declined], NOW, on, never), []);
  });

  test('says when, and where: Join only where there is a call', () => {
    const call = event({ start: NOW + 2 * MIN });
    assert.deepEqual(alertWords(call, NOW), {
      title: 'Standup',
      body: 'Starts in 2 min · Google Meet',
    });
    assert.deepEqual(alertButtons(call), ['Join', 'Record This Meeting']);
    const room = event({ url: '', location: 'Room 4' });
    assert.equal(alertWords(room, NOW).body, 'Starts in 30 min · Room 4');
    assert.deepEqual(alertButtons(room), ['Record This Meeting']);
    assert.equal(
      alertWords(call, call.start).body,
      'Starting now · Google Meet',
    );
  });

  test('a change is checked strictly', () => {
    assert.deepEqual(checkAlertChange({ on: true }), { on: true });
    assert.deepEqual(checkAlertChange({ minutes: 10, menuBar: false }), {
      minutes: 10,
      menuBar: false,
    });
    for (const bad of [
      {},
      null,
      [],
      { on: 'true' },
      { minutes: 3 },
      { minutes: '5' },
      { on: true, extra: 1 },
    ]) {
      assert.equal(checkAlertChange(bad), null, JSON.stringify(bad));
    }
  });

  test('what was told is kept two days, and only keys of its shape', () => {
    const key = 'a'.repeat(64);
    const sent = [
      { key, start: NOW - SENT_KEPT_MS - 1 },
      { key: 'b'.repeat(64), start: NOW },
    ];
    assert.deepEqual(keptSent(sent, NOW), [sent[1]]);
    assert.deepEqual(
      readSent([
        { key, start: NOW },
        { key: 'E1@1', start: NOW },
        { key },
        'x',
      ]),
      [{ key, start: NOW }],
    );
    assert.deepEqual(readSent('nothing'), []);
  });
});

describe('rows', () => {
  test('an event with a call joins on ↵, and can be recorded', () => {
    const call = event();
    assert.deepEqual(eventActions(call, NOW), ['join-call', 'record-meeting']);
    assert.deepEqual(eventActions(event({ url: '' }), NOW), ['record-meeting']);
  });

  test('an event over, declined or all day offers nothing', () => {
    assert.deepEqual(eventActions(event(), at('2026-12-14T10:00:00Z')), []);
    assert.deepEqual(eventActions(event({ declined: true }), NOW), []);
    const allDay = event({
      allDay: true,
      days: { first: '2026-12-14', after: '2026-12-15' },
    });
    assert.deepEqual(eventActions(allDay, NOW), []);
  });

  test('a link not on the known list is never a call to join', () => {
    const lookalike = event({
      url: 'https://meet.google.com.example.net/abc-defg-hij',
    });
    assert.equal(lookalike.call, null);
    assert.deepEqual(eventActions(lookalike, NOW), ['record-meeting']);
    const plain = event({ url: 'http://meet.google.com/abc-defg-hij' });
    assert.equal(plain.call, null);
  });

  test('the week by day, the next event first', () => {
    const standup = event();
    const tomorrow = event({
      id: 'E2',
      title: 'Review',
      url: '',
      start: at('2026-12-15T14:00:00Z'),
      end: at('2026-12-15T15:00:00Z'),
    });
    const trip = event({
      id: 'E3',
      title: 'Trip',
      url: '',
      allDay: true,
      start: at('2026-12-14T00:00:00Z'),
      end: at('2026-12-16T00:00:00Z'),
      days: { first: '2026-12-14', after: '2026-12-16' },
    });
    let n = 0;
    const ids = new Map<AgendaEvent, string>();
    const sections = agendaSections({
      access: 'allowed',
      events: [trip, standup, tomorrow],
      next: standup,
      idOf: (one) => {
        if (!ids.has(one)) ids.set(one, `agenda:e${String((n += 1))}`);
        return ids.get(one)!;
      },
      ctx,
    });
    assert.deepEqual(
      sections.map(({ title, items }) => [
        title,
        items.map((item) => item.title),
      ]),
      [
        ['Next', ['Standup']],
        ['Today', ['Trip', 'Standup']],
        ['Tomorrow', ['Trip', 'Review']],
      ],
    );
    const next = sections[0].items[0];
    assert.equal(next.id, 'agenda:next');
    assert.equal(next.subtitle, 'Next Event · 9:30–10:00 · Google Meet');
    assert.equal(next.label, 'in 30 min');
    assert.equal(sections[1].items[0].subtitle, 'All Day');
    // The same event keeps one id on each day it is on.
    assert.equal(sections[1].items[0].id, sections[2].items[0].id);
    for (const section of sections) {
      for (const item of section.items) assert.ok(isAgendaId(item.id), item.id);
    }
  });

  test('a week with nothing says so', () => {
    const sections = agendaSections({
      access: 'allowed',
      events: [],
      next: null,
      idOf: () => 'agenda:e1',
      ctx,
    });
    assert.equal(sections[0].items[0].title, 'Nothing This Week');
    assert.deepEqual(sections[0].items[0].actions, []);
  });

  test('Calendar not allowed: one row, which asks only where it can', () => {
    const row = (access: Parameters<typeof agendaSections>[0]['access']) =>
      agendaSections({
        access,
        events: [event()],
        next: event(),
        idOf: () => '',
        ctx,
      })[0].items;
    assert.deepEqual(
      row('not-asked').map((item) => [item.title, item.actions]),
      [['Allow Calendar', ['allow-calendar']]],
    );
    assert.deepEqual(row('denied')[0].actions, ['allow-calendar']);
    assert.match(
      row('denied')[0].subtitle ?? '',
      /Privacy & Security › Calendars/,
    );
    assert.deepEqual(row('restricted')[0].actions, []);
    assert.deepEqual(row('unavailable')[0].actions, []);
  });

  test('ids of the right shape only', () => {
    for (const id of ['agenda:next', 'agenda:allow', 'agenda:e12']) {
      assert.ok(isAgendaId(id), id);
    }
    for (const id of ['agenda:', 'agenda:E1@5', 'agenda:e1x', 'tool:agenda']) {
      assert.equal(isAgendaId(id), false, id);
    }
  });
});

describe('the Next Event row in main search', () => {
  test('with nothing typed, only when it is about to start', () => {
    const close = event({ start: NOW + 10 * MIN, end: NOW + 40 * MIN });
    assert.equal(nextEventRow(close, '', ctx).length, 1);
    assert.equal(nextEventRow(event(), '', ctx).length, 0);
    assert.equal(nextEventRow(null, '', ctx).length, 0);
  });

  test('typed, when the words ask for it or start its title', () => {
    for (const text of ['next', 'join', 'next meeting', 'agen', 'stand']) {
      assert.equal(nextEventRow(event(), text, ctx).length, 1, text);
    }
    for (const text of ['n', 'safari', 'next safari']) {
      assert.equal(nextEventRow(event(), text, ctx).length, 0, text);
    }
  });
});
