// Text and dates typed onto a PDF's pages: the sizes offered, how tall a
// text's box is, and a date as the Mac writes it, in the styles offered.
//
// What is typed is written into the file in Noto Sans, which has Latin,
// Greek and Cyrillic letters; a date is only ever written in letters it
// has, so a date can always be saved, whatever language the Mac is in.
//
// No Electron, Node, React or engine imports, so the page and the unit
// tests load it.

import { type TextColour, isTextColour } from './jobs';

/** The sizes text can be chosen in, in points. */
export const TEXT_SIZES_OFFERED = [
  8, 9, 10, 11, 12, 14, 16, 18, 20, 24, 28, 32, 36,
] as const;

/** The smallest and largest of them. */
export const OFFERED = { min: 8, max: 36 } as const;

/** The space between lines of text, as a share of its size: as the screen
 *  lays them out, and the file writes them. */
export const LINE_HEIGHT = 1.2;

/** How wide a text with nothing typed yet is, as a share of its size: room
 *  for a word, so there is something to see and click. */
export const EMPTY_WIDTH = 4;

/** Room after the last letter, as a share of the size, for the caret. */
const CARET_ROOM = 0.15;

/** What new text is made as, and kept with the tab. */
export interface TextChoice {
  size: number;
  colour: TextColour;
}

export const DEFAULT_CHOICE: TextChoice = { size: 12, colour: 'black' };

/** A size made one of those offered: the nearest. */
export function offeredSize(size: number): number {
  if (!Number.isFinite(size)) return DEFAULT_CHOICE.size;
  let best: number = TEXT_SIZES_OFFERED[0];
  for (const each of TEXT_SIZES_OFFERED) {
    if (Math.abs(each - size) < Math.abs(best - size)) best = each;
  }
  return best;
}

/** The choice kept with a tab, read back: anything else is the default. */
export function readChoice(raw: unknown): TextChoice {
  if (typeof raw !== 'object' || raw === null) return DEFAULT_CHOICE;
  const { size, colour } = raw as Record<string, unknown>;
  return {
    size: typeof size === 'number' ? offeredSize(size) : DEFAULT_CHOICE.size,
    colour: isTextColour(colour) ? colour : DEFAULT_CHOICE.colour,
  };
}

/** A text's lines, as the screen and the file split them. */
export const linesOf = (text: string) => text.split(/\r\n|\r|\n/);

/** How tall a text's box is, in points: a line for each, as laid out. */
export const textHeight = (text: string, size: number) =>
  linesOf(text).length * LINE_HEIGHT * size;

/**
 * How wide a text's box is, in points, given how wide its longest line
 * measures at its size: with room for the caret, and never narrower than
 * an empty one while nothing is typed.
 */
export function textWidth(measured: number, text: string, size: number) {
  const width = Number.isFinite(measured) && measured > 0 ? measured : 0;
  if (text.trim() === '') return Math.max(width, EMPTY_WIDTH * size);
  return width + CARET_ROOM * size;
}

/** Whether a text has anything to write: only spaces and lines don't. */
export const isBlank = (text: string) => text.trim() === '';

// Dates.

/** How a date is written: the Mac's own short, medium and long styles,
 *  and year-month-day, which reads the same everywhere. */
export type DateStyle = 'short' | 'medium' | 'long' | 'iso';

export const DATE_STYLES: readonly DateStyle[] = [
  'short',
  'medium',
  'long',
  'iso',
];

/** A date placed on a page: which day (year-month-day) and in which
 *  style, so it can be changed and written again. */
export interface DateMark {
  day: string;
  style: DateStyle;
}

/** The style a date is first written in: a month by its name can't be
 *  read the wrong way round. */
export const DEFAULT_DATE_STYLE: DateStyle = 'medium';

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Whether a value is a real day written as year-month-day. */
export function isDay(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const found = DAY.exec(value);
  if (!found) return false;
  const [, y, m, d] = found.map(Number);
  if (y < 1 || m < 1 || m > 12 || d < 1) return false;
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCFullYear(y);
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export const isDateStyle = (value: unknown): value is DateStyle =>
  DATE_STYLES.includes(value as DateStyle);

/** A date mark read back from a tab: null if it isn't one. */
export function readDateMark(raw: unknown): DateMark | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const { day, style } = raw as Record<string, unknown>;
  return isDay(day) && isDateStyle(style) ? { day, style } : null;
}

const two = (n: number) => String(n).padStart(2, '0');

/** The day `date` falls on where the Mac is, as year-month-day. */
export const dayOf = (date: Date) =>
  `${String(date.getFullYear()).padStart(4, '0')}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;

/** Marks that only set which way text runs: unseen, and in no face. */
const DIRECTION_MARKS = /[؜‎‏‪-‮⁦-⁩]/gu;

/**
 * Whether every letter is one the face text is written in has: Latin
 * (with Vietnamese), Greek, Cyrillic, and the usual spaces and punctuation.
 * Near enough to choose how a date is written; the job itself still
 * refuses, by name, any letter it can't write.
 */
export function writable(text: string): boolean {
  for (const letter of text) {
    const code = letter.codePointAt(0)!;
    const ok =
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0xa0 && code <= 0x36f) ||
      (code >= 0x370 && code <= 0x52f) ||
      (code >= 0x1e00 && code <= 0x1fff) ||
      (code >= 0x2000 && code <= 0x206f) ||
      (code >= 0x20a0 && code <= 0x20cf);
    if (!ok) return false;
  }
  return true;
}

/** A locale as main gives it, made one this page can use; null if not. */
export function usableLocale(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64) {
    return null;
  }
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const [canonical] = Intl.getCanonicalLocales(raw.replace(/_/g, '-'));
    return canonical &&
      Intl.DateTimeFormat.supportedLocalesOf(canonical).length > 0
      ? canonical
      : null;
  } catch {
    return null;
  }
}

/** A day written in a style by a locale's rules, or null if it can't be. */
function written(
  day: Date,
  style: Exclude<DateStyle, 'iso'>,
  locale: string | undefined,
  latin: boolean,
): string | null {
  try {
    const text = new Intl.DateTimeFormat(locale, {
      dateStyle: style,
      timeZone: 'UTC',
      ...(latin && { numberingSystem: 'latn' }),
    }).format(day);
    return text.replace(DIRECTION_MARKS, '').trim();
  } catch {
    return null;
  }
}

/**
 * A day, year-month-day, as the Mac writes it in `style` for `locale`
 * (the page's own when it isn't given). Where that needs letters the face
 * doesn't have, the same with Western digits, and failing that
 * year-month-day, so a date can always be saved.
 */
export function formatDay(
  day: string,
  style: DateStyle,
  locale?: string,
): string {
  if (!isDay(day) || style === 'iso') return day;
  const [y, m, d] = day.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  date.setUTCFullYear(y);
  for (const latin of [false, true]) {
    const text = written(date, style, locale, latin);
    if (text && writable(text)) return text;
  }
  return day;
}
