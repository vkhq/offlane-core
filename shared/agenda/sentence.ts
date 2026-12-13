// SPDX-License-Identifier: GPL-3.0-or-later
// An event from one typed sentence: "lunch with Sam friday 1pm 45m",
// "standup 9:30-9:45", "dentist tomorrow 3pm @ High Street", "holiday dec
// 27 all day". What is read as a day, a time, a length or a place is taken
// out, and what is left is the title. Days are read as the calculator reads
// them (../launcher/calc/time.ts), and are days of the Mac's own calendar,
// so clocks changing never moves one. A time with no day is today, or
// tomorrow once it has passed; a day with no time is all day; an event
// lasts an hour unless the sentence says otherwise. A sentence with no day
// or time in it is no event.
//
// Pure: no Electron, Node or React here.
import { dateOf, durationOf, timeOf } from '../launcher/calc/time';
import { DAY, momentOf, wallTime } from '../launcher/clock';
import { cleanText } from './events';
import { AGENDA_LIMITS, dayText, type EventDraft } from './types';

export interface SentenceContext {
  now: number;
  /** The Mac's time zone. */
  timeZone: string;
  /** Decides the order of a day and month written in numbers. */
  locale?: string;
}

/** What a title with no words is called. */
export const NEW_EVENT = 'New Event';
/** How long an event lasts when the sentence doesn't say. */
export const DEFAULT_LENGTH_MS = 60 * 60_000;
/** The longest an event read from a sentence may last. */
export const LONGEST_LENGTH_MS = 24 * 60 * 60_000;

/** Takes the first match of `pattern` out of `text`, giving the match and
 *  the text left, with a space where it was. */
function take(
  text: string,
  pattern: RegExp,
): { match: RegExpExecArray; rest: string } | null {
  const match = pattern.exec(text);
  if (!match) return null;
  const end = match.index + match[0].length;
  return { match, rest: `${text.slice(0, match.index)} ${text.slice(end)}` };
}

const MERIDIEM = String.raw`[ap]\.?m\.?(?![a-z])`;
const CLOCK = String.raw`\d{1,2}(?::[0-5]\d)?`;
const ONE_TIME = String.raw`(?:${CLOCK}\s*(?:${MERIDIEM})?|noon|midnight)`;

/** "1-2pm", "9:30–10:15", "from 11am to 1pm", "2pm until 4pm". */
const RANGE = new RegExp(
  String.raw`(?:\bfrom\s+)?(?<![\w:/.-])(${ONE_TIME})\s*(?:-|\bto\b|\buntil\b|\btill\b)\s*(${ONE_TIME})(?![\w:/.-])`,
  'i',
);

/** "1pm", "at 13:00", "@ 9:30am", "noon". */
const TIME = new RegExp(
  String.raw`(?:(?:\bat|@)\s*)?(?<![\w:/.-])(${CLOCK}\s*${MERIDIEM}|\d{1,2}:[0-5]\d(?![\d:])|\bnoon\b|\bmidnight\b)`,
  'i',
);

/** "at 3": an hour with nothing else, read as the working day has it. */
const BARE_HOUR = /\bat\s+(\d{1,2})(?![\w:./-])/i;

/** "45m", "1h30", "for an hour", "for 90 minutes". */
const LENGTH = new RegExp(
  [
    String.raw`\bfor\s+(an?\s+hour\s+and\s+a\s+half|half\s+an\s+hour|an?\s+hour)\b`,
    String.raw`(?:\bfor\s+)?(?<![\w:.])(\d+(?:[.,]\d+)?\s*(?:h|hrs?|hours?)(?:\s*\d{1,2}\s*(?:m|mins?|minutes?)?)?|\d+\s*(?:m|mins?|minutes?))(?![\w:])`,
  ].join('|'),
  'i',
);

const ALL_DAY = /\ball[\s-]day\b/i;

/** "in 3 days", "in a week". */
const IN_DAYS =
  /\bin\s+(\d{1,3}|an?|one|two|three|four|five|six)\s+(days?|weeks?)\b/i;

