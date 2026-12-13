// SPDX-License-Identifier: GPL-3.0-or-later
// An event from a typed sentence: days, times, ranges, lengths, places and
// titles, in the Mac's own time zone.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  DEFAULT_LENGTH_MS,
  NEW_EVENT,
  readEventSentence,
} from '../../../shared/agenda/sentence';
import type { EventDraft } from '../../../shared/agenda/types';

const at = (iso: string) => Date.parse(iso);
// Sunday 13 December 2026, 10am in London.
const ctx = {
  now: at('2026-12-13T10:00:00Z'),
  timeZone: 'Europe/London',
  locale: 'en-GB',
};

/** What a sentence reads as, with times written out in UTC. */
function read(text: string, context = ctx) {
  const draft = readEventSentence(text, context);
  if (!draft) return null;
  const { when } = draft;
  return {
    title: draft.title,
    location: draft.location,
    when:
      when.kind === 'timed'
        ? {
            start: new Date(when.start).toISOString(),
            end: new Date(when.end).toISOString(),
          }
        : when,
  };
}

const timed = (
  title: string,
  start: string,
  end: string,
  location: string | null = null,
) => ({
  title,
  location,
  when: { start: `${start}.000Z`, end: `${end}.000Z` },
});

describe('days and times', () => {
  const cases: [string, ReturnType<typeof timed>][] = [
    [
      'lunch with Sam friday 1pm 45m',
      timed('lunch with Sam', '2026-12-18T13:00:00', '2026-12-18T13:45:00'),
    ],
    [
      'standup 9:30-9:45 tomorrow',
      timed('standup', '2026-12-14T09:30:00', '2026-12-14T09:45:00'),
    ],
    [
      'dentist tomorrow at 3pm @ High Street',
      timed(
        'dentist',
        '2026-12-14T15:00:00',
        '2026-12-14T16:00:00',
        'High Street',
      ),
    ],
    [
      'call 11-1pm monday',
      timed('call', '2026-12-14T11:00:00', '2026-12-14T13:00:00'),
    ],
    [
      'review from 2pm to 3:30pm on tuesday',
      timed('review', '2026-12-15T14:00:00', '2026-12-15T15:30:00'),
    ],
    [
      'talk 2 to 3pm tue',
      timed('talk', '2026-12-15T14:00:00', '2026-12-15T15:00:00'),
    ],
    [
      'focus 1h30 at 4pm',
      timed('focus', '2026-12-13T16:00:00', '2026-12-13T17:30:00'),
    ],
    [
      'planning for an hour and a half next wednesday noon',
      timed('planning', '2026-12-16T12:00:00', '2026-12-16T13:30:00'),
    ],
    [
      'gym 2026-12-25 07:00',
      timed('gym', '2026-12-25T07:00:00', '2026-12-25T08:00:00'),
    ],
    [
      'party 25 dec 8pm until 1am',
      timed('party', '2026-12-25T20:00:00', '2026-12-26T01:00:00'),
    ],
    [
      'catch up dec 21st at 3',
      timed('catch up', '2026-12-21T15:00:00', '2026-12-21T16:00:00'),
    ],
    [
      'run at 7 in 2 days',
      timed('run', '2026-12-15T07:00:00', '2026-12-15T08:00:00'),
    ],
    [
      'Sync with Priya, thursday, 10:15am for 30 minutes',
      timed('Sync with Priya', '2026-12-17T10:15:00', '2026-12-17T10:45:00'),
    ],
  ];
  for (const [text, expected] of cases) {
    test(text, () => assert.deepEqual(read(text), expected));
  }

  test('a time with no day is today, or tomorrow once it has passed', () => {
    assert.deepEqual(
      read('drinks 6pm'),
      timed('drinks', '2026-12-13T18:00:00', '2026-12-13T19:00:00'),
    );
    assert.deepEqual(
      read('breakfast 8am'),
      timed('breakfast', '2026-12-14T08:00:00', '2026-12-14T09:00:00'),
    );
  });

  test('an event lasts an hour unless it says otherwise', () => {
    const draft = readEventSentence('meet 4pm', ctx) as EventDraft;
    assert.equal(draft.when.kind, 'timed');
    if (draft.when.kind === 'timed') {
      assert.equal(draft.when.end - draft.when.start, DEFAULT_LENGTH_MS);
    }
  });

  test('a day with no time is all day', () => {
    assert.deepEqual(read('holiday dec 27'), {
      title: 'holiday',
      location: null,
      when: { kind: 'all-day', day: '2026-12-27', days: 1 },
    });
    assert.deepEqual(read('offsite next friday all day'), {
      title: 'offsite',
      location: null,
      when: { kind: 'all-day', day: '2026-12-18', days: 1 },
    });
    assert.deepEqual(read('all-day review'), {
      title: 'review',
      location: null,
      when: { kind: 'all-day', day: '2026-12-13', days: 1 },
    });
  });

  test('the longest phrase that names a day is the day', () => {
    assert.deepEqual(read('christmas party dec 20'), {
      title: 'christmas party',
      location: null,
      when: { kind: 'all-day', day: '2026-12-20', days: 1 },
    });
  });

  test('a weekday that is also a word needs "on" or "next"', () => {
    assert.equal(read('lunch in the sun'), null);
    assert.deepEqual(
      read('lunch on sun at noon'),
      timed('lunch', '2026-12-20T12:00:00', '2026-12-20T13:00:00'),
    );
  });
});

