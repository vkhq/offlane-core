// SPDX-License-Identifier: GPL-3.0-or-later
// The calculator's answer to what is typed, whichever part of it reads it:
// money, times and dates, colours, then sums. Sums need the maths engine, which is
// heavy and so is handed in by whoever has loaded it; the rest is answered
// without one. No Electron, Node or React imports.
import {
  type ColourAnswer,
  parseColour,
  readColour,
  writeColour,
} from './colour';
import { currencyAnswer } from './currency';
import { type CalcParts, highlight } from './highlight';
import { type Reading, readCalculation, type Separators } from './nl';
import { type NumberStyle, writeNumber } from './numbers';
import type { Rates } from './rates';
import { readTime } from './time';
import type { CalcAnswer, CalcOutcome, Moment } from './types';

/** What an answer is worked out with. */
export interface CalcContext {
  /** The Mac's Region: how dates and times of day are written. */
  locale: string | undefined;
  /** How numbers are read and written (see `numberStyle`). */
  numbers: NumberStyle;
  moment: Moment;
  /** The day's exchange rates, as the launcher's state has them. Without
   *  them no question of money is answered. */
  rates?: Rates | null;
}

/**
 * The maths engine, as the calculator needs it: the value of a reading's
 * code, as a plain number in the unit the reading asks for (`to`), or null
 * where it has no such value.
 */
export type Work = (reading: Reading) => number | null;

/** The answer to a question of money, times, dates or colours: all that
 *  needs no engine. Null for anything else, a sum included. */
export function quickAnswer(
  input: string,
  { locale, numbers, moment, rates }: CalcContext,
): CalcOutcome | ColourAnswer | null {
  // Money first: it is read only where every word of it is money, and
  // "m" beside it is a million, not minutes.
  return (
    (rates ? currencyAnswer(input, rates, numbers) : null) ??
    readTime(input, locale, moment, numbers) ??
    readColour(input)
  );
}

/** The most digits shown after the decimal sign. */
const PLACES = 4;

/** A sum's value as it is shown and as it is copied: grouped to show, never
 *  to copy, with the decimal sign chosen in both. Null for what is no
 *  number. */
export function writeAnswer(
  value: number,
  reading: Pick<Reading, 'expression' | 'to' | 'suffix'>,
  numbers: NumberStyle,
): CalcAnswer | null {
  if (!Number.isFinite(value)) return null;
  const label = reading.to?.label ?? reading.suffix ?? '';
  const end =
    label === '' || label === '°' || label === '%' ? label : ` ${label}`;
  // Fifteen digits hold a sum's last bit of error; a few are shown.
  const rounded = Number(value.toPrecision(15));
  const write = (useGrouping: boolean) =>
    writeNumber(rounded === 0 ? 0 : rounded, numbers, {
      maximumFractionDigits: PLACES,
      useGrouping,
    }) + end;
  return {
    result: write(true),
    copy: write(false),
    expression: reading.expression,
  };
}

/** The answer to a sum, worked out by the engine. Null if what is typed
 *  isn't one, does nothing ("5 km"), or has no value. */
export function sumAnswer(
  input: string,
  { numbers }: Pick<CalcContext, 'numbers'>,
  work: Work,
): CalcAnswer | null {
  const reading = readCalculation(input, numbers);
  if (!reading?.worthwhile) return null;
  const value = work(reading);
  return value === null ? null : writeAnswer(value, reading, numbers);
}

/** The calculator's answer to what is typed, if it has one. */
export function calcAnswer(
  input: string,
  context: CalcContext,
  work: Work,
): CalcOutcome | ColourAnswer | null {
  return quickAnswer(input, context) ?? sumAnswer(input, context, work);
}

/**
 * The colour an answer is, read from what would be copied: an answer that
 * is a colour is written in a format this reads back. Null for a number, a
 * time, or how two colours compare.
 */
export const colourOfAnswer = (answer: Pick<CalcAnswer, 'copy'>) =>
  parseColour(answer.copy)?.colour ?? null;

/**
 * A calculation's row for a launcher to draw: both lines in parts, and the
 * colours to show beside it. The colours are worked out again here from the
 * answer's own text, so that nothing a face hands over is drawn unchecked:
 * the colour the answer is, or the two a contrast is between.
 */
export function calcParts(
  answer: CalcAnswer,
  separators: Separators,
): CalcParts {
  const parts: CalcParts = {
    title: highlight(answer.result, separators),
    subtitle: highlight(answer.expression, separators),
  };
  const colour = colourOfAnswer(answer);
  if (colour) return { ...parts, swatch: [writeColour(colour, 'hex')] };
  // A contrast says both of its colours in what was worked out.
  const pair = readColour(answer.expression);
  return pair?.contrast && pair.copy === answer.copy
    ? { ...parts, swatch: pair.swatch }
    : parts;
}
