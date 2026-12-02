// What Organize PDF makes of its Board: whether there is anything to save,
// which open files a save reads, what the saved file is called, and the
// values a run is given. Pure, so the page, the handler and the tests all
// load it.
import type { BoardPage } from '../../../shared/pdf/board';
import { planOf } from '../../../shared/pdf/plan';
import type { PdfId } from '../../../shared/pdf/types';

/** Added to the first file's name when nothing else is typed. */
export const SUFFIX = '-organized';

/** Why the main button can't be pressed while the pages are as they were. */
export const NOTHING_CHANGED = 'Move, turn or remove a page first.';

/** Why the main button is off when every page was removed, which only
 *  quick clicks from two places at once can do. */
export const NO_PAGES = 'There are no pages to save. Undo to bring them back.';

/** Said when the pages can't be put into a save, so a run isn't started. */
export const CANT_SAVE =
  'These pages can’t be saved as they are. Open the files again and try once more.';

/** Said by the handler of a plan that would make more than one file, which
 *  this tool never asks for. */
export const ONE_FILE = 'Organize PDF saves one PDF at a time.';

/** An open file of the Desk's, in the Desk's order. */
export interface OpenFile {
  key: string;
  id: PdfId;
  pages: number;
}

/**
 * Whether the Board is one open file exactly as it is: every page of it,
 * in order, none turned, nothing added. Saving that would only copy it,
 * so there is nothing to save yet. Pages from two files, even unchanged,
 * are a change: saving joins them.
 */
export function asOpened(
  pages: readonly BoardPage[],
  files: readonly OpenFile[],
): boolean {
  const first = pages[0];
  if (!first || first.doc === null) return false;
  const file = files.find(({ id }) => id === first.doc);
  if (!file || file.pages !== pages.length) return false;
  return pages.every(
    (page, index) =>
      page.doc === file.id && page.page === index && page.turn === 0,
  );
}

/** The open files the Board takes pages from, in the Desk's order: a file
 *  none of whose pages are left isn't read, or asked for its password. */
export function filesUsed(
  pages: readonly BoardPage[],
  files: readonly OpenFile[],
): OpenFile[] {
  const used = new Set(pages.map(({ doc }) => doc));
  return files.filter(({ id }) => used.has(id));
}

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty: after the
 *  first file it reads, as main names it. */
export const nameFor = (first: string | undefined) =>
  `${stemOf(first ?? 'PDF')}${SUFFIX}`;

/** Why the main button is off, or '' when it can be pressed. */
export function saveReason(
  pages: readonly BoardPage[],
  files: readonly OpenFile[],
): string {
  if (pages.length === 0) return NO_PAGES;
  if (asOpened(pages, files)) return NOTHING_CHANGED;
  return '';
}

/** What a run is given: the files it reads, by key, and its values. */
export interface OrganizeRun {
  keys: string[];
  values: { plan: string; name: string };
}

/**
 * The run that saves the Board as one PDF, reading only the files it takes
 * pages from; null when the Board can't be saved as it is (no pages, or a
 * page from a file that isn't open). The name typed goes in `name`, where
 * History shows it; the plan's one part leaves it to the handler.
 */
export function runOf(
  pages: readonly BoardPage[],
  files: readonly OpenFile[],
  name: string,
): OrganizeRun | null {
  const used = filesUsed(pages, files);
  const plan = planOf(
    { pages, cuts: [] },
    used.map(({ id }) => id),
    [''],
  );
  if (!plan || plan.parts.length !== 1) return null;
  return {
    keys: used.map(({ key }) => key),
    values: { plan: JSON.stringify(plan), name: name.trim() },
  };
}

/** How many tints files are told apart by on the Board. */
export const TINT_COUNT = 6;

/** Each file's tint, by its place among the open files, when there are
 *  several; with one there is nothing to tell apart, so none. */
export function tintsOf(
  files: readonly OpenFile[],
): ReadonlyMap<PdfId, number> | undefined {
  if (files.length < 2) return undefined;
  return new Map(files.map(({ id }, place) => [id, place % TINT_COUNT]));
}
