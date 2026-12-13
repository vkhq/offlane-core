// SPDX-License-Identifier: GPL-3.0-or-later
// What goes to the Mac helper for the Agenda and what it may answer: only
// the shapes the protocol names, of sizes it allows.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkHelperRequest,
  checkHelperResult,
  parseHelperLine,
} from '../../../shared/helper/checks';
import { helperTimeoutMs } from '../../../shared/helper/protocol';

const DAY = 86_400_000;

const goodEvent = {
  id: 'E1',
  calendar: 'C1',
  title: 'Planning',
  start: 1_800_000_000_000,
  end: 1_800_003_600_000,
  allDay: false,
  days: null,
  timeZone: 'America/New_York',
  location: 'Room 4',
  url: '',
  links: ['https://zoom.us/j/123456789'],
  declined: false,
};

const eventsRequest = { from: 0, to: DAY, calendars: null };

describe('requests', () => {
  test('good ones pass as they are', () => {
    const good: [string, unknown][] = [
      ['calendar-access', { ask: true }],
      ['calendar-list', {}],
      ['calendar-events', { from: 0, to: 7 * DAY, calendars: null }],
      ['calendar-events', { from: 0, to: DAY, calendars: [] }],
      [
        'calendar-add',
        {
          title: 'Lunch',
          location: 'Café',
          when: { kind: 'timed', start: 1000, end: 2000 },
          calendar: 'C1',
        },
      ],
    ];
    for (const [command, request] of good) {
      assert.deepEqual(
        checkHelperRequest(command as never, request),
        request,
        command,
      );
    }
  });

  test('repeated calendars are asked for once', () => {
    assert.deepEqual(
      checkHelperRequest('calendar-events', {
        from: 0,
        to: DAY,
        calendars: ['A', 'A', 'B'],
      }),
      { from: 0, to: DAY, calendars: ['A', 'B'] },
    );
  });

  test('anything else is refused', () => {
    const when = { kind: 'timed', start: 1000, end: 2000 };
    const bad: [string, unknown][] = [
      ['calendar-access', {}],
      ['calendar-access', { ask: 'yes' }],
      ['calendar-access', { ask: true, more: 1 }],
      ['calendar-list', { all: true }],
      ['calendar-events', { from: DAY, to: 0, calendars: null }],
      ['calendar-events', { from: 0, to: 40 * DAY, calendars: null }],
      ['calendar-events', { from: -1, to: DAY, calendars: null }],
      ['calendar-events', { from: 0, to: DAY }],
      ['calendar-events', { from: 0, to: DAY, calendars: ['a\nb'] }],
      ['calendar-events', { from: 0, to: DAY, calendars: 'all' }],
      [
        'calendar-events',
        { from: 0, to: DAY, calendars: Array.from({ length: 501 }, String) },
      ],
      ['calendar-add', { title: '', location: null, when, calendar: null }],
      ['calendar-add', { title: ' ', location: null, when, calendar: null }],
      [
        'calendar-add',
        { title: 'a\u0000', location: null, when, calendar: null },
      ],
      [
        'calendar-add',
        { title: 'x'.repeat(601), location: null, when, calendar: null },
      ],
      ['calendar-add', { title: 'Lunch', location: null, when }],
      [
        'calendar-add',
        {
          title: 'Lunch',
          location: null,
          when: { kind: 'timed', start: 2000, end: 2000 },
          calendar: null,
        },
      ],
      [
        'calendar-add',
        {
          title: 'Lunch',
          location: null,
          when: { kind: 'all-day', day: '2026-02-30', days: 1 },
          calendar: null,
        },
      ],
      [
        'calendar-add',
        {
          title: 'Lunch',
          location: null,
          when: { kind: 'all-day', day: '2026-02-03', days: 0 },
          calendar: null,
        },
      ],
      [
        'calendar-add',
        {
          title: 'Lunch',
          location: null,
          when: { kind: 'all-day', day: '2026-02-03', days: 1, at: 3 },
          calendar: null,
        },
      ],
    ];
    for (const [command, request] of bad) {
      assert.equal(
        checkHelperRequest(command as never, request),
        null,
        `${command} ${JSON.stringify(request)}`,
      );
    }
  });

  test('asking may wait for the person; reading needs no asking', () => {
    assert.ok(
      helperTimeoutMs('calendar-access', { ask: true }) >
        helperTimeoutMs('calendar-access', { ask: false }),
    );
  });
});

