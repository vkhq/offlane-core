// What Extract Pages makes of the pages marked on its Board: the order they
// go in, the files a run saves and what each is called, why the main button
// can't be pressed, and the plan a handler will accept. How a typed range
// and clicks mark pages is shared with Delete Pages, in marking.ts. Pure,
// so the page, the handler and the tests all load it.
import type { Marked } from '../../../shared/pdf/marking';
import { cleanName } from '../../../shared/pdf/names';
import {
  MAX_PLAN_PARTS,
  type PagePlan,
  type PlanPage,
} from '../../../shared/pdf/plan';

/** Added to the file's name for the one PDF made, when nothing is typed. */
export const SUFFIX = '-extracted';

/** Added to the file's name for the copy without the pages taken. */
export const REST_SUFFIX = '-remaining';

/** Added to the file's name for the folder that holds several results:
 *  "Lease extracted". */
export const FOLDER = ' extracted';

/** Why the main button is off while no page is marked. */
export const NONE_MARKED = 'Mark the pages to extract first.';

/** Why the main button is off when separate PDFs would be more than one
 *  save can make. */
export const TOO_MANY = `That would make more than ${MAX_PLAN_PARTS.toLocaleString('en-GB')} PDFs. Save them as one PDF, or mark fewer pages.`;

/** Said by the handler of a plan this tool never makes: anything but pages
 *  of one file, each taken once, as they are. */
export const ONLY_TAKES =
  'Extract Pages only takes pages out as they are. Mark them again and try once more.';

/** The order the pages taken go in: as they are in the PDF, or as they
 *  were marked. */
export type Order = 'page' | 'marked';

/** What a run saves: the pages in one PDF, or each in a PDF of its own. */
export type Into = 'one' | 'separate';

/** How the pages marked are saved, as the panel sets it. */
export interface ExtractChoice {
  order: Order;
  into: Into;
  /** Also saves a copy of the PDF without the pages taken. */
  rest: boolean;
}

/** As the panel opens: one PDF, in page order, and no second copy. */
export const FIRST_CHOICE: ExtractChoice = {
  order: 'page',
  into: 'one',
  rest: false,
};

/** A choice kept with the tab, checked, as anything kept may be from an
 *  older version or changed on disk. */
export function choiceFrom(raw: unknown): ExtractChoice {
  const kept = (raw ?? {}) as Partial<Record<keyof ExtractChoice, unknown>>;
  return {
    order: kept.order === 'marked' ? 'marked' : 'page',
    into: kept.into === 'separate' ? 'separate' : 'one',
    rest: kept.rest === true,
  };
}

/** The order a run saves in: separate PDFs are each one page, so they go
 *  in page order whatever was chosen for one PDF. */
export const orderOf = (choice: ExtractChoice): Order =>
  choice.into === 'separate' ? 'page' : choice.order;

/** The pages marked (from 0), in the order they will be saved. */
export const takenOrder = (marked: readonly number[], order: Order): number[] =>
  order === 'page' ? [...marked].sort((a, b) => a - b) : [...marked];

/** The pages of a PDF of `count` pages that aren't taken, in order: what
 *  the second copy holds. */
export function restOf(count: number, marked: readonly number[]): number[] {
  const all = Number.isInteger(count) && count > 0 ? count : 0;
  const taken = new Set(marked);
  const rest: number[] = [];
  for (let page = 0; page < all; page++) {
    if (!taken.has(page)) rest.push(page);
  }
  return rest;
}

/** How many files a run makes with `choice`. */
export function filesMade(
  count: number,
  marked: readonly number[],
  choice: ExtractChoice,
): number {
  if (marked.length === 0) return 0;
  const taken = choice.into === 'separate' ? marked.length : 1;
  const rest = choice.rest && restOf(count, marked).length > 0 ? 1 : 0;
  return taken + rest;
}

/** Why the main button is off, or '' when it can be pressed. */
export function extractReason(
  marked: Marked,
  count: number,
  choice: ExtractChoice,
): string {
  if (!marked.ok) return marked.message;
  if (count === 0) return '';
  if (marked.pages.length === 0) return NONE_MARKED;
  if (filesMade(count, marked.pages, choice) > MAX_PLAN_PARTS) return TOO_MANY;
  return '';
}

