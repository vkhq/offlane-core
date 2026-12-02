// What Merge PDFs makes of its files: the pages each gives, as its range
// says; whether they can be merged, and if not, why; the plan and values a
// run is given; about how big the new PDF will be; and the order of the
// files, as they are moved and sorted; and the same for Pages, where every
// page of every file is on one Board. Pure, so the page, the handler and
// the tests all load it.
import type { BoardPage } from '../../../shared/pdf/board';
import { counted } from '../../../shared/pdf/desk';
import { naturalCompare } from '../../../shared/pdf/names';
import {
  MAX_PLAN_PAGES,
  MAX_SIDE,
  MIN_SIDE,
  type PagePlan,
  type PlanPage,
  parsePlan,
  planOf,
} from '../../../shared/pdf/plan';
import {
  MAX_RANGE_TEXT,
  parseRanges,
  rangeText,
} from '../../../shared/pdf/ranges';
import type { PdfId } from '../../../shared/pdf/types';

/** Added to the first file's name when nothing else is typed. */
export const SUFFIX = '-merged';

/** Said by the handler of a plan that would make more than one file,
 *  which this tool never asks for. */
export const ONE_FILE = 'Merge PDFs makes one PDF at a time.';

/** Why the main button is off with only one file. */
export const ONE_ONLY = 'Add another PDF to merge it with.';

/** Said when a range names no page. */
export const NO_PAGES = 'Choose at least one page.';

/** Why the main button is off past the most pages one save may hold. */
export const TOO_MANY_PAGES = `That would make more than ${MAX_PLAN_PAGES.toLocaleString('en-GB')} pages. Choose fewer.`;

/** Said when the files can't be put into a save, so a run isn't started. */
export const CANT_SAVE =
  'These files can’t be merged as they are. Open them again and try once more.';

/** An open file of the Desk's, in the Desk's order: what a merge needs of
 *  it. */
export interface MergeFile {
  key: string;
  id: PdfId;
  name: string;
  bytes: number;
  /** Each page's size as seen, in points, and its own label. */
  pages: readonly { width: number; height: number; label: string }[];
}

/** What a file's range came to: its pages, from 0, in the order typed, or
 *  why it can't be read. */
export type Chosen =
  | { ok: true; pages: number[] }
  | { ok: false; message: string };

/**
 * The pages a file gives, as `text` names them: every page when it is
 * empty, else those typed ("1-3, 8, last"), in the order typed, so "3, 1"
 * puts the third page first. The file's own labels are read first, as
 * they are the numbers it shows.
 */
export function chosenPages(text: string, file: MergeFile): Chosen {
  const count = file.pages.length;
  const typed = typeof text === 'string' ? text : '';
  if (typed.trim() === '') {
    return count > 0
      ? { ok: true, pages: Array.from({ length: count }, (_, page) => page) }
      : { ok: false, message: NO_PAGES };
  }
  const read = parseRanges(typed, {
    count,
    labels: file.pages.map(({ label }) => label),
  });
  if (!read.ok) return { ok: false, message: read.problem.message };
  if (read.pages.length === 0) return { ok: false, message: NO_PAGES };
  return { ok: true, pages: read.pages };
}

/** The pages each file gives, in the files' order; null for a file whose
 *  range can't be read. */
export const chosenOf = (
  files: readonly MergeFile[],
  ranges: readonly string[],
): (number[] | null)[] =>
  files.map((file, place) => {
    const chosen = chosenPages(ranges[place] ?? '', file);
    return chosen.ok ? chosen.pages : null;
  });

/** How many pages the merge makes, blank ones put in included. */
export function pageCount(
  files: readonly MergeFile[],
  ranges: readonly string[],
  oddStart = false,
): number {
  const chosen = chosenOf(files, ranges);
  let count = 0;
  for (const [place, pages] of chosen.entries()) {
    count += pages?.length ?? 0;
    if (oddStart && place < chosen.length - 1 && count % 2 === 1) count += 1;
  }
  return count;
}

