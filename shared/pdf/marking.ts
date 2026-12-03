// Pages marked on a Board by clicking them or typing them as a range, as
// Delete Pages marks those that go and Extract Pages those that are taken.
// Clicking and typing are two views of one choice: the text is read into
// marks (markedBy), the marks are shown as the Board's choice (withMarks),
// and a click writes the text back (textOf). Marks are kept either lowest
// first or in the order they were made, for a tool whose result follows
// that order. Pure, so pages, handlers and tests all load it.
import type { Board } from './board';
import { type RangeContext, parseRanges, rangeText } from './ranges';

/** Pages, from 0, read from a range typed or kept. */
export type Marked =
  | { ok: true; pages: number[] }
  | { ok: false; message: string; from: number; to: number };

/** Each page once, only those on a Board of `count` pages, in the order
 *  given. */
function pagesIn(pages: readonly number[], count: number): number[] {
  return [
    ...new Set(
      pages.filter((at) => Number.isInteger(at) && at >= 0 && at < count),
    ),
  ];
}

/**
 * The pages `text` marks, from 0: lowest first, or in the order typed when
 * `ordered`. Empty text marks none, as nothing is marked until it is. Words
 * for the person, and where in the text, when it can't be read.
 */
export function markedBy(
  text: string,
  context: RangeContext,
  ordered = false,
): Marked {
  const value = typeof text === 'string' ? text : '';
  if (value.trim() === '') return { ok: true, pages: [] };
  const read = parseRanges(value, context);
  if (!read.ok) {
    const { message, from, to } = read.problem;
    return { ok: false, message, from, to };
  }
  const pages = [...read.pages];
  return { ok: true, pages: ordered ? pages : pages.sort((a, b) => a - b) };
}

/**
 * The Board with exactly the pages at `pages` (from 0) chosen, which is how
 * it shows them marked: lowest first, or in the order given when `ordered`,
 * so a click after them comes after them. Its focus and anchor are left
 * where the person put them, so keys go on from the page they were on.
 */
export function withMarks(
  board: Board,
  pages: readonly number[],
  ordered = false,
): Board {
  const places = pagesIn(pages, board.pages.length);
  if (!ordered) places.sort((a, b) => a - b);
  const selected = places.map((at) => board.pages[at].key);
  const same =
    selected.length === board.selected.length &&
    selected.every((key, i) => key === board.selected[i]);
  return same ? board : { ...board, selected };
}

/**
 * Pages written as a range a person would type, in the order given: each
 * run of pages one after another is written as one part ("8, 2-4"), as
 * rangeText writes it, so the text reads back to the same pages in the
 * same order.
 */
export function orderedRangeText(
  pages: readonly number[],
  context: RangeContext,
): string {
  const count = Math.max(0, Math.floor(Number(context.count) || 0));
  const places = pagesIn(pages, count);
  const parts: string[] = [];
  for (let i = 0; i < places.length; ) {
    let j = i;
    while (j + 1 < places.length && places[j + 1] === places[j] + 1) j++;
    parts.push(rangeText(places.slice(i, j + 1), context));
    i = j + 1;
  }
  return parts.join(', ');
}

/** The places (from 0) of the pages chosen on `board`, in the order they
 *  were chosen. */
export function markedPlaces(board: Board): number[] {
  const places = new Map(board.pages.map(({ key }, at) => [key, at]));
  return board.selected
    .map((key) => places.get(key))
    .filter((at) => at !== undefined);
}

/** What the range field says for the pages chosen on `board`: the text a
 *  person would type for them, lowest first or in the order chosen, or
 *  empty for none. */
export function textOf(
  board: Board,
  context: RangeContext,
  ordered = false,
): string {
  const places = markedPlaces(board);
  return ordered
    ? orderedRangeText(places, context)
    : rangeText(places, context);
}
