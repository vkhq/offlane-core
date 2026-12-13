// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add's typed lines, each with what it should become: reminders with
// days, times, lists and repeats; events with lengths, ranges and places;
// notes; dates written day first and month first; and "next friday".
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  dueWords,
  kindOf,
  MAX_QUICK_ADD,
  nextChoice,
  readQuickAdd,
  repeatWords,
  whenWords,
} from '../../../shared/agenda/quickAdd';
import type { SentenceContext } from '../../../shared/agenda/sentence';

// Sunday 13 December 2026, 10am in London.
const london: SentenceContext = {
  now: Date.parse('2026-12-13T10:00:00Z'),
  timeZone: 'Europe/London',
  locale: 'en-GB',
};
const american: SentenceContext = { ...london, locale: 'en-US' };

type Expected =
  | {
      kind: 'reminder';
      title: string;
      due: string | null;
      repeat?: string;
      list?: string;
    }
  | { kind: 'event'; title: string; when: string; place?: string }
  | { kind: 'note'; title: string };

const R = (
  title: string,
  due: string | null = null,
  more: { repeat?: string; list?: string } = {},
): Expected => ({ kind: 'reminder', title, due, ...more });
const E = (title: string, when: string, place?: string): Expected => ({
  kind: 'event',
  title,
  when,
  ...(place && { place }),
});
const N = (title: string): Expected => ({ kind: 'note', title });

/** What a line became, in the same words. */
function became(line: string, ctx: SentenceContext): Expected | null {
  const reading = readQuickAdd(line, ctx);
  if (!reading) return null;
  if (reading.guess === 'note') return N(reading.note.title);
  if (reading.guess === 'event') {
    const event = reading.event;
    assert.ok(event, `${line}: an event with no time`);
    return E(
      event.title,
      whenWords(event.when, ctx),
      event.location ?? undefined,
    );
  }
  const { reminder } = reading;
  return R(reminder.title, reminder.due && dueWords(reminder.due, ctx), {
    ...(reminder.repeat && { repeat: repeatWords(reminder.repeat) }),
    ...(reminder.list !== null && { list: reminder.list }),
  });
}