/** A side of a blank page, kept within what a PDF allows. */
const side = (value: number) =>
  Math.min(MAX_SIDE, Math.max(MIN_SIDE, Number.isFinite(value) ? value : 0));

/**
 * The plan that merges `files`, each giving the pages its range names, one
 * after another, into one PDF. With `oddStart`, a blank page the size of
 * the page before it follows a file that ends on an odd page, so the next
 * starts on an odd page, as when printed on both sides. Null when it can't
 * be saved: a range that can't be read, no pages, or past the limits.
 */
export function planFor(
  files: readonly MergeFile[],
  ranges: readonly string[],
  oddStart = false,
): PagePlan | null {
  const chosen = chosenOf(files, ranges);
  if (chosen.some((pages) => pages === null)) return null;
  const pages: PlanPage[] = [];
  for (const [place, from] of chosen.entries()) {
    for (const page of from ?? []) pages.push(['p', place, page, 0]);
    if (pages.length > MAX_PLAN_PAGES) return null;
    const last = from?.[from.length - 1];
    if (
      oddStart &&
      place < chosen.length - 1 &&
      pages.length % 2 === 1 &&
      last !== undefined
    ) {
      const { width, height } = files[place].pages[last];
      pages.push(['b', side(width), side(height)]);
    }
  }
  // Checked as main will check it, so the page learns now.
  return parsePlan({ v: 1, parts: [{ name: '', pages }] }, files.length);
}

/**
 * About how big the merged PDF will be, in bytes: each file's size in the
 * share of its pages chosen. Pages share fonts and pictures, so this is a
 * guess, close enough to say "about" and to see a save won't fit.
 */
export function estimateBytes(
  files: readonly MergeFile[],
  ranges: readonly string[],
): number {
  const chosen = chosenOf(files, ranges);
  return files.reduce((sum, file, place) => {
    const count = file.pages.length;
    const pages = chosen[place]?.length ?? count;
    return count > 0 ? sum + (file.bytes * pages) / count : sum;
  }, 0);
}

/** Why the main button is off, or '' when it can be pressed: the Desk's
 *  own reasons (a file locked, or too big a save) come before these. */
export function mergeReason(
  files: readonly MergeFile[],
  ranges: readonly string[],
  oddStart = false,
): string {
  if (files.length < 2) return ONE_ONLY;
  const problem = files.findIndex(
    (file, place) => !chosenPages(ranges[place] ?? '', file).ok,
  );
  if (problem >= 0) return `Check the pages of ${files[problem].name}.`;
  if (pageCount(files, ranges, oddStart) > MAX_PLAN_PAGES) {
    return TOO_MANY_PAGES;
  }
  return '';
}

/** The main button's words: "Merge 3 PDFs". */
export const mergeLabel = (files: number) =>
  files > 1 ? `Merge ${counted(files, 'PDF')}` : 'Merge';

/** A file's name without ".pdf", as the merged one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '') || name;

/** The name the merged file has when the field is left empty: after the
 *  first file, as main names it. */
export const nameFor = (first: string | undefined) =>
  `${stemOf(first ?? 'PDF')}${SUFFIX}`;

/** What a run is given: the files it reads, by key, and its values. */
export interface MergeRun {
  keys: string[];
  values: { plan: string; name: string; perFile: boolean };
}

/** The run that merges `files` as the panel says; null when they can't be
 *  merged as they are. */
export function runOf(
  files: readonly MergeFile[],
  ranges: readonly string[],
  {
    name = '',
    perFile = true,
    oddStart = false,
  }: { name?: string; perFile?: boolean; oddStart?: boolean } = {},
): MergeRun | null {
  if (files.length < 2) return null;
  const plan = planFor(files, ranges, oddStart);
  if (!plan) return null;
  return {
    keys: files.map(({ key }) => key),
    values: { plan: JSON.stringify(plan), name: name.trim(), perFile },
  };
}

// Each file's range, kept with the tab.