const SMALL_NUMBERS: Record<string, number> = {
  a: 1,
  an: 1,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
};

/** Words that name a weekday short but are words too: "in the sun". They
 *  are read as days only after "on", "next" or "this". */
const AMBIGUOUS_DAYS = new Set(['sun', 'sat', 'wed']);

/** Words left at either end of the title once the day and time are out. */
const CONNECTORS = new Set([
  'on',
  'at',
  'for',
  'from',
  'by',
  'until',
  'till',
  'and',
  '-',
  ',',
]);

/** Minutes into the day of a time read, given the half of the day to use
 *  where it says none. */
function minutesOf(text: string, half?: 'am' | 'pm'): number | null {
  const plain = text.trim().toLowerCase().replace(/\s+/g, '');
  const said = /[ap]\.?m\.?$/.test(plain) || /^(?:noon|midnight)$/.test(plain);
  if (said || !half) return timeOf(plain);
  // A bare hour takes the half of the other end of its range.
  if (/^\d{1,2}(?::[0-5]\d)?$/.test(plain)) {
    const withHalf = timeOf(`${plain}${half}`);
    return withHalf ?? timeOf(plain);
  }
  return null;
}

/** The half of the day a time says, if it says one. */
const halfOf = (text: string): 'am' | 'pm' | undefined => {
  const match = /([ap])\.?m\.?$/i.exec(text.trim());
  return match ? (match[1].toLowerCase() === 'a' ? 'am' : 'pm') : undefined;
};

/** Whether a time says which time it is on its own: a half of the day, a
 *  24-hour clock with minutes, or noon or midnight. */
const isClear = (text: string) =>
  halfOf(text) !== undefined || /:|noon|midnight/i.test(text);

/** A range of times, as minutes into the day; the end may be the next
 *  day's. */
function readRange(
  first: string,
  second: string,
): { start: number; end: number } | null {
  if (!isClear(first) && !isClear(second)) return null;
  const end = minutesOf(second, halfOf(first));
  if (end === null) return null;
  let start = minutesOf(first, halfOf(second));
  if (start === null) return null;
  // "11-1pm" is from eleven in the morning.
  if (!isClear(first) && start > end && start - 12 * 60 >= 0) {
    const morning = start - 12 * 60;
    if (morning < end) start = morning;
  }
  return { start, end };
}

/** The day some words name, from `tokens[at]` on: the longest phrase
 *  that is one, and how many words it took. */
function dayAt(
  tokens: readonly string[],
  at: number,
  today: number,
  locale: string | undefined,
): { day: number; words: number } | null {
  for (let words = Math.min(4, tokens.length - at); words >= 1; words -= 1) {
    const phrase = tokens
      .slice(at, at + words)
      .map((token) => token.replace(/[,.;!?]+$/, ''))
      .join(' ');
    const bare = phrase.toLowerCase().replace(/^the\s+/, '');
    if (AMBIGUOUS_DAYS.has(bare)) continue;
    if (/^(?:tonight|this evening)$/i.test(phrase)) {
      return { day: today, words };
    }
    if (!/[a-z]/i.test(phrase) && !/[-/.]/.test(phrase)) continue;
    const day = dateOf(phrase, today, locale, 'next');
    if (day !== null) return { day, words };
  }
  return null;
}

/** The title: what is left, without the joining words at either end. */
function titleOf(text: string): string {
  const words = text.split(' ').filter((word) => word !== '');
  while (words.length > 0 && CONNECTORS.has(words[0].toLowerCase())) {
    words.shift();
  }
  while (
    words.length > 0 &&
    CONNECTORS.has(words[words.length - 1].toLowerCase())
  ) {
    words.pop();
  }
  return words.join(' ').replace(/[,;:\s-]+$/, '');
}

/**
 * The event a sentence describes, or null where it names no day or time.
 * `ctx.now` decides what "today" and "friday" mean.
 */
