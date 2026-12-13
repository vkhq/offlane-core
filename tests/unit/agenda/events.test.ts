// SPDX-License-Identifier: GPL-3.0-or-later
// Events as a face is given them: words from other people cleaned, the
// days each falls on where the Mac is, all-day events, and the next one.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  agendaEventOf,
  agendaWindow,
  byStart,
  cleanText,
  eventDays,
  nextEvent,
  NO_TITLE,
} from '../../../shared/agenda/events';
import type { AgendaEvent, HelperEvent } from '../../../shared/agenda/types';

const at = (iso: string) => Date.parse(iso);
const ch = (code: number) => String.fromCharCode(code);

function raw(fields: Partial<HelperEvent> = {}): HelperEvent {
  return {
    id: 'E1',
    calendar: 'C1',
    title: 'Planning',
    start: at('2026-12-14T10:00:00Z'),
    end: at('2026-12-14T11:00:00Z'),
    allDay: false,
    days: null,
    timeZone: 'Europe/London',
    location: '',
    url: '',
    links: [],
    declined: false,
    ...fields,
  };
}

const event = (fields: Partial<HelperEvent> = {}): AgendaEvent =>
  agendaEventOf(raw(fields));

describe('words from other people', () => {
  test('controls, reordering marks and hidden marks are taken out', () => {
    const rlo = ch(0x202e);
    const isolate = ch(0x2066);
    const zeroWidth = ch(0x200b);
    const title = `Pay${zeroWidth} invoice${rlo}fdp.exe\n\u0007now${isolate}`;
    assert.equal(cleanText(title, 200), 'Pay invoice fdp.exe now');
  });

  test('joiners that emoji and scripts need are kept', () => {
    const family = `\u{1f468}${ch(0x200d)}\u{1f469}${ch(0x200d)}\u{1f467}`;
    assert.equal(cleanText(`${family} lunch`, 200), `${family} lunch`);
  });

  test('long text is cut to whole characters, with an ellipsis', () => {
    const cut = cleanText(`${'\u{1f600}'.repeat(10)}`, 5);
    assert.equal(cut, `${'\u{1f600}'.repeat(4)}…`);
    assert.equal(cleanText('a'.repeat(300), 200).length, 200);
  });

  test('an event with no words is shown as having no title', () => {
    assert.equal(event({ title: `  ${ch(0x200b)}\n` }).title, NO_TITLE);
    assert.equal(event({ location: ' \t ' }).location, null);
  });

  test('markup is kept as text, for a face that shows only text', () => {
    assert.equal(
      event({ title: '<img src=x onerror=alert(1)>' }).title,
      '<img src=x onerror=alert(1)>',
    );
  });

  test('a hostile link is never a call; a real one is', () => {
    assert.equal(
      event({
        location: 'https://zoom.us.example.com/j/1',
        links: ['https://example.com/'],
      }).call,
      null,
    );
    assert.deepEqual(
      event({ links: ['https://meet.google.com/abc-defg-hij'] }).call,
      { url: 'https://meet.google.com/abc-defg-hij', service: 'Google Meet' },
    );
  });

  test('each time a repeating event happens has an id of its own', () => {
    const first = event();
    const second = event({
      start: at('2026-12-15T10:00:00Z'),
      end: at('2026-12-15T11:00:00Z'),
    });
    assert.notEqual(first.id, second.id);
  });
});

describe('the days an event falls on', () => {
  test('a call made in New York falls on the day it is here', () => {
    // 7pm in New York on the 14th is past midnight in London.
    const call = event({
      start: at('2026-12-15T00:00:00Z'),
      end: at('2026-12-15T00:30:00Z'),
      timeZone: 'America/New_York',
    });
    assert.deepEqual(eventDays(call, 'Europe/London'), ['2026-12-15']);
    assert.deepEqual(eventDays(call, 'America/New_York'), ['2026-12-14']);
  });

  test('an all-day event is on its own days wherever the Mac is', () => {
    const holiday = event({
      allDay: true,
      days: { first: '2026-12-24', after: '2026-12-27' },
      start: at('2026-12-24T00:00:00Z'),
      end: at('2026-12-26T23:59:59Z'),
      timeZone: null,
    });
    assert.deepEqual(eventDays(holiday, 'Asia/Tokyo'), [
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
    ]);
    assert.deepEqual(eventDays(holiday, 'Pacific/Honolulu'), [
      '2026-12-24',
      '2026-12-25',
      '2026-12-26',
    ]);
  });

  test('an event ending at midnight is not on the day after', () => {
    const late = event({
      start: at('2026-12-14T22:00:00Z'),
      end: at('2026-12-15T00:00:00Z'),
    });
    assert.deepEqual(eventDays(late, 'UTC'), ['2026-12-14']);
  });

  test('one across midnight is on both days', () => {
    const late = event({
      start: at('2026-12-14T23:00:00Z'),
      end: at('2026-12-15T01:00:00Z'),
    });
    assert.deepEqual(eventDays(late, 'UTC'), ['2026-12-14', '2026-12-15']);
  });
});