/** A range typed for a file, kept with the file's name and size, which are
 *  all that is known of it again when History opens the tab. */
export interface KeptRange {
  name: string;
  size: number;
  text: string;
}

/** What is known of a file given, to find its range again. */
export interface GivenFile {
  name: string;
  size: number;
}

/** Whether `kept` is a whole range and is `file`'s. What a tab holds comes
 *  back from History, so anything else in it is passed over. */
const sameFile = (kept: unknown, file: GivenFile): kept is KeptRange =>
  typeof kept === 'object' &&
  kept !== null &&
  (kept as KeptRange).name === file.name &&
  (kept as KeptRange).size === file.size &&
  typeof (kept as KeptRange).text === 'string';

/**
 * The range typed for each file given, in order: each takes the first kept
 * one with its name and size not already taken, so files moved, taken out
 * or opened again from History keep theirs, and a file given twice has
 * one for each. A file with none has '' (every page).
 */
export function rangesFor(
  files: readonly GivenFile[],
  kept: readonly unknown[],
): string[] {
  const list = Array.isArray(kept) ? kept : [];
  const taken = new Set<number>();
  return files.map((file) => {
    const at = list.findIndex(
      (each, index) => !taken.has(index) && sameFile(each, file),
    );
    if (at < 0) return '';
    taken.add(at);
    return (list[at] as KeptRange).text.slice(0, MAX_RANGE_TEXT);
  });
}

/** The ranges to keep once the file at `place` has `text`, from those of
 *  the files as they are: those left empty aren't kept. */
export function keepRange(
  files: readonly GivenFile[],
  kept: readonly unknown[],
  place: number,
  text: string,
): KeptRange[] {
  const ranges = rangesFor(files, kept);
  if (place >= 0 && place < ranges.length) {
    ranges[place] = String(text).slice(0, MAX_RANGE_TEXT);
  }
  return keptOf(files, ranges);
}

/** The ranges to keep for `files`, each given `texts` at its place: those
 *  left empty aren't kept. */
export function keptOf(
  files: readonly GivenFile[],
  texts: readonly string[],
): KeptRange[] {
  return files.flatMap((file, index) => {
    const text = String(texts[index] ?? '').slice(0, MAX_RANGE_TEXT);
    return text ? [{ name: file.name, size: file.size, text }] : [];
  });
}

// The order of the files.

/** `order` with `key` moved to before `before` (null: to the end). The
 *  same list when that is where it is already, or either isn't in it. */
export function moveFile(
  order: readonly string[],
  key: string,
  before: string | null,
): readonly string[] {
  const from = order.indexOf(key);
  if (from < 0 || key === before) return order;
  if (before !== null && !order.includes(before)) return order;
  const rest = order.filter((each) => each !== key);
  const at = before === null ? rest.length : rest.indexOf(before);
  if (at === from) return order;
  return [...rest.slice(0, at), key, ...rest.slice(at)];
}

/** Where a file goes by the keys: a place up or down, or to either end. */
export type Nudge = 'back' | 'on' | 'start' | 'end';

/** `order` with `key` nudged; the same list when it can go no further. */
export function nudgeFile(
  order: readonly string[],
  key: string,
  nudge: Nudge,
): readonly string[] {
  const from = order.indexOf(key);
  if (from < 0) return order;
  switch (nudge) {
    case 'start':
      return moveFile(order, key, order[0]);
    case 'end':
      return moveFile(order, key, null);
    case 'back':
      return from > 0 ? moveFile(order, key, order[from - 1]) : order;
    case 'on':
      // One place on is before the file after the next, or the end.
      return from < order.length - 1
        ? moveFile(order, key, order[from + 2] ?? null)
        : order;
  }
}

/** What files are sorted by. */
export type SortBy = 'name' | 'date';

/** What sorting needs of a file: its name, and when it was last changed,
 *  if that is known. */
export interface SortFile {
  key: string;
  name: string;
  date?: number;
}

