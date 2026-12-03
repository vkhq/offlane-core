// SPDX-License-Identifier: GPL-3.0-or-later
// What Add Page Numbers makes of its choices: the numbers as kept with the
// tab (anything else kept there read as the first choices), what its main
// button says and why it can't be pressed, and what a run sends. Pure, so
// the page, the handler and the tests all load it.

import {
  FIRST_NUMBERS,
  NUMBER_SIZES,
  NUMBER_STYLES,
  type NumberSize,
  type NumberStyle,
  type PageNumbers,
  checkStamp,
  numberText,
  numberedCount,
  stampWork,
} from '../../../shared/pdf/stamp';

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-numbered';

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/** The numbers as kept with the tab, or the first choices if what is kept
 *  isn't numbers a screen makes. */
export function readNumbers(kept: unknown): PageNumbers {
  const stamp = checkStamp(kept);
  return stamp?.kind === 'numbers' ? stamp : FIRST_NUMBERS;
}

/** Each way a number can be written, as the menu offers it: by how the
 *  first number would look on a PDF of `count` pages. */
export function styleChoices(
  numbers: Pick<PageNumbers, 'start' | 'skipFirst'>,
  count: number,
): [NumberStyle, string][] {
  const last = numbers.start + Math.max(1, numberedCount(numbers, count)) - 1;
  return NUMBER_STYLES.map((style) => [
    style,
    numberText(style, numbers.start, last),
  ]);
}

/** Each size, by name, as the menu offers it. */
export const SIZE_CHOICES: [NumberSize, string][] = [
  ['small', 'Small'],
  ['medium', 'Medium'],
  ['large', 'Large'],
];

/** The size chosen, by name; the nearest offered for any other. */
export function sizeName(size: number): NumberSize {
  let best: NumberSize = 'medium';
  for (const [name, points] of Object.entries(NUMBER_SIZES)) {
    if (Math.abs(points - size) < Math.abs(NUMBER_SIZES[best] - size)) {
      best = name as NumberSize;
    }
  }
  return best;
}

/** Why the main button is off with no page to number. */
export const NOTHING_TO_NUMBER =
  'This PDF has only the first page. Untick Skip First Page to number it.';

/** Why the main button is off, or '' when it can be pressed. */
export const saveReason = (numbers: PageNumbers, count: number) =>
  numberedCount(numbers, count) > 0 ? '' : NOTHING_TO_NUMBER;

const pagesWord = (n: number) => `${n} ${n === 1 ? 'Page' : 'Pages'}`;

/** The main button: "Add Page Numbers" before a PDF has opened, then
 *  "Number 12 Pages". */
export function mainLabel(numbers: PageNumbers, count: number | null) {
  if (count === null) return 'Add Page Numbers';
  const numbered = numberedCount(numbers, count);
  return numbered > 0 ? `Number ${pagesWord(numbered)}` : 'Add Page Numbers';
}

/** What a save did, in words for its strip and History: "12 pages
 *  numbered". */
export function doneWords(numbers: PageNumbers, count: number) {
  const numbered = numberedCount(numbers, count);
  return `${numbered} ${numbered === 1 ? 'page' : 'pages'} numbered`;
}

/** The values a run is given. */
export function runValues(
  numbers: PageNumbers,
  name: string,
): { stamp: string; name: string } {
  return { stamp: stampWork(numbers), name: name.trim() };
}
