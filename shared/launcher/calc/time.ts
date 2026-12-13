// Times of day in other places, and dates: "5pm london in sf", "days until
// 25 dec", "today + 3 weeks". Text in, text out, without the maths engine.
// Dates are counted as calendar days, so clocks changing never loses one. No
// Electron, Node or React imports.
import {
  addMonths,
  DAY,
  type Day,
  formatWall,
  momentOf,
  wallTime,
} from '../clock';
import { type Place, placeOf } from './cities';
import { plainNumbers, type Separators, separatorsOf } from './nl';
import { type NumberStyle, writeNumber } from './numbers';
import { readSpanSum, writeSpan } from './span';
import type { CalcOutcome, Moment } from './types';

// ---- Time zones

const dayOf = (wall: number): Day => Math.floor(wall / DAY) * DAY;

// ---- Writing

const writeTime = (wall: number, locale?: string) =>
  formatWall(wall, locale, { hour: 'numeric', minute: '2-digit' });

const writeDay = (day: Day, locale?: string) =>
  formatWall(day, locale, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });

const shortDay = (day: Day, locale?: string) =>
  formatWall(day, locale, { day: 'numeric', month: 'short', year: 'numeric' });

const count = (amount: number, unit: string) =>
  `${amount} ${unit}${Math.abs(amount) === 1 ? '' : 's'}`;

// ---- Times of day

/** Minutes into the day: "5pm", "17:30", "noon". */
export function timeOf(text: string): number | null {
  if (/^noon$/i.test(text)) return 12 * 60;
  if (/^midnight$/i.test(text)) return 0;
  const match = /^(\d{1,2})(?::([0-5]\d))?\s*(a\.?m\.?|p\.?m\.?)?$/i.exec(text);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2] ?? 0);
  if (match[3]) {
    if (hours < 1 || hours > 12) return null;
    const afternoon = /^p/i.test(match[3]) ? 12 : 0;
    return ((hours % 12) + afternoon) * 60 + minutes;
  }
  return match[2] && hours < 24 ? hours * 60 + minutes : null;
}

const TIME = String.raw`(\d{1,2}(?::\d{2})?\s*(?:[ap]\.?m\.?)(?![a-z])|\d{1,2}:\d{2}(?![:\d])|noon|midnight|now)`;

// ---- Amounts of time

type Units = [RegExp, unit: 'minute' | 'day' | 'month', size: number][];

const UNITS: Units = [
  [/^(?:minutes?|mins?)$/i, 'minute', 1],
  [/^(?:hours?|hrs?|h)$/i, 'minute', 60],
  [/^(?:days?|d)$/i, 'day', 1],
  [/^(?:weeks?|wks?|w)$/i, 'day', 7],
  [/^(?:fortnights?)$/i, 'day', 14],
  [/^(?:months?)$/i, 'month', 1],
  [/^(?:years?|yrs?|y)$/i, 'month', 12],
];

interface Span {
  minutes: number;
  days: number;
  months: number;
  text: string;
}

/** "3 weeks", "1 month and 2 days", "a week". */
function spanOf(text: string, numbers: Separators, units = UNITS): Span | null {
  const decimal = numbers.decimal === ',' ? /,(?=\d)/g : /(?!)/;
  const plain = text
    .trim()
    .replace(decimal, '.')
    .replace(/^an?\s+/i, '1 ');
  if (!/^(?:\d+(?:\.\d+)?\s*[a-z]+(?:\s*(?:,|and)?\s*|$))+$/i.test(plain)) {
    return null;
  }
  // Said back as it was typed, with the decimal sign in use.
  const said = plain.replace(/(?<=\d)\.(?=\d)/g, numbers.decimal);
  const span: Span = { minutes: 0, days: 0, months: 0, text: said };
  for (const [, amount, word] of plain.matchAll(
    /(\d+(?:\.\d+)?)\s*([a-z]+)/gi,
  )) {
    const unit = units.find(([pattern]) => pattern.test(word));
    if (!unit) return null;
    const size = Number(amount) * unit[2];
    if (unit[1] === 'minute') span.minutes += size;
    // Half a day is no date.
    else if (!Number.isInteger(size) || size > 100_000 * 365) return null;
    else if (unit[1] === 'day') span.days += size;
    else span.months += size;
  }
  return span;
}

