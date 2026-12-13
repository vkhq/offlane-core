// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add: one typed line that becomes a reminder, an event or a note.
// "call Priya tomorrow 4pm" is a reminder, "lunch with Sam friday 1pm 45m"
// an event, and "idea: shorter intro" a note. The line is read all three
// ways at once, so a face can show what each would be while the person
// types and switch between them; which one is meant is guessed, unless the
// line starts by saying ("todo:", "event:", "note:").
//
// Days and times are read as an event's are (./sentence.ts), in the Mac's
// own time zone. A reminder also takes a list ("#shopping") and a repeat
// ("every monday", "every 2 weeks", "daily"). An event can't be made from
// a line that says no day or time; a reminder and a note always can.
//
// Pure: no Electron, Node or React here.
import { DAY, momentOf, wallTime } from '../launcher/clock';
import { cleanText } from './events';
import { NEW_EVENT, readEventSentence, type SentenceContext } from './sentence';
import type { ReminderDue, ReminderRepeat, RepeatUnit } from './reminders';
import {
  AGENDA_LIMITS,
  dayText,
  type EventDraft,
  type EventWhen,
  wallOfDay,
} from './types';

/** What a line can become. */
export type QuickAddKind = 'reminder' | 'event' | 'note';

export const QUICK_ADD_KINDS: readonly QuickAddKind[] = [
  'reminder',
  'event',
  'note',
];

/** What the person chose it to become: one of those, or what is guessed. */
export type QuickAddChoice = QuickAddKind | 'auto';

export const QUICK_ADD_CHOICES: readonly QuickAddChoice[] = [
  'auto',
  ...QUICK_ADD_KINDS,
];

export const isQuickAddChoice = (value: unknown): value is QuickAddChoice =>
  QUICK_ADD_CHOICES.includes(value as QuickAddChoice);

/** The longest line, as for an event's sentence. */
export const MAX_QUICK_ADD = AGENDA_LIMITS.sentence;

/** What a reminder with no words is called. */
export const NEW_REMINDER = 'New Reminder';
/** The longest title a note is given from its text. */
export const MAX_NOTE_TITLE = 80;

/** A reminder read from a line, before it is added. */
export interface ReminderDraft {
  title: string;
  due: ReminderDue | null;
  repeat: ReminderRepeat | null;
  /** The list typed after a #, as typed; null for the one macOS adds new
   *  reminders to. Which list it is is found as it is added. */
  list: string | null;
}

/** A note read from a line: its text, and a title from its start. */
export interface NoteDraft {
  title: string;
  text: string;
}

/** A line read all three ways. */
export interface QuickAddReading {
  /** What the line most likely is. */
  guess: QuickAddKind;
  /** The line said what it is, with a word before a colon: no guess. */
  said: boolean;
  reminder: ReminderDraft;
  /** Null where the line says no day or time. */
  event: EventDraft | null;
  /** What the event is read from: the line without its first word, if
   *  that said what it is, and without a list. The Agenda reads it again
   *  as it adds the event. */
  eventText: string;
  note: NoteDraft;
}

/** The kind a reading becomes, for a choice. */
export const kindOf = (
  reading: Pick<QuickAddReading, 'guess'>,
  choice: QuickAddChoice,
): QuickAddKind => (choice === 'auto' ? reading.guess : choice);

/** The kind after this one, as ⇥ steps through them. */
export function nextChoice(choice: QuickAddChoice): QuickAddChoice {
  const at = QUICK_ADD_CHOICES.indexOf(choice);
  return QUICK_ADD_CHOICES[(at + 1) % QUICK_ADD_CHOICES.length];
}

// ---- Words that say what a line is

/** A first word that says what the line is, as "idea:" does. */
const SAID: readonly [RegExp, QuickAddKind][] = [
  [/^(?:note|notes|idea|thought|jot|n)\s*:\s*/i, 'note'],
  [/^(?:todo|to-do|to\s+do|task|reminder|remind|r)\s*:\s*/i, 'reminder'],
  [/^remind\s+me(?:\s+to\b)?\s*/i, 'reminder'],
  [/^(?:event|calendar|cal|e)\s*:\s*/i, 'event'],
];

/** Words that make a line with a day or time more likely an event than
 *  something to do. */
const EVENT_WORDS =
  /\b(?:meeting|meet\s+(?:with|up)|lunch|dinner|breakfast|brunch|coffee\s+with|drinks|party|appointment|appt|interview|stand-?up|flight|wedding|conference|workshop|webinar|class|lesson|dentist|doctor|haircut|concert|gig|holiday|retro|1:1|one-to-one|catch-?up)\b/i;

