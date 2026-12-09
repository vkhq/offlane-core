// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's history and statistics: what was said, page by page, and
// how many words were spoken each day. The launcher's service
// (src/launcher/features/speakHistory.ts) keeps them; these are its rules,
// and the shapes its methods answer with.
//
// What was said is the person's own words, so it is kept only while they
// want it kept, and goes whole when they turn it off. How many words were
// spoken each day says nothing of what they were, and is kept apart, until
// the person clears it.
//
// No Electron, Node or React imports, so the core, the app's pages and the
// unit tests all load it.
import { DAY, type Day, wallTime } from './clock';

/** One thing said and typed. */
export interface SpokenEntry {
  /** Its number: a later one always has a higher number. */
  id: number;
  text: string;
  /** The app it was typed in, if known. */
  app: { bundleId: string; name: string } | null;
  /** When the key went down, in milliseconds since 1970. */
  at: number;
  /** How long the person spoke. */
  ms: number;
  words: number;
  /** The engine that wrote it: "macOS", "Whisper Base". */
  engine: string;
}

/** A page of the history, the newest first. */
export interface SpokenPage {
  entries: SpokenEntry[];
  /** Whether older ones are left: ask again with `before` set to the last
   *  entry's id. */
  more: boolean;
}

/** One day's speaking. */
export interface SpeakDay {
  /** The day, as the UTC midnight that starts it in the person's time
   *  zone. */
  day: Day;
  words: number;
  /** How many times something was said and typed. */
  goes: number;
  /** How long the person spoke, in all. */
  ms: number;
}

/** Words, goes and time spoken over a stretch of days. */
export interface SpeakTotal {
  words: number;
  goes: number;
  ms: number;
}

/** What Settings shows of how much was spoken. */
export interface SpeakStats {
  today: SpeakTotal;
  /** Today and the six days before. */
  week: SpeakTotal;
  all: SpeakTotal;
  /** Words each day, the oldest first and today last, a day with none
   *  included: SPEAK_DAYS_SHOWN of them. */
  days: { day: Day; words: number }[];
  /** Words a minute over all that was spoken; null before anything was. */
  perMinute: number | null;
}

/** An entry's history page holds this many unless asked for fewer. */
export const SPOKEN_PAGE = 20;
/** And never more than this: a page with each entry as long as one may be
 *  stays under what one answer may hold. */
export const SPOKEN_PAGE_MAX = 25;
/** The most kept: older ones go as new ones come. */
export const SPOKEN_MOST = 10_000;
/** The most of one thing said that is kept, in characters. Five minutes of
 *  fast speech is well under it. */
export const SPOKEN_TEXT_MAX = 10_000;
/** The longest search. */
export const SPOKEN_QUERY_MAX = 200;
/** How many days the statistics show word by word. */
export const SPEAK_DAYS_SHOWN = 30;

/** Whether `value` can be an entry's id. */
export const isSpokenId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** How many words `text` has. Languages written without spaces count each
 *  word as the system finds them, not each character. */
export function countWords(text: string): number {
  let words = 0;
  const segments = new Intl.Segmenter(undefined, { granularity: 'word' });
  for (const segment of segments.segment(text)) {
    if (segment.isWordLike) words += 1;
  }
  return words;
}

/** The text kept of what was said: cut at SPOKEN_TEXT_MAX, between two
 *  characters, never inside one. */
export function keptText(text: string): string {
  if (text.length <= SPOKEN_TEXT_MAX) return text;
  let end = SPOKEN_TEXT_MAX;
  // A high surrogate left at the end would be half a character.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

/** The day `at` falls on in `timeZone`. */
export function speakDayOf(at: number, timeZone: string): Day {
  return Math.floor(wallTime(at, timeZone) / DAY) * DAY;
}

const noTotal = (): SpeakTotal => ({ words: 0, goes: 0, ms: 0 });

/** The statistics, from each day's speaking, on day `today`. Days after
 *  today (a clock put back) count only in all. */
export function speakStats(days: readonly SpeakDay[], today: Day): SpeakStats {
  const totals = { today: noTotal(), week: noTotal(), all: noTotal() };
  const words = new Map<Day, number>();
  for (const day of days) {
    const ago = Math.round((today - day.day) / DAY);
    const into = [totals.all];
    if (ago >= 0 && ago < 7) into.push(totals.week);
    if (ago === 0) into.push(totals.today);
    for (const total of into) {
      total.words += day.words;
      total.goes += day.goes;
      total.ms += day.ms;
    }
    words.set(day.day, (words.get(day.day) ?? 0) + day.words);
  }
  const shown: SpeakStats['days'] = [];
  for (let back = SPEAK_DAYS_SHOWN - 1; back >= 0; back -= 1) {
    const day = today - back * DAY;
    shown.push({ day, words: words.get(day) ?? 0 });
  }
  const minutes = totals.all.ms / 60_000;
  return {
    ...totals,
    days: shown,
    // Less than a second spoken says nothing of a pace.
    perMinute:
      totals.all.ms >= 1000 ? Math.round(totals.all.words / minutes) : null,
  };
}
