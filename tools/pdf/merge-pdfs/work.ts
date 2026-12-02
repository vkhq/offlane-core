// What Merge PDFs makes of its files: the pages each gives, as its range
// says; whether they can be merged, and if not, why; the plan and values a
// run is given; about how big the new PDF will be; and the order of the
// files, as they are moved and sorted. Pure, so the page, the handler and
// the tests all load it.
import { counted } from '../../../shared/pdf/desk';
import { naturalCompare } from '../../../shared/pdf/names';
import {
  MAX_PLAN_PAGES,
  MAX_SIDE,
  MIN_SIDE,
  type PagePlan,
  type PlanPage,
  parsePlan,
} from '../../../shared/pdf/plan';
import { MAX_RANGE_TEXT, parseRanges } from '../../../shared/pdf/ranges';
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
  return files.flatMap((file, index) =>
    ranges[index]
      ? [{ name: file.name, size: file.size, text: ranges[index] }]
      : [],
  );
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