/** A length: "45m", "1h30", "for an hour". */
const LENGTH_SAID =
  /(?<![\w:.])\d+(?:[.,]\d+)?\s*(?:h|hrs?|hours?)(?:\s*\d{1,2}\s*(?:m|mins?|minutes?)?)?(?![\w:])|(?<![\w:.])\d+\s*(?:m|mins?|minutes?)(?![\w:])|\bfor\s+(?:an?\s+hour|half\s+an\s+hour)\b/i;

/** Two times: "1-2pm", "9:30 to 10". */
const RANGE_SAID =
  /(?<![\w:/.-])\d{1,2}(?::[0-5]\d)?\s*(?:[ap]\.?m\.?)?\s*(?:-|\bto\b|\buntil\b|\btill\b)\s*\d{1,2}(?::[0-5]\d)?\s*(?:[ap]\.?m\.?)?(?![\w:/.-])/i;

const ALL_DAY_SAID = /\ball[\s-]day\b/i;

/** A place after an @: not "@ 9am", which is a time. */
const PLACE_SAID = /(?:^|\s)@\s*[^\s\d]/;

/** Whether a line has what only an event has. */
function soundsLikeEvent(text: string): boolean {
  if (EVENT_WORDS.test(text) || ALL_DAY_SAID.test(text)) return true;
  if (PLACE_SAID.test(text) || LENGTH_SAID.test(text)) return true;
  const range = RANGE_SAID.exec(text);
  // Two numbers are a range of times only where one of them is clearly a
  // time.
  return range !== null && /[ap]\.?m|:/i.test(range[0]);
}

// ---- Lists

/** "#shopping", "#home-jobs": a list, by a name that starts with a letter. */
const LIST_TAG = /(?:^|\s)#(\p{L}[\p{L}\p{N}_-]{0,63})(?=$|\s|[,.;!?])/u;

/** A list's name as it is compared: without case, with spaces, hyphens and
 *  underscores alike. */
export const listKey = (name: string) =>
  name
    .normalize('NFKC')
    .toLocaleLowerCase('en')
    .replace(/[\s_-]+/g, ' ')
    .trim();

/** The list with a name, by id: one called exactly that, without case
 *  or spacing; failing that, the only one whose name starts with it. */
export function findList(
  lists: readonly { id: string; title: string; writable: boolean }[],
  name: string,
): string | null {
  const wanted = listKey(name);
  if (wanted === '') return null;
  const exact = lists.filter((list) => listKey(list.title) === wanted);
  if (exact.length > 0) return (exact.find((l) => l.writable) ?? exact[0]).id;
  const starts = lists.filter((list) => listKey(list.title).startsWith(wanted));
  return starts.length === 1 ? starts[0].id : null;
}

// ---- Repeats

const WEEKDAY_WORDS: readonly [RegExp, number][] = [
  [/^sun(?:day)?s?$/, 0],
  [/^mon(?:day)?s?$/, 1],
  [/^tue(?:s|sday)?s?$/, 2],
  [/^wed(?:s|nesday)?s?$/, 3],
  [/^thu(?:r|rs|rsday)?s?$/, 4],
  [/^fri(?:day)?s?$/, 5],
  [/^sat(?:urday)?s?$/, 6],
];

const DAY_WORD = String.raw`(?:sun(?:day)?|mon(?:day)?|tue(?:s|sday)?|wed(?:s|nesday)?|thu(?:r|rs|rsday)?|fri(?:day)?|sat(?:urday)?)s?`;
/** "mondays": a day said as many, as in "on mondays". */
const PLURAL_DAY = `${DAY_WORD.replace(/s\?$/, '')}s`;
const DAY_LIST = String.raw`${DAY_WORD}(?:\s*(?:,|&|\+|\band\b)\s*(?:and\s+)?${DAY_WORD})*`;

const weekdayOf = (word: string) =>
  WEEKDAY_WORDS.find(([pattern]) => pattern.test(word.toLowerCase()))?.[1] ??
  -1;

const COUNTS: Record<string, number> = {
  other: 2,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
};

const countOf = (word: string) =>
  COUNTS[word.toLowerCase()] ?? Number.parseInt(word, 10);

const UNIT_WORDS: Record<string, RepeatUnit> = {
  day: 'day',
  night: 'day',
  morning: 'day',
  evening: 'day',
  week: 'week',
  month: 'month',
  year: 'year',
};

/** The ways a repeat is said, the most particular first, each with what
 *  it means. */