/**
 * The files' keys sorted by name, as Finder sorts them ("2" before "10"),
 * or oldest first; sorted again when already so, newest or Z first. Files
 * whose date isn't known keep their order after the others.
 */
export function sortFiles(
  files: readonly SortFile[],
  by: SortBy,
): readonly string[] {
  const order = files.map(({ key }) => key);
  const dated = (file: SortFile) =>
    typeof file.date === 'number' && Number.isFinite(file.date);
  const compare = (a: SortFile, b: SortFile) =>
    by === 'name'
      ? naturalCompare(a.name, b.name)
      : (a.date ?? 0) - (b.date ?? 0);
  const known = by === 'name' ? [...files] : files.filter(dated);
  const unknown = by === 'name' ? [] : files.filter((file) => !dated(file));
  // A stable sort, so files that compare the same keep their order.
  const up = [...known].sort(compare);
  const keys = (list: readonly SortFile[]) => list.map(({ key }) => key);
  const sorted = [...keys(up), ...keys(unknown)];
  if (sorted.every((key, i) => key === order[i])) {
    return [...keys([...up].reverse()), ...keys(unknown)];
  }
  return sorted;
}

/** Whether files can be sorted by date: two or more have one. */
export const canSortByDate = (files: readonly SortFile[]) =>
  files.filter((file) => typeof file.date === 'number').length > 1;

// Pages: every page of every file on one Board, to be moved across files.

/** Why Pages can't be shown while a file's range can't be read. */
export const CHECK_RANGES = 'Check the pages typed on each file first.';

/** Why the main button is off when only one file's pages are left. */
export const ONE_FILE_LEFT = 'Keep pages from at least two PDFs to merge them.';

/** Why the main button is off when every page was removed. */
export const NO_PAGES_LEFT =
  'There are no pages to merge. Undo to bring them back.';

/** Said before going back to Files once the Board can't be put as files. */
export const MIXED =
  'Files can’t show pages mixed across files, turned or added. Going back puts each file’s pages as they were.';

/** The pages `file` puts on the Board when Pages is shown: those its
 *  range names, in that order; every page when the range can't be read. */
export function boardPagesOf(file: MergeFile, range: string): BoardPage[] {
  const chosen = chosenPages(range, file);
  const pages = chosen.ok
    ? chosen.pages
    : Array.from({ length: file.pages.length }, (_, page) => page);
  return pages.map((page) => ({
    key: `${file.key}-${page}`,
    doc: file.id,
    page,
    turn: 0,
    size: [file.pages[page].width, file.pages[page].height],
  }));
}

/** The pages of one file, in the order given, written as they would be
 *  typed on its card: runs going up are joined ("4-6, 1-2"). */
function rangeInOrder(pages: readonly number[], file: MergeFile): string {
  const context = {
    count: file.pages.length,
    labels: file.pages.map(({ label }) => label),
  };
  const runs: number[][] = [];
  for (const page of pages) {
    const last = runs[runs.length - 1];
    if (last && page === last[last.length - 1] + 1) last.push(page);
    else runs.push([page]);
  }
  return runs.map((run) => rangeText(run, context)).join(', ');
}

/** What the Board comes to as Files: the open files in the order their
 *  pages come, and the range each gives, by key. */
export interface AsFiles {
  order: string[];
  ranges: Map<string, string>;
}

/**
 * The Board as Files would show it, or null when it can't be: a page
 * turned, a blank page, a file's pages not all together, an open file with
 * none, or pages a range can't name (a page twice). Every page of a file,
 * in order, is the empty range, which names all of them.
 */
