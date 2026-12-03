// What a save makes: one or more new files, each a list of pages taken from
// the job's inputs (named by their place in the job) or blank. The page
// builds a plan from its Board; main checks it again before a worker sees
// it, as anything from a page is untrusted. Pages are counted from 0.

/** A quarter turn, as PDFs allow. */
type Turn = 0 | 90 | 180 | 270;

/** A page from an input, turned by `turn` more than it already is; or a
 *  blank page of a size in points. */
export type PlanPage =
  | readonly ['p', file: number, page: number, turn: Turn]
  | readonly ['b', width: number, height: number];

/** One part is one file. */
export interface PagePlan {
  v: 1;
  parts: { name: string; pages: PlanPage[] }[];
}

/** The most pages in all a plan may make. */
export const MAX_PLAN_PAGES = 20_000;
/** The most files a plan may make. */
export const MAX_PLAN_PARTS = 2_000;
/** A part's name is cleaned when it is used; this only bounds it. */
export const MAX_PART_NAME = 1_000;
/** A PDF page's side, in points, may be from 3 to 14,400 (200 inches). */
export const MIN_SIDE = 3;
export const MAX_SIDE = 14_400;

const TURNS: readonly number[] = [0, 90, 180, 270];

const isIndex = (value: unknown, below: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= 0 &&
  value < below;

const isSide = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= MIN_SIDE &&
  value <= MAX_SIDE;

function parsePage(raw: unknown, files: number): PlanPage | null {
  if (!Array.isArray(raw)) return null;
  if (raw[0] === 'p' && raw.length === 4) {
    const [, file, page, turn] = raw as unknown[];
    if (!isIndex(file, files) || !isIndex(page, MAX_PLAN_PAGES)) return null;
    if (typeof turn !== 'number' || !TURNS.includes(turn)) return null;
    return ['p', file, page, turn as Turn];
  }
  if (raw[0] === 'b' && raw.length === 3) {
    const [, width, height] = raw as unknown[];
    if (!isSide(width) || !isSide(height)) return null;
    return ['b', width, height];
  }
  return null;
}

/**
 * A plan, if `raw` is a whole and sensible one for a job of `files` inputs;
 * else null. What is given back is built afresh, so nothing else that came
 * with it (other keys, a changed prototype) goes any further. No part is
 * empty, as a PDF needs a page.
 */
export function parsePlan(raw: unknown, files: number): PagePlan | null {
  try {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      return null;
    }
    const plan = raw as { v?: unknown; parts?: unknown };
    if (plan.v !== 1 || !Array.isArray(plan.parts)) return null;
    if (plan.parts.length < 1 || plan.parts.length > MAX_PLAN_PARTS) {
      return null;
    }
    const inputs = Number.isInteger(files) && files > 0 ? files : 0;
    const parts: PagePlan['parts'] = [];
    let total = 0;
    for (const rawPart of plan.parts as unknown[]) {
      if (typeof rawPart !== 'object' || rawPart === null) return null;
      const { name, pages } = rawPart as { name?: unknown; pages?: unknown };
      if (typeof name !== 'string' || name.length > MAX_PART_NAME) return null;
      if (!Array.isArray(pages) || pages.length < 1) return null;
      total += pages.length;
      if (total > MAX_PLAN_PAGES) return null;
      const checked: PlanPage[] = [];
      for (const rawPage of pages as unknown[]) {
        const page = parsePage(rawPage, inputs);
        if (!page) return null;
        checked.push(page);
      }
      parts.push({ name, pages: checked });
    }
    return { v: 1, parts };
  } catch {
    // A getter or proxy that throws is as wrong as any other bad shape.
    return null;
  }
}

/** What planOf needs of a Board's page: the same shape as BoardPage. */
export interface PlanSourcePage {
  key: string;
  /** The PDF it comes from, or null for a blank page. */
  doc: string | null;
  page: number;
  /** The turn given on the Board, on top of the page's own. */
  turn: Turn;
  /** Its size in points before the Board's turn. */
  size: readonly [number, number];
}

/** What planOf needs of a Board: the same shape as Board. */
export interface PlanSource {
  pages: readonly PlanSourcePage[];
  /** Keys of the pages a new part starts at. */
  cuts: readonly string[];
}

/** The Board's pages in the parts its cuts make. A cut at the first page,
 *  or at a page no longer there, makes none. */
export function boardParts<P extends PlanSourcePage>(board: {
  pages: readonly P[];
  cuts: readonly string[];
}): P[][] {
  const cuts = new Set(board.cuts);
  const parts: P[][] = [];
  for (const page of board.pages) {
    if (parts.length === 0 || cuts.has(page.key)) parts.push([]);
    parts[parts.length - 1].push(page);
  }
  return parts;
}

/**
 * The plan that saves what the Board shows. `files` are the job's inputs
 * in order, by the id of the PDF each was opened as; `names` names each part
 * in turn (see boardParts for how many there are). Null when the Board
 * can't be saved as it is: no pages, a page from a PDF that isn't an input,
 * or past the limits parsePlan keeps to.
 */
export function planOf(
  board: PlanSource,
  files: readonly string[],
  names: readonly string[],
): PagePlan | null {
  const place = new Map<string, number>();
  files.forEach((id, index) => {
    if (!place.has(id)) place.set(id, index);
  });
  const parts: PagePlan['parts'] = [];
  for (const [index, pages] of boardParts(board).entries()) {
    const planned: PlanPage[] = [];
    for (const page of pages) {
      const turn = TURNS.includes(page.turn) ? page.turn : 0;
      if (page.doc === null) {
        // A blank page has nothing on it to turn: its sides swap instead.
        const [width, height] = page.size;
        planned.push(
          turn === 90 || turn === 270
            ? ['b', height, width]
            : ['b', width, height],
        );
        continue;
      }
      const file = place.get(page.doc);
      if (file === undefined) return null;
      planned.push(['p', file, page.page, turn]);
    }
    parts.push({ name: names[index] ?? '', pages: planned });
  }
  // The plan is checked as main will check it, so the page learns now.
  return parsePlan(parts.length ? { v: 1, parts } : null, files.length);
}