const REPEATS: readonly [RegExp, (match: RegExpExecArray) => ReminderRepeat][] =
  [
    [
      new RegExp(
        String.raw`\b(?:every|each)\s+(other\s+)?(${DAY_LIST})\b`,
        'i',
      ),
      (match) => ({
        unit: 'week',
        interval: match[1] ? 2 : 1,
        weekdays: weekdaysIn(match[2]),
      }),
    ],
    [
      /\b(?:every|each|on)\s+weekdays?\b|\bweekdays\b/i,
      () => ({ unit: 'week', interval: 1, weekdays: [1, 2, 3, 4, 5] }),
    ],
    [
      /\b(?:every|each|on)\s+weekends?\b|\bweekends\b/i,
      () => ({ unit: 'week', interval: 1, weekdays: [0, 6] }),
    ],
    [
      new RegExp(
        String.raw`\bon\s+(${PLURAL_DAY}(?:\s*(?:,|&|\band\b)\s*${PLURAL_DAY})*)\b`,
        'i',
      ),
      (match) => ({
        unit: 'week',
        interval: 1,
        weekdays: weekdaysIn(match[1]),
      }),
    ],
    [
      /\b(?:every|each)\s+(other|\d{1,2}|two|three|four|five|six)\s+(day|week|month|year)s?\b/i,
      (match) => ({
        unit: UNIT_WORDS[match[2].toLowerCase()],
        interval: countOf(match[1]),
        weekdays: null,
      }),
    ],
    [
      /\b(?:every|each)\s+(day|night|morning|evening|week|month|year)\b/i,
      (match) => ({
        unit: UNIT_WORDS[match[1].toLowerCase()],
        interval: 1,
        weekdays: null,
      }),
    ],
    [
      /\b(daily|nightly|weekly|monthly|yearly|annually|fortnightly|biweekly)\b/i,
      (match) => {
        const word = match[1].toLowerCase();
        if (word === 'fortnightly' || word === 'biweekly') {
          return { unit: 'week', interval: 2, weekdays: null };
        }
        const unit: RepeatUnit =
          word === 'daily' || word === 'nightly'
            ? 'day'
            : word === 'weekly'
              ? 'week'
              : word === 'monthly'
                ? 'month'
                : 'year';
        return { unit, interval: 1, weekdays: null };
      },
    ],
  ];

function weekdaysIn(text: string): number[] {
  const days = new Set<number>();
  for (const word of text.split(/[\s,&+]+/)) {
    const day = weekdayOf(word);
    if (day >= 0) days.add(day);
  }
  return [...days].sort((a, b) => a - b);
}

/** The repeat a line says, and the line without it. */
function takeRepeat(
  text: string,
): { repeat: ReminderRepeat; rest: string } | null {
  for (const [pattern, meaning] of REPEATS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const repeat = meaning(match);
    if (repeat.interval < 1 || repeat.interval > 99) continue;
    if (repeat.weekdays !== null && repeat.weekdays.length === 0) continue;
    const end = match.index + match[0].length;
    return {
      repeat,
      rest: `${text.slice(0, match.index)} ${text.slice(end)}`,
    };
  }
  return null;
}

// ---- Reading

/** Text on one line, with its spaces run together and no joining words or
 *  marks left at either end. */
function tidy(text: string): string {
  return text
    .replace(/\s+/g, ' ')
    .replace(/^[\s,;:-]+|[\s,;:-]+$/g, '')
    .replace(/^(?:on|at|for|by|and)\s+/i, '')
    .replace(/\s+(?:on|at|for|by|and)$/i, '')
    .trim();
}

/** A note's title: its start, up to a word near the longest a title is. */
function noteTitle(text: string): string {
  const characters = Array.from(text);
  if (characters.length <= MAX_NOTE_TITLE) return text;
  const head = characters.slice(0, MAX_NOTE_TITLE - 1).join('');
  const space = head.lastIndexOf(' ');
  return `${(space > MAX_NOTE_TITLE / 2 ? head.slice(0, space) : head).trimEnd()}…`;
}

/** The days a weekly repeat falls on, from `today` on: the first one that
 *  is still to come at `minutes` into its day (or at all, for none). */
function firstWeekday(
  weekdays: readonly number[],
  today: number,
  nowWall: number,
  minutes: number | null,
): number {
  for (let ahead = 0; ahead < 8; ahead += 1) {
    const day = today + ahead * DAY;
    if (!weekdays.includes(new Date(day).getUTCDay())) continue;
    if (minutes !== null && day + minutes * 60_000 <= nowWall) continue;
    return day;
  }
  return today;
}

