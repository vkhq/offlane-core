// SPDX-License-Identifier: GPL-3.0-or-later
// A calculation's two lines split into parts, so that a launcher can colour
// numbers, units and operators differently. The text is whatever is shown,
// read again here: nothing about it is taken on trust. No Electron, Node or
// React imports.
import { isCurrencyCode } from './currency';
import { groupSizesOf } from './nl';
import type { NumberStyle } from './numbers';
import { temperatureOf, unitOf } from './units';

/** What a part of a line is. `text` is everything that is none of the
 *  others: words, spaces, the signs between a function's values. A
 *  `connector` (to, in, as, →) joins what is worked out to the unit it is
 *  given in; only a card's parts have one, so that a row is read as before. */
export type CalcSpanKind =
  | 'number'
  | 'unit'
  | 'operator'
  | 'connector'
  | 'text';

/** A part of a line. The parts of a line, joined, are the line. */
export interface CalcSpan {
  text: string;
  kind: CalcSpanKind;
}

/** A calculation's row, for a launcher to draw. */
export interface CalcParts {
  /** The answer, in parts. */
  title: CalcSpan[];
  /** What was worked out, in parts. */
  subtitle: CalcSpan[];
  /** Colours to show beside the answer, each as hex: one for a colour, the
   *  text's and then its ground's for a contrast. */
  swatch?: string[];
  /** The calculation as a card: what was worked out beside its answer, and
   *  under each the unit's name in full where there is one. Times, dates
   *  and colours have none: their rows are their own. */
  card?: CalcCard;
}

/** A calculation drawn as a card, in two halves. */
export interface CalcCard {
  /** What was worked out: "6 ft to meter", "to" as a connector. */
  left: CalcSpan[];
  /** The answer: "1.8288 m". */
  right: CalcSpan[];
  /** The unit worked out from, in full: "Feet". */
  leftName?: string;
  /** The unit of the answer, in full: "Meters". */
  rightName?: string;
}

/** Labels that are units to people though no word the engine knows. */
const LABELS = new Set([
  'h',
  'min',
  's',
  'day',
  'days',
  'week',
  'weeks',
  'month',
  'months',
  'year',
  'years',
  'am',
  'pm',
  'px',
  'ppi',
  'rad',
  'hex',
  'rgb',
  'hsl',
  'oklch',
  'swiftui',
]);

/** Whether a word is a unit, as it is shown: "km", "m²", "km/h", "°C". */
function isUnit(word: string): boolean {
  if (word === '°') return true;
  return word.split(/[/·]/).every((part) => {
    const plain = part.replace(/[²³]$/, '');
    return (
      plain !== '' &&
      (LABELS.has(plain.toLowerCase()) ||
        // A currency, by its code in capitals as an answer writes it.
        isCurrencyCode(plain) ||
        unitOf(plain) !== undefined ||
        temperatureOf(plain) !== undefined)
    );
  });
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** One part at a time: a colour in hex, a time of day, a number, a word
 *  (with the units joined to it: "km/h"), or an operator. Numbers are read
 *  grouped as the locale writes them, so that "1,00,000" in India is one
 *  number; without a locale, in threes. */
function partsOf({ decimal, group, locale }: NumberStyle): RegExp {
  // Any kind of space groups where one does, and either apostrophe.
  const groups = /\s/u.test(group)
    ? '[ \\u00a0\\u202f]'
    : /['’]/.test(group)
      ? "['’]"
      : escape(group);
  // A point between digits is a decimal sign whatever the style: colours
  // are always written with one.
  const fraction = `(?:(?:${escape(decimal)}|\\.)\\d+)?`;
  const { primary, secondary } =
    locale === undefined ? { primary: 3, secondary: 3 } : groupSizesOf(locale);
  // Groups of the second size come only before one of the first, so that
  // "1,23" is never read as one number where twos are written; threes alone
  // ("1,234,567") are still read, as they are often typed that way.
  const grouped =
    secondary === primary
      ? `(?:${groups}\\d{${primary}}(?!\\d))*`
      : `(?:(?:${groups}\\d{${secondary}})*${groups}\\d{${primary}}(?!\\d))*`;
  const number = `\\d+${grouped}${fraction}(?:e[+-]?\\d+)?`;
  const word = "[\\p{L}°][\\p{L}°'’]*[²³]?";
  return new RegExp(
    `(#[0-9a-f]{3,8}(?![\\p{L}\\d])|\\d{1,2}:\\d{2}(?::\\d{2})?(?!\\d)|${number})` +
      `|(${word}(?:[/·]${word})*)` +
      '|([-+−×÷*/^=→%!()<>:])',
    'giuy',
  );
}

/** Words that join an amount to the unit it is wanted in. */
const CONNECTORS = new Set(['to', 'in', 'as', 'into']);

/** Whether what comes next is a unit: one word, or two run together as
 *  they are typed ("fl oz", "square meter"). */
function unitNext(rest: string): boolean {
  const [first = '', second = ''] = rest.trimStart().split(/\s+/u, 2);
  return (
    isUnit(first) || (second !== '' && unitOf(first + second) !== undefined)
  );
}

/**
 * A line of a calculation, in parts. The parts joined are the line. With
 * `connectors`, the word or arrow between an amount and the unit it is
 * wanted in is a part of its own.
 */
export function highlight(
  line: string,
  separators: NumberStyle,
  { connectors = false }: { connectors?: boolean } = {},
): CalcSpan[] {
  const spans: CalcSpan[] = [];
  const add = (text: string, kind: CalcSpanKind) => {
    const last = spans.at(-1);
    // Text runs on: a space and the word after it are one part.
    if (last && last.kind === 'text' && kind === 'text') last.text += text;
    else spans.push({ text, kind });
  };
  const part = partsOf(separators);
  /** The last part that was more than a space. */
  let before: CalcSpan | undefined;
  for (let at = 0; at < line.length; ) {
    part.lastIndex = at;
    const match = part.exec(line);
    if (!match) {
      add(line[at], 'text');
      at += 1;
      continue;
    }
    const [text, number, word] = match;
    // A unit is a known one where a unit goes: after a number or another
    // unit, or after the arrow that says what the answer is given in.
    const follows =
      before?.kind === 'number' ||
      before?.kind === 'unit' ||
      before?.kind === 'connector' ||
      before?.text === '→';
    const amount =
      before?.kind === 'number' ||
      before?.kind === 'unit' ||
      before?.text === ')';
    // "in" is inches after a number: a connector only after a unit.
    const joins =
      connectors &&
      word !== undefined &&
      CONNECTORS.has(word.toLowerCase()) &&
      (word.toLowerCase() === 'in' ? before?.kind === 'unit' : amount) &&
      unitNext(line.slice(part.lastIndex));
    const kind: CalcSpanKind =
      number !== undefined
        ? 'number'
        : connectors && text === '→'
          ? 'connector'
          : word === undefined
            ? 'operator'
            : joins
              ? 'connector'
              : follows && isUnit(word)
                ? 'unit'
                : 'text';
    add(text, kind);
    before = spans.at(-1);
    at = part.lastIndex;
  }
  return spans;
}