describe('time zones', () => {
  test('times are where the Mac is', () => {
    const tokyo = { ...ctx, timeZone: 'Asia/Tokyo' };
    // 10am in London is 7pm in Tokyo: 6pm today has passed there.
    assert.deepEqual(
      read('dinner 6pm', tokyo),
      timed('dinner', '2026-12-14T09:00:00', '2026-12-14T10:00:00'),
    );
    assert.deepEqual(read('dinner tomorrow', tokyo)?.when, {
      kind: 'all-day',
      day: '2026-12-14',
      days: 1,
    });
  });

  test('across the clocks changing, each end is as the wall reads it', () => {
    // London's clocks go back at 2am on 25 October 2026, so 1am comes
    // twice: the later one is taken, as the calculator takes it.
    const before = { ...ctx, now: at('2026-10-24T12:00:00Z') };
    assert.deepEqual(
      read('night shift sunday 1am-3am', before),
      timed('night shift', '2026-10-25T01:00:00', '2026-10-25T03:00:00'),
    );
    // They go forward at 1am on 29 March: 9am is an hour nearer.
    const spring = { ...ctx, now: at('2026-03-28T12:00:00Z') };
    assert.deepEqual(
      read('brunch sunday 9am-11am', spring),
      timed('brunch', '2026-03-29T08:00:00', '2026-03-29T10:00:00'),
    );
  });
});

describe('what is no event', () => {
  test('a sentence with no day or time', () => {
    for (const text of ['idea: shorter intro', 'call Sam', '', '   ', '42']) {
      assert.equal(readEventSentence(text, ctx), null, text);
    }
  });

  test('a time with no words is a new event', () => {
    assert.equal(readEventSentence('friday 1pm', ctx)?.title, NEW_EVENT);
  });

  test('something too long to be one', () => {
    assert.equal(readEventSentence(`lunch 1pm ${'x'.repeat(600)}`, ctx), null);
  });

  test('controls and hidden marks never reach the title', () => {
    const draft = readEventSentence(
      `lunch${String.fromCharCode(0x202e)}\nfriday 1pm`,
      ctx,
    );
    assert.equal(draft?.title, 'lunch');
  });

  test('an address with an @ in it stays in the title', () => {
    assert.equal(
      readEventSentence('email sam@example.com friday 1pm', ctx)?.title,
      'email sam@example.com',
    );
  });
});