/** A reminder from a line: its list and repeat taken out, then its day and
 *  time read as an event's are. */
function readReminder(
  text: string,
  ctx: SentenceContext,
  askedTo: boolean,
): ReminderDraft {
  let rest = text;
  let list: string | null = null;
  const tag = LIST_TAG.exec(rest);
  if (tag) {
    list = tag[1];
    rest = `${rest.slice(0, tag.index)} ${rest.slice(tag.index + tag[0].length)}`;
  }
  let repeat: ReminderRepeat | null = null;
  const repeated = takeRepeat(rest);
  if (repeated) {
    ({ repeat, rest } = repeated);
  }
  const read = readEventSentence(tidy(rest), ctx);
  let title = read
    ? read.title === NEW_EVENT
      ? ''
      : read.location
        ? `${read.title} @ ${read.location}`
        : read.title
    : tidy(rest);
  // "Remind me tomorrow to call" leaves "to call".
  if (askedTo) title = title.replace(/^to\s+/i, '');
  title = tidy(title) || NEW_REMINDER;

  const nowWall = wallTime(ctx.now, ctx.timeZone);
  const today = Math.floor(nowWall / DAY) * DAY;
  let due: ReminderDue | null = null;
  if (read?.when.kind === 'timed') {
    due = { kind: 'timed', at: read.when.start };
  } else if (read?.when.kind === 'all-day') {
    due = { kind: 'day', day: read.when.day };
  }
  if (repeat?.weekdays) {
    // A weekly one is first due on the first of its days still to come, at
    // the time said.
    const at = read?.when.kind === 'timed' ? read.when.start : null;
    const wall = at === null ? null : wallTime(at, ctx.timeZone);
    const minutes = wall === null ? null : Math.round((wall % DAY) / 60_000);
    const onDay =
      due === null
        ? null
        : due.kind === 'day'
          ? wallOfDay(due.day)
          : Math.floor((wall as number) / DAY) * DAY;
    const fits =
      onDay !== null && repeat.weekdays.includes(new Date(onDay).getUTCDay());
    if (!fits) {
      const day = firstWeekday(repeat.weekdays, today, nowWall, minutes);
      due =
        minutes === null
          ? { kind: 'day', day: dayText(day) }
          : {
              kind: 'timed',
              at: momentOf(day + minutes * 60_000, ctx.timeZone),
            };
    }
  } else if (repeat && !due) {
    // Reminders repeats only one that is due: from today.
    due = { kind: 'day', day: dayText(today) };
  }
  return { title, due, repeat, list };
}

/**
 * A line read as a reminder, an event and a note, with which it most
 * likely is; null for a line with nothing in it. `ctx.now` decides what
 * "today" and "friday" mean.
 */
export function readQuickAdd(
  input: unknown,
  ctx: SentenceContext,
): QuickAddReading | null {
  if (typeof input !== 'string' || input.length > MAX_QUICK_ADD) return null;
  const line = cleanText(input, MAX_QUICK_ADD)
    .replace(/[\u2012-\u2015\u2212]/g, '-')
    .replace(/[’‘]/g, "'");
  let body = line;
  let said: QuickAddKind | null = null;
  let askedTo = false;
  for (const [pattern, kind] of SAID) {
    const match = pattern.exec(body);
    if (!match) continue;
    said = kind;
    askedTo = /^remind\s+me/i.test(match[0]);
    body = body.slice(match[0].length).trim();
    break;
  }
  if (body === '') return null;

  const reminder = readReminder(body, ctx, askedTo);
  // An event is one time, in no list: what says otherwise is left out of
  // it, rather than read as its title.
  const tag = LIST_TAG.exec(body);
  let forEvent = tag
    ? `${body.slice(0, tag.index)} ${body.slice(tag.index + tag[0].length)}`
    : body;
  forEvent = takeRepeat(forEvent)?.rest ?? forEvent;
  const eventText = tidy(forEvent);
  const event = eventText === '' ? null : readEventSentence(eventText, ctx);
  const note = { title: noteTitle(body), text: body };

  let guess: QuickAddKind = said ?? 'reminder';
  if (!said && event && !reminder.repeat && soundsLikeEvent(eventText)) {
    guess = 'event';
  }
  return { guess, said: said !== null, reminder, event, eventText, note };
}

// ---- Saying what was understood