const LINES: [string, Expected, SentenceContext?][] = [
  // Reminders: something to do, at a time or on a day.
  ['call Priya tomorrow 4pm', R('call Priya', 'Tomorrow 16:00')],
  ['send Sam the draft friday 3pm', R('send Sam the draft', 'Friday 15:00')],
  ['pay the gas bill tomorrow', R('pay the gas bill', 'Tomorrow')],
  ['email the landlord on monday', R('email the landlord', 'Tomorrow')],
  ['book MOT next tuesday', R('book MOT', 'Tuesday')],
  ['water the plants at 6pm', R('water the plants', 'Today 18:00')],
  ['water the plants at 9am', R('water the plants', 'Tomorrow 9:00')],
  ['renew passport in 3 days', R('renew passport', 'Wednesday')],
  ['pick up parcel in a week', R('pick up parcel', 'Sun 20 Dec')],
  ['ring the bank at 3', R('ring the bank', 'Today 15:00')],
  ['ring the bank at 10', R('ring the bank', 'Tomorrow 10:00')],
  ['take the bins out tonight', R('take the bins out', 'Today')],
  ['submit expenses by friday', R('submit expenses', 'Friday')],
  ['check in online saturday 8am', R('check in online', 'Saturday 8:00')],
  ['buy milk', R('buy milk')],
  ['call mum 7:30pm', R('call mum', 'Today 19:30')],
  ['text Alex at 21:15', R('text Alex', 'Today 21:15')],
  ['reply to Jo tomorrow noon', R('reply to Jo', 'Tomorrow 12:00')],
  ['pay rent dec 28', R('pay rent', 'Mon 28 Dec')],
  ['order flowers 14 feb', R('order flowers', 'Sun 14 Feb 2027')],
  ['renew insurance jan 5', R('renew insurance', 'Tue 5 Jan 2027')],
  ['back up laptop this friday', R('back up laptop', 'Friday')],
  [
    'remind me to call the vet tomorrow 9am',
    R('call the vet', 'Tomorrow 9:00'),
  ],
  ['remind me tomorrow to call mum', R('call mum', 'Tomorrow')],
  ['todo: fix the shed door', R('fix the shed door')],
  ['task: file taxes jan 31', R('file taxes', 'Sun 31 Jan 2027')],
  ['r: chase invoice wednesday 11am', R('chase invoice', 'Wednesday 11:00')],
  ['reminder: buy stamps', R('buy stamps')],
  ['follow up with Lee in 2 weeks', R('follow up with Lee', 'Sun 27 Dec')],
  ['feed the cat at midnight', R('feed the cat', 'Tomorrow 0:00')],
  ['call Priya tomorrow at 4 pm', R('call Priya', 'Tomorrow 16:00')],
  ['call Priya tomorrow 4 p.m.', R('call Priya', 'Tomorrow 16:00')],

  // Events: a length, two times, a place, all day, or what only an event
  // is.
  ['lunch with Sam friday 1pm 45m', E('lunch with Sam', 'Friday 13:00–13:45')],
  ['standup 9:30-9:45 tomorrow', E('standup', 'Tomorrow 9:30–9:45')],
  [
    'dentist tomorrow 3pm @ High Street',
    E('dentist', 'Tomorrow 15:00–16:00', 'High Street'),
  ],
  ['holiday dec 27 all day', E('holiday', 'Sun 27 Dec, All Day')],
  ['team meeting monday 10-11am', E('team meeting', 'Tomorrow 10:00–11:00')],
  [
    'dinner with Ana saturday 7pm',
    E('dinner with Ana', 'Saturday 19:00–20:00'),
  ],
  [
    'coffee with Raj tomorrow 8:30am',
    E('coffee with Raj', 'Tomorrow 8:30–9:30'),
  ],
  [
    'interview thursday 2pm for an hour',
    E('interview', 'Thursday 14:00–15:00'),
  ],
  ['workshop wednesday 1-5pm', E('workshop', 'Wednesday 13:00–17:00')],
  [
    'call with Kim tomorrow 3pm 30m',
    E('call with Kim', 'Tomorrow 15:00–15:30'),
  ],
  ['review tomorrow 2pm-3pm', E('review', 'Tomorrow 14:00–15:00')],
  ['planning 11-1pm friday', E('planning', 'Friday 11:00–13:00')],
  [
    'party saturday 8pm until midnight',
    E('party', 'Saturday 20:00–Sun 20 Dec 0:00'),
  ],
  ['flight to Rome dec 22 6am', E('flight to Rome', 'Tue 22 Dec 6:00–7:00')],
  ['conference dec 29 all day', E('conference', 'Tue 29 Dec, All Day')],
  [
    'doctor monday 9:15 @ Surgery',
    E('doctor', 'Tomorrow 9:15–10:15', 'Surgery'),
  ],
  ['yoga class tuesday 6pm 1h', E('yoga class', 'Tuesday 18:00–19:00')],
  ['brunch sunday 11am', E('brunch', 'Sun 20 Dec 11:00–12:00')],
  [
    'gig at the Roundhouse friday 7:30pm',
    E('gig at the Roundhouse', 'Friday 19:30–20:30'),
  ],
  ['retro tomorrow 4-4:30pm', E('retro', 'Tomorrow 16:00–16:30')],
  ['event: pay rent friday', E('pay rent', 'Friday, All Day')],
  ['e: call Priya tomorrow 4pm', E('call Priya', 'Tomorrow 16:00–17:00')],
  [
    'cal: sprint review dec 18 2pm 90m',
    E('sprint review', 'Friday 14:00–15:30'),
  ],
  ['haircut on wed 3pm', E('haircut', 'Wednesday 15:00–16:00')],
  ['lunch dec 30', E('lunch', 'Wed 30 Dec, All Day')],
  [
    'meeting with Lou 25/12/2026 10am',
    E('meeting with Lou', 'Fri 25 Dec 10:00–11:00'),
  ],
  ['wedding 2027-06-12 all day', E('wedding', 'Sat 12 Jun 2027, All Day')],
  ['concert 3 jan 8pm', E('concert', 'Sun 3 Jan 2027 20:00–21:00')],
  ['webinar tomorrow 13:00-14:30', E('webinar', 'Tomorrow 13:00–14:30')],
  ['catch-up with Mo friday 4pm', E('catch-up with Mo', 'Friday 16:00–17:00')],
  ['appointment tomorrow at 10:45', E('appointment', 'Tomorrow 10:45–11:45')],
  ['lesson thursday from 5pm to 6pm', E('lesson', 'Thursday 17:00–18:00')],
  [
    'drinks friday 6pm @ The Crown',
    E('drinks', 'Friday 18:00–19:00', 'The Crown'),
  ],
  [
    'one-to-one with Bea monday 2pm',
    E('one-to-one with Bea', 'Tomorrow 14:00–15:00'),
  ],
  ['site visit 21 dec 9am 2h', E('site visit', 'Mon 21 Dec 9:00–11:00')],

  // Notes: said with a word before a colon.
  ['idea: shorter intro', N('shorter intro')],
  [
    'note: the wifi password is on the router',
    N('the wifi password is on the router'),
  ],
  ['n: try the blue cover', N('try the blue cover')],
  ['thought: launch on a tuesday', N('launch on a tuesday')],
  ['idea: lunch with Sam friday 1pm', N('lunch with Sam friday 1pm')],
  ['jot: 3 eggs, flour, milk', N('3 eggs, flour, milk')],
  ['Idea: Capitalised Prefix', N('Capitalised Prefix')],
  ['NOTE:shouting', N('shouting')],
  ['notes: meeting went well', N('meeting went well')],
  ['idea:   spaces after', N('spaces after')],
  [
    `idea: ${'a long thought that goes on '.repeat(5).trim()}`,
    N(
      'a long thought that goes on a long thought that goes on a long thought that…',
    ),
  ],
  ['idea: #tags stay in notes', N('#tags stay in notes')],
  ['note: every monday is busy', N('every monday is busy')],
  ['idea: call Priya tomorrow 4pm', N('call Priya tomorrow 4pm')],
  ['n: @ the office', N('@ the office')],

  // Repeats.
  [
    'water plants every monday 9am',
    R('water plants', 'Tomorrow 9:00', { repeat: 'Every Monday' }),
  ],
  [
    'standup every weekday 9:30',
    R('standup', 'Tomorrow 9:30', { repeat: 'Every Weekday' }),
  ],
  [
    'take vitamins every day 8am',
    R('take vitamins', 'Tomorrow 8:00', { repeat: 'Every Day' }),
  ],
  ['pay rent every month', R('pay rent', 'Today', { repeat: 'Every Month' })],
  [
    'bins every other thursday',
    R('bins', 'Thursday', { repeat: 'Every Other Thursday' }),
  ],
  [
    'gym on mondays and wednesdays 7am',
    R('gym', 'Tomorrow 7:00', { repeat: 'Every Monday and Wednesday' }),
  ],
  [
    'clean the fridge every 2 weeks',
    R('clean the fridge', 'Today', { repeat: 'Every 2 Weeks' }),
  ],
  [
    'review budget monthly',
    R('review budget', 'Today', { repeat: 'Every Month' }),
  ],
  [
    'renew domain yearly dec 20',
    R('renew domain', 'Sun 20 Dec', { repeat: 'Every Year' }),
  ],
  [
    'call grandma every sunday 5pm',
    R('call grandma', 'Today 17:00', { repeat: 'Every Sunday' }),
  ],
  [
    'call grandma every sunday 9am',
    R('call grandma', 'Sun 20 Dec 9:00', { repeat: 'Every Sunday' }),
  ],
  ['meds daily 9pm', R('meds', 'Today 21:00', { repeat: 'Every Day' })],
  ['stretch every morning', R('stretch', 'Today', { repeat: 'Every Day' })],
  [
    'weekly report every friday 4pm',
    R('weekly report', 'Friday 16:00', { repeat: 'Every Friday' }),
  ],
  [
    'water the garden on weekends',
    R('water the garden', 'Today', { repeat: 'Every Weekend' }),
  ],
  [
    'timesheet every mon, wed and fri 5pm',
    R('timesheet', 'Tomorrow 17:00', {
      repeat: 'Every Monday, Wednesday and Friday',
    }),
  ],
  [
    'back up photos every 3 months',
    R('back up photos', 'Today', { repeat: 'Every 3 Months' }),
  ],
  [
    'team prep fortnightly tuesday',
    R('team prep', 'Tuesday', { repeat: 'Every 2 Weeks' }),
  ],
  [
    'change filter every 6 months',
    R('change filter', 'Today', { repeat: 'Every 6 Months' }),
  ],
  [
    'birthday card for Dad annually 3 mar',
    R('birthday card for Dad', 'Wed 3 Mar 2027', { repeat: 'Every Year' }),
  ],

  // Lists.
  ['buy milk #shopping', R('buy milk', null, { list: 'shopping' })],
  [
    'fix tap #home-jobs tomorrow',
    R('fix tap', 'Tomorrow', { list: 'home-jobs' }),
  ],
  [
    '#work send report friday 9am',
    R('send report', 'Friday 9:00', { list: 'work' }),
  ],
  ['call Bo #Calls', R('call Bo', null, { list: 'Calls' })],
  ['ticket #42 needs closing', R('ticket #42 needs closing')],
  [
    'water plants every monday #home',
    R('water plants', 'Tomorrow', { repeat: 'Every Monday', list: 'home' }),
  ],
  ['idea: #home renovation', N('#home renovation')],
  ['e: lunch #work friday 1pm', E('lunch', 'Friday 13:00–14:00')],
  ['buy bread #Einkäufe', R('buy bread', null, { list: 'Einkäufe' })],
  ['pay #bills, tomorrow', R('pay', 'Tomorrow', { list: 'bills' })],

  // Dates: day first where the Mac writes it so, month first where it
  // doesn't, in words either way round, and "next".
  ['renew passport 3/4/2027', R('renew passport', 'Sat 3 Apr 2027')],
  ['renew passport 3/4/2027', R('renew passport', 'Thu 4 Mar 2027'), american],
  ['dentist 12/01/2027 9am', E('dentist', 'Tue 12 Jan 2027 9:00–10:00')],
  [
    'dentist 12/01/2027 9am',
    E('dentist', 'Wed 1 Dec 2027 9:00 AM–10:00 AM'),
    american,
  ],
  ['pay tax 31/01/2027', R('pay tax', 'Sun 31 Jan 2027')],
  // No 31st month: not a date where months come first.
  ['pay tax 31/01/2027', R('pay tax 31/01/2027'), american],
  ['call Jo 2026-12-20', R('call Jo', 'Sun 20 Dec')],
  ['call Jo 20 december', R('call Jo', 'Sun 20 Dec')],
  ['call Jo december 20th', R('call Jo', 'Sun 20 Dec')],
  ['call Jo the 20th of december', R('call Jo', 'Sun 20 Dec')],
  ['next friday review the budget', R('review the budget', 'Friday')],
  [
    'review the budget next friday 10am',
    R('review the budget', 'Friday 10:00'),
  ],
  ['this friday drinks 6pm', E('drinks', 'Friday 18:00–19:00')],
  ['call Jo next monday', R('call Jo', 'Tomorrow')],
  ['call Jo this sunday', R('call Jo', 'Today')],
  ['post card christmas eve', R('post card', 'Thu 24 Dec')],
  ["send card new year's eve", R('send card', 'Thu 31 Dec')],
  ['call Jo 1 jan 2028', R('call Jo', 'Sat 1 Jan 2028')],
  ['call Jo tomorrow 12am', R('call Jo', 'Tomorrow 0:00')],
  ['call Jo in two weeks', R('call Jo', 'Sun 27 Dec')],
  ['call Priya tomorrow 4pm', R('call Priya', 'Tomorrow 4:00 PM'), american],

  // What a line has to go on.
  ['meeting', R('meeting')],
  ['lunch', R('lunch')],
  ['call the plumber about the leak', R('call the plumber about the leak')],
  ['Call Priya Tomorrow 4PM', R('Call Priya', 'Tomorrow 16:00')],
  ['call priya TOMORROW at 4', R('call priya', 'Tomorrow 16:00')],
  ['call priya, tomorrow, 4pm', R('call priya', 'Tomorrow 16:00')],
  ['call Priya – tomorrow – 4pm', R('call Priya', 'Tomorrow 16:00')],
  ['pick up the kids at 3:15', R('pick up the kids', 'Tomorrow 3:15')],
  ['pay Sam back £20 friday', R('pay Sam back £20', 'Friday')],
  ['email: send the deck', R('email: send the deck')],
  ['meet up with Al friday 7pm', E('meet up with Al', 'Friday 19:00–20:00')],
  ['party', R('party')],
  ['standup tomorrow 9:30', E('standup', 'Tomorrow 9:30–10:30')],
  ['remind me to book the dentist', R('book the dentist')],
  ['to do: tidy desk', R('tidy desk')],
  ['to-do: tidy desk', R('tidy desk')],
  ['call‮ Priya​ tomorrow 4pm', R('call Priya', 'Tomorrow 16:00')],
];