describe('results', () => {
  test('access is one of those named', () => {
    assert.deepEqual(
      checkHelperResult(
        'calendar-access',
        { ask: false },
        { access: 'add-only' },
      ),
      { access: 'add-only' },
    );
    assert.equal(
      checkHelperResult('calendar-access', { ask: false }, { access: 'yes' }),
      null,
    );
  });

  test('calendars, with sRGB colours or none', () => {
    const calendars = [
      {
        id: 'C1',
        title: 'Work',
        account: 'iCloud',
        colour: '#1badf8',
        writable: true,
      },
      {
        id: 'C2',
        title: 'Holidays',
        account: 'Other',
        colour: null,
        writable: false,
      },
    ];
    assert.deepEqual(checkHelperResult('calendar-list', {}, { calendars }), {
      calendars,
    });
    for (const colour of ['red', '#FFF', 'javascript:1', '#1BADF8']) {
      assert.equal(
        checkHelperResult(
          'calendar-list',
          {},
          { calendars: [{ ...calendars[0], colour }] },
        ),
        null,
        colour,
      );
    }
  });

  test('events, timed and all-day', () => {
    const allDay = {
      ...goodEvent,
      id: 'E2',
      allDay: true,
      days: { first: '2026-12-24', after: '2026-12-25' },
      timeZone: null,
    };
    assert.deepEqual(
      checkHelperResult('calendar-events', eventsRequest, {
        events: [goodEvent, allDay],
        truncated: false,
      }),
      { events: [goodEvent, allDay], truncated: false },
    );
  });

  test('an event out of shape ends the answer', () => {
    const bad = [
      { ...goodEvent, end: goodEvent.start - 1 },
      { ...goodEvent, title: 'x'.repeat(601) },
      { ...goodEvent, allDay: true },
      { ...goodEvent, days: { first: '2026-12-24', after: '2026-12-25' } },
      {
        ...goodEvent,
        allDay: true,
        days: { first: '2026-12-25', after: '2026-12-25' },
      },
      { ...goodEvent, timeZone: '../../etc' },
      { ...goodEvent, links: Array(9).fill('https://zoom.us/j/1') },
      { ...goodEvent, links: [42] },
      { ...goodEvent, start: 1.5 },
      { ...goodEvent, declined: 'no' },
      { ...goodEvent, id: '' },
    ];
    for (const event of bad) {
      assert.equal(
        checkHelperResult('calendar-events', eventsRequest, {
          events: [event],
          truncated: false,
        }),
        null,
        JSON.stringify(event).slice(0, 80),
      );
    }
  });

  test('fields the protocol doesn’t name are dropped', () => {
    const checked = checkHelperResult('calendar-events', eventsRequest, {
      events: [{ ...goodEvent, notes: 'secret' }],
      truncated: false,
    });
    assert.ok(checked);
    assert.equal('notes' in checked.events[0], false);
  });

  test('a result line in the wrong shape is refused whole', () => {
    const line = JSON.stringify({
      type: 'result',
      value: { events: 'all', truncated: false },
    });
    assert.equal(parseHelperLine('calendar-events', eventsRequest, line), null);
    assert.deepEqual(
      parseHelperLine(
        'calendar-events',
        eventsRequest,
        JSON.stringify({
          type: 'error',
          code: 'not-enabled',
          message: "Offlane isn't allowed to use your calendars.",
        }),
      ),
      {
        type: 'error',
        code: 'not-enabled',
        message: "Offlane isn't allowed to use your calendars.",
      },
    );
  });

  test('an added event names itself and its calendar', () => {
    const request = {
      title: 'Lunch',
      location: null,
      when: { kind: 'timed' as const, start: 1000, end: 2000 },
      calendar: null,
    };
    assert.deepEqual(
      checkHelperResult('calendar-add', request, { id: 'E9', calendar: 'C1' }),
      { id: 'E9', calendar: 'C1' },
    );
    assert.equal(
      checkHelperResult('calendar-add', request, { id: 'E9' }),
      null,
    );
  });
});