const LONG_DAY = new Intl.DateTimeFormat('en-GB', {
  weekday: 'long',
  timeZone: 'UTC',
});
const DAY_PARTS = new Intl.DateTimeFormat('en-GB', {
  weekday: 'short',
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

/** "Fri 25 Dec", or "Sat 25 Dec 2027". */
function shortDay(day: number, withYear: boolean): string {
  const parts = Object.fromEntries(
    DAY_PARTS.formatToParts(day).map(({ type, value }) => [type, value]),
  );
  const said = `${parts.weekday} ${parts.day} ${parts.month}`;
  return withYear ? `${said} ${parts.year}` : said;
}

/** A day of the Mac's calendar, as wall ms, said near today: "Today",
 *  "Tomorrow", "Friday" within the week, else "Fri 25 Dec", with its year
 *  where that isn't this one. */
export function dayWords(day: number, today: number): string {
  const ahead = Math.round((day - today) / DAY);
  if (ahead === 0) return 'Today';
  if (ahead === 1) return 'Tomorrow';
  if (ahead === -1) return 'Yesterday';
  if (ahead > 1 && ahead < 7) return LONG_DAY.format(day);
  const sameYear =
    new Date(day).getUTCFullYear() === new Date(today).getUTCFullYear();
  return shortDay(day, !sameYear);
}

/** A time of day, as the person's locale writes it: "16:00", "4:00 pm". */
export function timeWords(
  at: number,
  timeZone: string,
  locale: string | undefined,
): string {
  try {
    return new Intl.DateTimeFormat(locale ?? 'en-GB', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
    }).format(at);
  } catch {
    return new Intl.DateTimeFormat('en-GB', {
      hour: 'numeric',
      minute: '2-digit',
      timeZone,
    }).format(at);
  }
}

/** When something is, said: "Tomorrow 16:00", "Fri 25 Dec". */
export function moment(at: number, ctx: SentenceContext): string {
  const wall = wallTime(at, ctx.timeZone);
  const today = Math.floor(wallTime(ctx.now, ctx.timeZone) / DAY) * DAY;
  const day = Math.floor(wall / DAY) * DAY;
  return `${dayWords(day, today)} ${timeWords(at, ctx.timeZone, ctx.locale)}`;
}

/** When a reminder is due, said. */
export function dueWords(due: ReminderDue, ctx: SentenceContext): string {
  if (due.kind === 'timed') return moment(due.at, ctx);
  const today = Math.floor(wallTime(ctx.now, ctx.timeZone) / DAY) * DAY;
  return dayWords(wallOfDay(due.day), today);
}

/** When an event is, said: "Fri 18 Dec 13:00–13:45", "Sun 27 Dec, All
 *  Day". */
export function whenWords(when: EventWhen, ctx: SentenceContext): string {
  const today = Math.floor(wallTime(ctx.now, ctx.timeZone) / DAY) * DAY;
  if (when.kind === 'all-day') {
    const first = dayWords(wallOfDay(when.day), today);
    return when.days > 1
      ? `${first}, ${String(when.days)} Days`
      : `${first}, All Day`;
  }
  const startDay = Math.floor(wallTime(when.start, ctx.timeZone) / DAY);
  const endDay = Math.floor(wallTime(when.end, ctx.timeZone) / DAY);
  const end =
    startDay === endDay
      ? timeWords(when.end, ctx.timeZone, ctx.locale)
      : moment(when.end, ctx);
  return `${moment(when.start, ctx)}–${end}`;
}

const DAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

const UNIT_NAMES: Record<RepeatUnit, [string, string]> = {
  day: ['Day', 'Days'],
  week: ['Week', 'Weeks'],
  month: ['Month', 'Months'],
  year: ['Year', 'Years'],
};

/** How often a reminder repeats, said: "Every Monday and Thursday",
 *  "Every Weekday", "Every 2 Weeks". */
export function repeatWords(repeat: ReminderRepeat): string {
  const { unit, interval, weekdays } = repeat;
  const every =
    interval === 1
      ? 'Every'
      : interval === 2 && weekdays
        ? 'Every Other'
        : `Every ${String(interval)}`;
  if (weekdays) {
    const key = weekdays.join(',');
    if (interval === 1 && key === '1,2,3,4,5') return 'Every Weekday';
    if (interval === 1 && key === '0,6') return 'Every Weekend';
    // Monday first, as a week is read.
    const ordered = [...weekdays].sort((a, b) => ((a + 6) % 7) - ((b + 6) % 7));
    const names = ordered.map((day) => DAY_NAMES[day]);
    const listed =
      names.length === 1
        ? names[0]
        : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
    return interval > 2 ? `${every} Weeks on ${listed}` : `${every} ${listed}`;
  }
  const [one, many] = UNIT_NAMES[unit];
  return interval === 1 ? `Every ${one}` : `${every} ${many}`;
}