export function filesOfBoard(
  pages: readonly BoardPage[],
  files: readonly MergeFile[],
): AsFiles | null {
  const byId = new Map(files.map((file) => [file.id, file]));
  const order: MergeFile[] = [];
  const chosen = new Map<string, number[]>();
  for (const page of pages) {
    if (page.doc === null || page.turn !== 0) return null;
    const file = byId.get(page.doc);
    if (!file) return null;
    const last = order[order.length - 1];
    if (last !== file) {
      // A file met again after another's pages: mixed.
      if (chosen.has(file.key)) return null;
      order.push(file);
      chosen.set(file.key, []);
    }
    chosen.get(file.key)?.push(page.page);
  }
  if (order.length !== files.length) return null;
  const ranges = new Map<string, string>();
  for (const file of order) {
    const pages = chosen.get(file.key) ?? [];
    const all =
      pages.length === file.pages.length &&
      pages.every((page, index) => page === index);
    const text = all ? '' : rangeInOrder(pages, file);
    // Only what reads back to the same pages is kept as a range.
    const back = chosenPages(text, file);
    if (
      !back.ok ||
      back.pages.length !== pages.length ||
      back.pages.some((page, index) => page !== pages[index])
    ) {
      return null;
    }
    ranges.set(file.key, text);
  }
  return { order: order.map(({ key }) => key), ranges };
}

/** Every file's key in a new order: those in `moved` take the places the
 *  same files had among `all`, in the order of `moved`; the rest, files
 *  not open, keep their places. */
export function orderWith(
  all: readonly string[],
  moved: readonly string[],
): string[] {
  const placing = new Set(moved);
  const next = [...moved];
  return all.map((key) => (placing.has(key) ? (next.shift() ?? key) : key));
}

/** The open files the Board takes pages from, in the Desk's order. */
export function filesOnBoard(
  pages: readonly BoardPage[],
  files: readonly MergeFile[],
): MergeFile[] {
  const used = new Set(pages.map(({ doc }) => doc));
  return files.filter(({ id }) => used.has(id));
}

/** About how big the Board's merge will be: each file's size in the share
 *  of its pages on the Board, as for Files. A page there twice shares what
 *  is on it, so counts once. */
export function boardBytes(
  pages: readonly BoardPage[],
  files: readonly MergeFile[],
): number {
  const used = new Map<PdfId, Set<number>>();
  for (const { doc, page } of pages) {
    if (doc === null) continue;
    const seen = used.get(doc) ?? new Set<number>();
    seen.add(page);
    used.set(doc, seen);
  }
  return files.reduce((sum, file) => {
    const count = file.pages.length;
    const share = Math.min(used.get(file.id)?.size ?? 0, count);
    return count > 0 ? sum + (file.bytes * share) / count : sum;
  }, 0);
}

/** Why the main button is off on Pages, or '' when it can be pressed. */
export function boardReason(
  pages: readonly BoardPage[],
  files: readonly MergeFile[],
): string {
  if (files.length < 2) return ONE_ONLY;
  if (pages.length === 0) return NO_PAGES_LEFT;
  if (pages.length > MAX_PLAN_PAGES) return TOO_MANY_PAGES;
  if (filesOnBoard(pages, files).length < 2) return ONE_FILE_LEFT;
  return '';
}

/** The run that merges the Board's pages as they are, reading only the
 *  files it takes pages from; null when it can't be saved as it is. */
export function boardRunOf(
  pages: readonly BoardPage[],
  files: readonly MergeFile[],
  { name = '', perFile = true }: { name?: string; perFile?: boolean } = {},
): MergeRun | null {
  if (boardReason(pages, files)) return null;
  const used = filesOnBoard(pages, files);
  const plan = planOf(
    { pages, cuts: [] },
    used.map(({ id }) => id),
    [''],
  );
  if (!plan || plan.parts.length !== 1) return null;
  return {
    keys: used.map(({ key }) => key),
    values: { plan: JSON.stringify(plan), name: name.trim(), perFile },
  };
}

/** How many tints files are told apart by on the Board. */
export const TINT_COUNT = 6;

/** Each open file's tint on the Board, by its place among them. */
export const tintsOf = (
  files: readonly MergeFile[],
): ReadonlyMap<PdfId, number> =>
  new Map(files.map(({ id }, place) => [id, place % TINT_COUNT]));