/** Said of a timer, where "m" can't be metres. */
const TIMER_UNITS: Units = [
  [/^m$/i, 'minute', 1],
  [/^(?:seconds?|secs?|s)$/i, 'minute', 1 / 60],
  ...UNITS,
];

/** How long, in ms: "25m", "1h 30m", "half an hour", "1:30" (minutes and
 *  seconds), "1:30:00", or minutes as a bare number. Null for what isn't, or
 *  is days or more. */
export function durationOf(text: string, locale?: string): number | null {
  const plain = text
    .trim()
    .toLowerCase()
    .replace(/^half an hour$/, '30 min')
    .replace(/^(?:an? hour and a half)$/, '90 min');
  const clock = /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$/.exec(plain);
  if (clock) {
    const [hours, minutes, seconds] = clock.slice(1).map((n) => Number(n ?? 0));
    return clock[1] && minutes > 59
      ? null
      : ((hours * 60 + minutes) * 60 + seconds) * 1000;
  }
  const bare = /^\d+(?:[.,]\d+)?$/.test(plain) ? `${plain} min` : plain;
  // "2h30" ends in minutes.
  const span = spanOf(
    bare.replace(/(\d\s*h)\s*(\d{1,2})$/, '$1 $2 min'),
    separatorsOf(locale),
    TIMER_UNITS,
  );
  return span && !span.days && !span.months
    ? Math.round(span.minutes * 60_000)
    : null;
}

// ---- Dates

const MONTHS = 'jan feb mar apr may jun jul aug sep oct nov dec'.split(' ');
const FULL_MONTHS =
  'january february march april may june july august september october november december'.split(
    ' ',
  );
const WEEKDAYS =
  'sunday monday tuesday wednesday thursday friday saturday'.split(' ');

function monthOf(word: string): number {
  const name = word.toLowerCase();
  if (name === 'sept') return 8;
  return Math.max(MONTHS.indexOf(name), FULL_MONTHS.indexOf(name));
}

const weekdayOf = (word: string) => {
  const name = word.toLowerCase();
  return WEEKDAYS.findIndex(
    (day) =>
      day === name ||
      day.slice(0, 3) === name ||
      (['tues', 'wednes', 'thur', 'thurs'].includes(name) &&
        day.startsWith(name)),
  );
};

/** Days that come every year, by name: month and day. */
const HOLIDAYS: Record<string, [number, number]> = {
  christmas: [11, 25],
  'christmas day': [11, 25],
  'christmas eve': [11, 24],
  'new year': [0, 1],
  "new year's": [0, 1],
  'new years': [0, 1],
  "new year's day": [0, 1],
  "new year's eve": [11, 31],
  'new years eve': [11, 31],
  halloween: [9, 31],
  "valentine's day": [1, 14],
  'valentines day': [1, 14],
};

/** Which year a date without one is in. */
export type Lean = 'next' | 'last' | 'this';

/** A date that there is: not 31 February. */
function dateAt(year: number, month: number, day: number): Day | null {
  const at = Date.UTC(year, month, day);
  const made = new Date(at);
  return made.getUTCMonth() === month && made.getUTCDate() === day ? at : null;
}

function inYear(
  month: number,
  day: number,
  today: Day,
  lean: Lean,
): Day | null {
  const year = new Date(today).getUTCFullYear();
  const step = lean === 'next' ? 1 : -1;
  // 29 February may be some years off.
  for (let tries = 0; tries < 9; tries += 1) {
    const at = dateAt(year + tries * step, month, day);
    if (at === null) {
      if (lean === 'this') return null;
      continue;
    }
    const fits =
      lean === 'this' || (lean === 'next' ? at >= today : at <= today);
    if (fits) return at;
  }
  return null;
}

/** Whether a locale writes the month before the day. */
function monthFirst(locale?: string): boolean {
  try {
    const order = new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'numeric',
    })
      .formatToParts(0)
      .map(({ type }) => type);
    return order.indexOf('month') < order.indexOf('day');
  } catch {
    return true;
  }
}