export function readEventSentence(
  input: string,
  ctx: SentenceContext,
): EventDraft | null {
  if (typeof input !== 'string' || input.length > AGENDA_LIMITS.sentence) {
    return null;
  }
  let text = cleanText(input, AGENDA_LIMITS.sentence)
    .replace(/[\u2012-\u2015\u2212]/g, '-')
    .replace(/[’‘]/g, "'");
  if (text === '') return null;
  const nowWall = wallTime(ctx.now, ctx.timeZone);
  const today = Math.floor(nowWall / DAY) * DAY;

  let allDay = false;
  const allDayTaken = take(text, ALL_DAY);
  if (allDayTaken) {
    allDay = true;
    text = allDayTaken.rest;
  }

  let start: number | null = null;
  let end: number | null = null;
  const range = take(text, RANGE);
  const times = range && readRange(range.match[1], range.match[2]);
  if (range && times) {
    ({ start, end } = times);
    text = range.rest;
  } else {
    const single = take(text, TIME);
    const minutes = single && minutesOf(single.match[1]);
    if (single && minutes !== null) {
      start = minutes;
      text = single.rest;
    } else {
      const bare = take(text, BARE_HOUR);
      const hour = bare ? Number(bare.match[1]) : NaN;
      if (bare && hour >= 1 && hour <= 12) {
        // Seven to eleven in the morning, noon, then one to six after it.
        start = (hour === 12 ? 12 : hour <= 6 ? hour + 12 : hour) * 60;
        text = bare.rest;
      }
    }
  }

  let length: number | null = null;
  const lengthTaken = take(text, LENGTH);
  if (lengthTaken) {
    const said = (lengthTaken.match[1] ?? lengthTaken.match[2])
      .replace(/,/g, '.')
      .replace(/\s+/g, ' ');
    const ms = durationOf(said);
    if (ms !== null && ms > 0 && ms <= LONGEST_LENGTH_MS) {
      length = ms;
      text = lengthTaken.rest;
    }
  }

  let day: number | null = null;
  const inDays = take(text, IN_DAYS);
  if (inDays) {
    const count =
      SMALL_NUMBERS[inDays.match[1].toLowerCase()] ?? Number(inDays.match[1]);
    const unit = /^w/i.test(inDays.match[2]) ? 7 : 1;
    day = today + count * unit * DAY;
    text = inDays.rest;
  }
  if (day === null) {
    // The longest phrase that names a day, the first of those that are
    // as long: "christmas party dec 20" is on the 20th.
    const tokens = text.split(' ').filter((token) => token !== '');
    let best: { at: number; day: number; words: number } | null = null;
    for (let at = 0; at < tokens.length; at += 1) {
      const found = dayAt(tokens, at, today, ctx.locale);
      if (found && (!best || found.words > best.words)) best = { at, ...found };
    }
    if (best) {
      day = best.day;
      tokens.splice(best.at, best.words);
      text = tokens.join(' ');
    }
  }

  if (day === null && start === null && !allDay) return null;

  // What is left: the title, and a place after an @ that starts a word.
  let location: string | null = null;
  const place = /(?:^|\s)@\s*(.+)$/.exec(text);
  if (place) {
    location = titleOf(place[1]) || null;
    text = text.slice(0, place.index);
  }
  const title = titleOf(text) || NEW_EVENT;

  if (allDay || start === null) {
    return {
      title,
      location,
      when: { kind: 'all-day', day: dayText(day ?? today), days: 1 },
    };
  }
  const startMinutes = start;
  const onDay =
    day ?? (today + startMinutes * 60_000 > nowWall ? today : today + DAY);
  const startWall = onDay + startMinutes * 60_000;
  const startAt = momentOf(startWall, ctx.timeZone);
  let endAt: number;
  if (end !== null) {
    let endWall = onDay + end * 60_000;
    if (endWall <= startWall) endWall += DAY;
    endAt = momentOf(endWall, ctx.timeZone);
  } else {
    endAt = startAt + (length ?? DEFAULT_LENGTH_MS);
  }
  if (endAt <= startAt) endAt = startAt + DEFAULT_LENGTH_MS;
  return {
    title,
    location,
    when: { kind: 'timed', start: startAt, end: endAt },
  };
}