/** A file's name without ".pdf", as the saved ones are named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** What the one PDF made is called when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/** What the copy without the pages taken is called. */
export const restNameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${REST_SUFFIX}`;

/** The most of a page's label a name holds: a PDF's labels are its own,
 *  and may be long. */
const LABEL_MOST = 40;

/**
 * What a page saved as a PDF of its own is called: after `base`, with the
 * number under the page on the Board, which is the PDF's own label when it
 * has one ("Lease page iv"). Made safe and short here, so a plan of many
 * pages stays small; main makes the names unique among the rest.
 */
export function pageName(
  base: string,
  page: number,
  labels?: readonly string[],
): string {
  const label = [...String(labels?.[page] ?? '').trim()]
    .slice(0, LABEL_MOST)
    .join('');
  return cleanName(
    `${base} page ${cleanName(label, String(page + 1))}`,
    `PDF page ${page + 1}`,
  );
}

/** What the plan is made from. */
export interface ExtractSource {
  /** How many pages the PDF has. */
  count: number;
  /** Its own page labels, if it has them. */
  labels?: readonly string[];
  /** Its file's name. */
  file: string;
  /** The name typed in Save As; empty for the one made from the file's. */
  name: string;
}

/**
 * The plan that saves the pages marked as `choice` says: one part of them
 * all, or one part for each, and then, if asked and any are left, a part
 * of the pages not taken, in order. Every part is named. Null when nothing
 * is marked, or no page marked is in the PDF.
 */
export function planOf(
  source: ExtractSource,
  marked: readonly number[],
  choice: ExtractChoice,
): PagePlan | null {
  const all =
    Number.isInteger(source.count) && source.count > 0 ? source.count : 0;
  const taken = takenOrder(
    [
      ...new Set(
        marked.filter((at) => Number.isInteger(at) && at >= 0 && at < all),
      ),
    ],
    orderOf(choice),
  );
  if (taken.length === 0) return null;
  const page = (at: number): PlanPage => ['p', 0, at, 0];
  const typed = source.name.trim();
  const parts =
    choice.into === 'separate'
      ? taken.map((at) => ({
          name: pageName(typed || stemOf(source.file), at, source.labels),
          pages: [page(at)],
        }))
      : [
          {
            name: cleanName(typed || nameFor(source.file)),
            pages: taken.map(page),
          },
        ];
  const rest = choice.rest ? restOf(all, taken) : [];
  if (rest.length > 0) {
    parts.push({
      name: cleanName(restNameFor(source.file)),
      pages: rest.map(page),
    });
  }
  return { v: 1, parts };
}

/** What a run is given: its values, the plan as text. */
export interface ExtractRun {
  values: { plan: string; name: string };
  /** How many files it makes. */
  files: number;
}

/** The run that saves the pages marked; null when it can't be saved as it
 *  is. */
export function runOf(
  source: ExtractSource,
  marked: readonly number[],
  choice: ExtractChoice,
): ExtractRun | null {
  const plan = planOf(source, marked, choice);
  if (!plan || plan.parts.length > MAX_PLAN_PARTS) return null;
  return {
    values: { plan: JSON.stringify(plan), name: source.name.trim() },
    files: plan.parts.length,
  };
}

/**
 * Whether `plan` only takes pages out of its one file: every page is one
 * of file 0's, unturned and not blank, and none is in the plan twice, so
 * neither the pages taken nor the copy without them can hold a page more
 * than once. A run asked for anything else is refused, so this tool never
 * does what another one is for, whatever a page sends.
 */
export function onlyTakesOut(plan: PagePlan): boolean {
  if (plan.parts.length === 0) return false;
  const seen = new Set<number>();
  for (const part of plan.parts) {
    if (part.pages.length === 0) return false;
    for (const page of part.pages) {
      if (page[0] !== 'p') return false;
      const [, file, at, turn] = page;
      if (file !== 0 || turn !== 0 || seen.has(at)) return false;
      seen.add(at);
    }
  }
  return true;
}

/** The number shown on each page taken (from 0), by its place: where it
 *  goes among the pages saved, from 1. */
export function numbersOf(
  marked: readonly number[],
  order: Order,
): Map<number, number> {
  return new Map(takenOrder(marked, order).map((at, i) => [at, i + 1]));
}