const fullYear = (text: string) =>
  text.length === 2 ? 2000 + Number(text) : Number(text);

/** The day some text names; null if it names none. */
export function dateOf(
  text: string,
  today: Day,
  locale: string | undefined,
  lean: Lean,
): Day | null {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/^the /, '');
  if (name === 'today') return today;
  if (name === 'tomorrow') return today + DAY;
  if (name === 'yesterday') return today - DAY;
  if (Object.hasOwn(HOLIDAYS, name)) {
    return inYear(...HOLIDAYS[name], today, lean === 'this' ? 'next' : lean);
  }
  const weekday = /^(?:(next|this|last|on)\s+)?([a-z]+)$/.exec(name);
  const which = weekday ? weekdayOf(weekday[2]) : -1;
  if (weekday && which >= 0) {
    const ahead = (which - new Date(today).getUTCDay() + 7) % 7;
    if (weekday[1] === 'last' || (!weekday[1] && lean === 'last')) {
      return today - ((7 - ahead) % 7 || 7) * DAY;
    }
    // The first to come; "this" may be today.
    return today + (ahead || (weekday[1] === 'this' ? 0 : 7)) * DAY;
  }
  // 25 dec, 25th of december 2026
  let match =
    /^(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?([a-z]+)\.?,?(?:\s+(\d{4}))?$/.exec(
      name,
    );
  let parts = match && { day: match[1], month: match[2], year: match[3] };
  if (!parts) {
    // dec 25, december 25th, 2026
    match = /^([a-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(\d{4}))?$/.exec(
      name,
    );
    parts = match && { day: match[2], month: match[1], year: match[3] };
  }
  if (parts) {
    const month = monthOf(parts.month);
    if (month < 0) return null;
    return parts.year
      ? dateAt(Number(parts.year), month, Number(parts.day))
      : inYear(month, Number(parts.day), today, lean);
  }
  match = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/.exec(name);
  if (match) {
    return dateAt(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  }
  match = /^(\d{1,2})([-/.])(\d{1,2})\2(\d{4}|\d{2})$/.exec(name);
  if (match) {
    const [first, second] = [Number(match[1]), Number(match[3])];
    const [month, day] = monthFirst(locale) ? [first, second] : [second, first];
    return dateAt(fullYear(match[4]), month - 1, day);
  }
  return null;
}

// ---- Questions

/** The answer to a question of times or dates. */
export function readTime(
  input: string,
  locale: string | undefined,
  { now, timeZone }: Moment,
  /** How numbers are written, where that isn't as the locale has it. */
  numbers: NumberStyle = { ...separatorsOf(locale), locale },
): CalcOutcome | null {
  const text = input
    .trim()
    .replace(/^(?:what(?:'s|’s| is)|whats)\s+(?:the\s+)?/i, '')
    .replace(/[−–—]/g, '-')
    .replace(/\s*(?:→|->)\s*/g, ' to ')
    .replace(/\s+/g, ' ');
  return (
    readSpans(text, numbers) ??
    readClock(text, locale, now, timeZone, numbers) ??
    readDates(text, locale, now, timeZone, numbers)
  );
}

/** 3h 20m + 45m */
function readSpans(text: string, separators: Separators): CalcOutcome | null {
  const sum = readSpanSum(plainNumbers(text, separators));
  if (!sum) return null;
  return answer(
    writeSpan(sum, separators.decimal),
    sum.expression.replace(/\./g, separators.decimal),
  );
}

const OPERATOR = /^ ?(\+|-|plus|minus|less|and) ?/i;

/** What a break is called, which says nothing of how long it is. */
const BREAK = / (?:for )?(?:an? )?(?:unpaid )?(?:lunch break|lunch|breaks?)$/i;

/**
 * Hours worked: "9am to 5:30pm minus 45 min", "9am to 12pm and 1pm to 5pm",
 * "9am to 5pm in hours". Times of day with lengths of time added or taken
 * away, the first of them a start and an end.
 */
function readHours(
  text: string,
  locale: string | undefined,
  numbers: NumberStyle,
): CalcOutcome | null {
  const range = new RegExp(
    `^(?:from )?${TIME} ?(?:to|-|until|till) ?${TIME}`,
    'i',
  );
  const wanted =
    / (?:in|as|to) (?:(decimal(?: hours)?|hours|hrs?|h)|minutes|mins?)$/i.exec(
      text,
    );
  let rest = wanted ? text.slice(0, wanted.index) : text;
  let total = 0;
  let said = '';
  for (let sign = 1, first = true; rest; first = false) {
    const between = range.exec(rest);
    if (between) {
      const [from, to] = [timeOf(between[1]), timeOf(between[2])];
      if (from === null || to === null) return null;
      total += sign * ((to - from + 1440) % 1440);
      said += `${writeTime(from * 60_000, locale)} → ${writeTime(to * 60_000, locale)}`;
      rest = rest.slice(between[0].length);
    } else {
      // A length of time, up to the next sign. Never first: hours worked
      // start at some time.
      const length = /^(.+?)(?= ?(?:[+-]|plus\b|minus\b|less\b)|$)/i.exec(rest);
      const span =
        first || !length
          ? null
          : spanOf(
              // "a 45 min lunch": the "a" is the break's.
              length[1].replace(BREAK, '').replace(/^an? (?=\d)/i, ''),
              numbers,
              TIMER_UNITS,
            );
      if (!length || !span || !span.minutes || span.days || span.months) {
        return null;
      }
      total += sign * span.minutes;
      said += span.text;
      rest = rest.slice(length[0].length);
    }
    if (!rest) break;
    const operator = OPERATOR.exec(rest);
    if (!operator) return null;
    sign = /^(?:\+|plus|and)$/i.test(operator[1]) ? 1 : -1;
    said += sign < 0 ? ' − ' : ' + ';
    rest = rest.slice(operator[0].length);
    // A sign with nothing after it.
    if (!rest) return null;
  }
  // A start and an end alone are answered above, unless a unit is asked for.
  if (total < 0 || !(wanted || / [−+] /.test(said))) return null;
  const minutes = Math.round(total);
  if (!wanted) return answer(writeMinutes(minutes), said);
  const [value, unit] = wanted[1] ? [total / 60, 'h'] : [minutes, 'min'];
  const write = (useGrouping: boolean) =>
    `${writeNumber(value, numbers, { maximumFractionDigits: 2, useGrouping })} ${unit}`;
  return {
    result: write(true),
    copy: write(false),
    expression: `${said} → ${unit}`,
  };
}

const answer = (result: string, expression: string): CalcOutcome => ({
  result,
  copy: result,
  expression,
});

function readClock(
  text: string,
  locale: string | undefined,
  now: number,
  timeZone: string,
  numbers: NumberStyle,
): CalcOutcome | null {
  const home: Place = { name: 'here', timeZone };
  const find = (name: string | undefined): Place | null =>
    name === undefined || /^(?:here|local|local time|my time)$/i.test(name)
      ? home
      : placeOf(name.replace(/ time$/i, ''));
  const minute = (at: number) => Math.floor(at / 60_000) * 60_000;

  // time in tokyo; now in tokyo; tokyo time
  let match =
    /^(?:current )?(?:time|what time is it|now) (?:right now )?in (.+)$/i.exec(
      text,
    ) ??
    /^what time is it in (.+)$/i.exec(text) ??
    /^(.+?) time(?: now)?$/i.exec(text);
  const there = match && find(match[1]);
  if (there && there !== home) {
    const local = wallTime(now, timeZone);
    const wall = minute(wallTime(now, there.timeZone));
    return answer(
      writeTime(wall, locale) + dayShift(dayOf(wall) - dayOf(local)),
      `now in ${there.name}`,
    );
  }

  // time difference between london and tokyo
  match = /^time difference (?:between |from )?(.+?) (?:and|to) (.+)$/i.exec(
    text,
  );
  if (match) {
    const [from, to] = [find(match[1]), find(match[2])];
    if (!from || !to) return null;
    const minutes = Math.round(
      (wallTime(now, to.timeZone) - wallTime(now, from.timeZone)) / 60_000,
    );
    const sign = minutes < 0 ? '−' : '+';
    return answer(
      minutes === 0 ? '0 h' : sign + writeMinutes(Math.abs(minutes)),
      `${from.name} → ${to.name}`,
    );
  }

  // 9am to 5:30pm
  match = new RegExp(
    `^(?:from )?${TIME} ?(?:to|-|until|till) ?${TIME}$`,
    'i',
  ).exec(text);
  if (match) {
    const [from, to] = [timeOf(match[1]), timeOf(match[2])];
    if (from === null || to === null) return null;
    return answer(
      writeMinutes((to - from + 1440) % 1440),
      `${writeTime(from * 60_000, locale)} → ${writeTime(to * 60_000, locale)}`,
    );
  }

  const hours = readHours(text, locale, numbers);
  if (hours) return hours;

  const local = wallTime(now, timeZone);
  // 5pm + 90 min
  match = new RegExp(`^${TIME} ?([+-]|plus|minus) ?(.+)$`, 'i').exec(text);
  const span = match && spanOf(match[3], numbers);
  if (match && span) {
    const time = /^now$/i.test(match[1])
      ? minute(local) - dayOf(local)
      : (timeOf(match[1]) ?? -1) * 60_000;
    if (time < 0 || !span.minutes || span.days || span.months) return null;
    const sign = /^(?:-|minus)$/i.test(match[2]) ? -1 : 1;
    const wall = time + sign * span.minutes * 60_000;
    return answer(
      writeTime(wall, locale) + dayShift(dayOf(wall)),
      `${writeTime(time, locale)} ${sign < 0 ? '−' : '+'} ${span.text}`,
    );
  }

  // 5pm london in sf; 5pm in sf; 5pm london
  match = new RegExp(`^${TIME}(?: (?:in )?(.+?))? (?:in|to) (.+)$`, 'i').exec(
    text,
  );
  let [time, from, to] = match
    ? [match[1], find(match[2]), find(match[3])]
    : [undefined, null, null];
  if (!from || !to) {
    const only = new RegExp(`^${TIME} (.+)$`, 'i').exec(text);
    const first = new RegExp(`^(.+?) ${TIME}(?: (?:in|to) (.+))?$`, 'i').exec(
      text,
    );
    if (only && find(only[2]))
      [time, from, to] = [only[1], find(only[2]), home];
    else if (first)
      [time, from, to] = [first[2], find(first[1]), find(first[3])];
  }
  if (!time || !from || !to || from === to) return null;
  let at = now;
  if (!/^now$/i.test(time)) {
    const minutes = timeOf(time);
    if (minutes === null) return null;
    // Today, where it's said to be.
    const today = dayOf(wallTime(now, from.timeZone));
    at = momentOf(today + minutes * 60_000, from.timeZone);
  }
  const before = minute(wallTime(at, from.timeZone));
  const after = minute(wallTime(at, to.timeZone));
  return answer(
    writeTime(after, locale) + dayShift(dayOf(after) - dayOf(before)),
    `${writeTime(before, locale)} ${from.name} → ${to.name}`,
  );
}

const dayShift = (difference: number) => {
  const days = Math.round(difference / DAY);
  if (days === 0) return '';
  if (days === 1) return ' (next day)';
  if (days === -1) return ' (day before)';
  return ` (${days > 0 ? '+' : '−'}${Math.abs(days)} days)`;
};

function writeMinutes(minutes: number): string {
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours === 0) return `${rest} min`;
  return rest === 0 ? `${hours} h` : `${hours} h ${rest} min`;
}

function readDates(
  text: string,
  locale: string | undefined,
  now: number,
  timeZone: string,
  numbers: Separators,
): CalcOutcome | null {
  const local = wallTime(now, timeZone);
  const today = dayOf(local);
  const date = (name: string, lean: Lean = 'this') =>
    dateOf(name, today, locale, lean);
  const between = (from: Day, to: Day, inWeeks: boolean) => {
    const days = Math.round((to - from) / DAY);
    const weeks = Math.floor(Math.abs(days) / 7);
    const rest = Math.abs(days) % 7;
    const result = !inWeeks
      ? count(days, 'day')
      : (days < 0 ? '−' : '') +
        [
          weeks || !rest ? count(weeks, 'week') : '',
          rest ? count(rest, 'day') : '',
        ]
          .filter(Boolean)
          .join(' ');
    return answer(
      result,
      `${shortDay(from, locale)} → ${shortDay(to, locale)}`,
    );
  };
  /** A day, or a time, some way from another. */
  const moved = (base: string, span: Span, sign: number) => {
    const from = /^now$/i.test(base) ? today : date(base);
    if (from === null) return null;
    const said = `${sign < 0 ? '−' : '+'} ${span.text}`;
    if (span.minutes) {
      // Hours from now is a time of day.
      if (!/^now$/i.test(base) || span.days || span.months) return null;
      const start = Math.floor(local / 60_000) * 60_000;
      const wall = start + sign * span.minutes * 60_000;
      return answer(
        writeTime(wall, locale) + dayShift(dayOf(wall) - today),
        `${writeTime(start, locale)} ${said}`,
      );
    }
    const day = addMonths(from, sign * span.months) + sign * span.days * DAY;
    return Math.abs(day) < 8.64e15
      ? answer(writeDay(day, locale), `${shortDay(from, locale)} ${said}`)
      : null;
  };

  // days until 25 dec; weeks since 1 jan
  let match =
    /^(?:how many |number of )?(days|weeks|how long)(?: is it| are there)? (until|till|til|to|since|from) (.+)$/i.exec(
      text,
    );
  if (match && !/ (?:to|until|till) /i.test(match[3])) {
    const past = /^since$/i.test(match[2]);
    const day = date(match[3], past ? 'last' : 'next');
    if (day === null) return null;
    const weeks = /^weeks$/i.test(match[1]);
    return past ? between(day, today, weeks) : between(today, day, weeks);
  }

  // days between 25 dec and 5 jan
  match =
    /^(?:how many |number of )?(days|weeks) (?:between|from) (.+?) (?:and|to|until|till) (.+)$/i.exec(
      text,
    );
  if (match) {
    const from = date(match[2]);
    let to = date(match[3]);
    if (from === null || to === null) return null;
    // Into next year, unless a year says otherwise.
    if (to < from && !/\d{4}/.test(match[3])) to = addMonths(to, 12);
    return between(from, to, /^weeks$/i.test(match[1]));
  }

  // what day is 25 dec
  match =
    /^(?:what )?(?:day|weekday)(?: of the week)? (?:is|was|of) (.+)$/i.exec(
      text,
    );
  if (match) {
    const day = date(match[1]);
    return day === null
      ? null
      : answer(writeDay(day, locale), shortDay(day, locale));
  }

  // in 3 weeks; 3 weeks ago; 3 weeks from today; 2 days before christmas
  match = /^in (.+)$/i.exec(text) ?? /^(.+) ago$/i.exec(text);
  if (match) {
    const span = spanOf(match[1], numbers);
    const sign = / ago$/i.test(text) ? -1 : 1;
    return span && moved(span.minutes ? 'now' : 'today', span, sign);
  }
  match = /^(.+?) (from|after|before) (.+)$/i.exec(text);
  const away = match && spanOf(match[1], numbers);
  if (match && away) {
    return moved(match[3], away, /^before$/i.test(match[2]) ? -1 : 1);
  }

  // today + 3 weeks; 25 dec - 10 days; 25 dec - today
  match = /^(.+?) ?(\+| - |plus|minus) ?(.+)$/i.exec(text);
  if (match) {
    const sign = /^(?:-|minus)$/i.test(match[2].trim()) ? -1 : 1;
    const span = spanOf(match[3], numbers);
    if (span) return moved(match[1], span, sign);
    const [to, from] = [date(match[1]), date(match[3])];
    return sign < 0 && to !== null && from !== null
      ? between(from, to, false)
      : null;
  }

  // next fri
  if (/^(?:next|this|last) [a-z]+$/i.test(text)) {
    const day = date(text);
    if (day === null) return null;
    const away = Math.round((day - today) / DAY);
    return answer(
      writeDay(day, locale),
      away === 0
        ? 'today'
        : away > 0
          ? `in ${count(away, 'day')}`
          : `${count(-away, 'day')} ago`,
    );
  }
  return null;
}