describe('150 typed lines', () => {
  test('there are 150 of them', () => {
    assert.equal(LINES.length, 150);
  });

  for (const [line, expected, ctx = london] of LINES) {
    const where = ctx === london ? '' : ` (${ctx.locale ?? ''})`;
    test(`${line}${where}`, () => {
      assert.deepEqual(became(line, ctx), expected);
    });
  }
});

describe('what is no line at all', () => {
  test('nothing typed, a word with nothing after it, or too long', () => {
    for (const line of ['', '   ', 'idea:', 'todo:  ', 'remind me to']) {
      assert.equal(readQuickAdd(line, london), null, JSON.stringify(line));
    }
    assert.equal(readQuickAdd('x'.repeat(MAX_QUICK_ADD + 1), london), null);
    assert.equal(readQuickAdd(42, london), null);
  });
});

describe('switching what it becomes', () => {
  test('each line is read all three ways, an event only with a time', () => {
    const reading = readQuickAdd('call Priya tomorrow 4pm', london);
    assert.ok(reading);
    assert.equal(kindOf(reading, 'auto'), 'reminder');
    assert.equal(kindOf(reading, 'event'), 'event');
    assert.equal(reading.event?.title, 'call Priya');
    assert.equal(kindOf(reading, 'note'), 'note');
    assert.equal(reading.note.text, 'call Priya tomorrow 4pm');
    const undated = readQuickAdd('buy milk', london);
    assert.equal(undated?.event, null);
  });

  test('⇥ steps through them and back round', () => {
    assert.equal(nextChoice('auto'), 'reminder');
    assert.equal(nextChoice('reminder'), 'event');
    assert.equal(nextChoice('event'), 'note');
    assert.equal(nextChoice('note'), 'auto');
  });

  test('a repeating reminder is one event, its repeat not in its title', () => {
    const reading = readQuickAdd('water plants every monday 9am #home', london);
    assert.equal(reading?.event?.title, 'water plants');
    assert.equal(reading?.eventText, 'water plants 9am');
  });

  test('a repeat is always due, so Reminders can repeat it', () => {
    for (const [line] of LINES) {
      const reading = readQuickAdd(line, london);
      if (reading?.reminder.repeat) assert.ok(reading.reminder.due, line);
    }
  });
});
