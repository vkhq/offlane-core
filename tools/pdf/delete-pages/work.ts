// What Delete Pages makes of the pages marked on its Board: which pages a
// typed range or clicks mark, why the main button can't be pressed, the
// values a run is given, and the plan a handler will accept. Pure, so the
// page, the handler and the tests all load it.
import type { Board } from '../../../shared/pdf/board';
import { type PagePlan, type PlanPage } from '../../../shared/pdf/plan';
import {
  type RangeContext,
  parseRanges,
  rangeText,
} from '../../../shared/pdf/ranges';
import { selectedPlaces } from '../../../shared/pdf/select';

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-pages-deleted';

/** Why the main button is off while no page is marked. */
export const NONE_MARKED = 'Mark the pages to delete first.';

/** Why the main button is off when every page is marked: a PDF can't be
 *  saved with none. */
export const ALL_MARKED =
  'A PDF needs at least one page. Leave one page unmarked.';

/** Said by the handler of a plan this tool never makes: anything but some
 *  of one file's pages, in order, unturned. */
export const ONLY_DELETES =
  'Delete Pages only leaves pages out. Mark them again and try once more.';

/** Pages, from 0 and lowest first, read from a range typed or kept. */
export type Marked =
  | { ok: true; pages: number[] }
  | { ok: false; message: string; from: number; to: number };

/**
 * The pages `text` marks, from 0 and lowest first. Empty text marks none,
 * as nothing goes until it is marked. Words for the person, and where in
 * the text, when it can't be read.
 */
export function markedBy(text: string, context: RangeContext): Marked {
  const value = typeof text === 'string' ? text : '';
  if (value.trim() === '') return { ok: true, pages: [] };
  const read = parseRanges(value, context);
  if (!read.ok) {
    const { message, from, to } = read.problem;
    return { ok: false, message, from, to };
  }
  return { ok: true, pages: [...read.pages].sort((a, b) => a - b) };
}

/**
 * The Board with exactly the pages at `pages` (from 0) chosen, which is how
 * it shows them marked. Its focus and anchor are left where the person put
 * them, so keys go on from the page they were on.
 */
export function withMarks(board: Board, pages: readonly number[]): Board {
  const selected = [
    ...new Set(
      pages
        .filter((at) => Number.isInteger(at) && at >= 0)
        .filter((at) => at < board.pages.length),
    ),
  ]
    .sort((a, b) => a - b)
    .map((at) => board.pages[at].key);
  const same =
    selected.length === board.selected.length &&
    selected.every((key, i) => key === board.selected[i]);
  return same ? board : { ...board, selected };
}

/** What the range field says for the pages chosen on `board`: the text a
 *  person would type for them, or empty for none. */
export const textOf = (board: Board, context: RangeContext): string =>
  rangeText(
    selectedPlaces(board).map((place) => place - 1),
    context,
  );

/** Why the main button is off, or '' when it can be pressed. */
export function deleteReason(marked: Marked, count: number): string {
  if (!marked.ok) return marked.message;
  if (count === 0) return '';
  if (marked.pages.length === 0) return NONE_MARKED;
  if (marked.pages.length >= count) return ALL_MARKED;
  return '';
}

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/**
 * The plan that keeps every page of a file of `count` pages but those
 * marked, in order and as they are; null when it would keep none, or
 * none is marked, as there is then nothing to save.
 */
export function planOf(
  count: number,
  marked: readonly number[],
): PagePlan | null {
  const all = Number.isInteger(count) && count > 0 ? count : 0;
  const going = new Set(marked);
  const pages: PlanPage[] = [];
  for (let page = 0; page < all; page++) {
    if (!going.has(page)) pages.push(['p', 0, page, 0]);
  }
  if (pages.length === 0 || pages.length === all) return null;
  return { v: 1, parts: [{ name: '', pages }] };
}

/** What a run is given: its values, the plan as text. */
export interface DeleteRun {
  values: { plan: string; name: string };
}

/** The run that saves the file without the pages marked; null when it
 *  can't be saved as it is. */
export function runOf(
  count: number,
  marked: readonly number[],
  name: string,
): DeleteRun | null {
  const plan = planOf(count, marked);
  if (!plan) return null;
  return { values: { plan: JSON.stringify(plan), name: name.trim() } };
}

/**
 * Whether `plan` only leaves pages out of its one file: one part, of pages
 * of file 0, each later than the last, none turned and none blank. A run
 * asked for anything else is refused, so this tool never does what another
 * one is for, whatever a page sends.
 */
export function onlyLeavesOut(plan: PagePlan): boolean {
  if (plan.parts.length !== 1) return false;
  let last = -1;
  for (const page of plan.parts[0].pages) {
    if (page[0] !== 'p') return false;
    const [, file, at, turn] = page;
    if (file !== 0 || turn !== 0 || at <= last) return false;
    last = at;
  }
  return last >= 0;
}

/** The pages found to look blank that aren't marked yet, lowest first:
 *  what "Mark Them" would add. */
export const blankToMark = (
  blank: readonly number[],
  marked: readonly number[],
): number[] => {
  const going = new Set(marked);
  return [...new Set(blank)]
    .filter((page) => !going.has(page))
    .sort((a, b) => a - b);
};

/** The most pages looked at for being blank: past this many, looking would
 *  keep the reader from drawing pages for too long to be worth it. */
export const BLANK_LOOK_LIMIT = 1000;