describe('the week', () => {
  test('from the start of today where the Mac is, seven days on', () => {
    const now = at('2026-12-13T10:00:00Z');
    assert.deepEqual(agendaWindow(now, 'Asia/Tokyo'), {
      from: at('2026-12-12T15:00:00Z'),
      to: at('2026-12-19T15:00:00Z'),
    });
  });

  test('clocks changing never shortens it', () => {
    // London's clocks go forward on 29 March 2026.
    const { from, to } = agendaWindow(
      at('2026-03-26T12:00:00Z'),
      'Europe/London',
    );
    assert.equal(from, at('2026-03-26T00:00:00Z'));
    assert.equal(to, at('2026-04-01T23:00:00Z'));
  });

  test('all-day events come before timed ones starting with them', () => {
    const day = event({
      title: 'Holiday',
      allDay: true,
      days: { first: '2026-12-14', after: '2026-12-15' },
      start: at('2026-12-14T00:00:00Z'),
      end: at('2026-12-14T23:59:59Z'),
    });
    const early = event({
      title: 'Early',
      start: at('2026-12-14T00:00:00Z'),
      end: at('2026-12-14T00:30:00Z'),
    });
    assert.deepEqual(
      [early, day].sort(byStart).map(({ title }) => title),
      ['Holiday', 'Early'],
    );
  });
});

describe('the next event', () => {
  const now = at('2026-12-14T09:00:00Z');
  const make = (title: string, start: string, end: string, more = {}) =>
    event({ id: title, title, start: at(start), end: at(end), ...more });

  test('the first still to start', () => {
    const events = [
      make('Later', '2026-12-14T15:00:00Z', '2026-12-14T16:00:00Z'),
      make('Soon', '2026-12-14T10:00:00Z', '2026-12-14T11:00:00Z'),
      make('Done', '2026-12-14T07:00:00Z', '2026-12-14T08:00:00Z'),
    ];
    assert.equal(nextEvent(events, now)?.title, 'Soon');
  });

  test('never an all-day event, nor one the person declined', () => {
    const events = [
      make('Holiday', '2026-12-14T00:00:00Z', '2026-12-15T00:00:00Z', {
        allDay: true,
        days: { first: '2026-12-14', after: '2026-12-15' },
      }),
      make('Declined', '2026-12-14T09:30:00Z', '2026-12-14T10:00:00Z', {
        declined: true,
      }),
      make('Kept', '2026-12-14T11:00:00Z', '2026-12-14T12:00:00Z'),
    ];
    assert.equal(nextEvent(events, now)?.title, 'Kept');
  });

  test('a call that started minutes ago comes first, for a while', () => {
    const call = make('Call', '2026-12-14T08:55:00Z', '2026-12-14T09:30:00Z', {
      links: ['https://zoom.us/j/123456789'],
    });
    const after = make('After', '2026-12-14T09:30:00Z', '2026-12-14T10:00:00Z');
    assert.equal(nextEvent([after, call], now)?.title, 'Call');
    assert.equal(
      nextEvent([after, call], at('2026-12-14T09:06:00Z'))?.title,
      'After',
    );
    // A long block under way, with no call, isn't the next event.
    const block = make('Block', '2026-12-14T08:58:00Z', '2026-12-14T17:00:00Z');
    assert.equal(nextEvent([block, after], now)?.title, 'After');
  });

  test('a day with nothing left has none', () => {
    assert.equal(nextEvent([], now), null);
  });
});
