// Ways to cut one PDF into several. Each way gives the places a new part
// starts (a cut before that page), so the Board can show them and the
// person can change them by hand before saving. Odd and even pages aren't
// a run of pages, so they are given as parts of their own. Pages are
// counted from 0.
import { MAX_PLAN_PAGES } from './plan';

/** One part: the pages it holds, in order, and a bookmark's title if it was
 *  cut there. */
export interface SplitPart {
  pages: number[];
  title?: string;
}

/** A bookmark, as the outline gives it: depth counted from 1. */
export interface OutlineMark {
  title: string;
  page: number;
  level: number;
}

const whole = (n: unknown) => {
  const value = Math.floor(Number(n));
  return Number.isFinite(value) ? value : 0;
};

/** A count a PDF can have, so a wrong one can't make the work endless. */
const countOf = (count: unknown) =>
  Math.min(MAX_PLAN_PAGES, Math.max(0, whole(count)));

/** Cuts that can be used: inside the pages, not before the first, sorted,
 *  each once. */
export function cleanCuts(count: number, cuts: readonly number[]): number[] {
  const total = countOf(count);
  return [...new Set(cuts)]
    .filter((at) => Number.isInteger(at) && at > 0 && at < total)
    .sort((a, b) => a - b);
}

/** The parts that cuts make of `count` pages. */
export function partsAtCuts(
  count: number,
  cuts: readonly number[],
): SplitPart[] {
  const total = countOf(count);
  if (total === 0) return [];
  const starts = [0, ...cleanCuts(total, cuts), total];
  const parts: SplitPart[] = [];
  for (let i = 0; i + 1 < starts.length; i++) {
    const pages: number[] = [];
    for (let page = starts[i]; page < starts[i + 1]; page++) pages.push(page);
    parts.push({ pages });
  }
  return parts;
}

/** A cut after every `n` pages; every page on its own when `n` is 1. */
export function everyCuts(count: number, n: number): number[] {
  const total = countOf(count);
  const size = whole(n);
  if (size < 1) return [];
  const cuts: number[] = [];
  for (let at = size; at < total; at += size) cuts.push(at);
  return cuts;
}

/**
 * A cut at each bookmark down to `level` (1 is the top), named after it.
 * Bookmarks on the same page keep the first; the pages before the first
 * bookmark make a part with no title.
 */
export function outlineCuts(
  count: number,
  marks: readonly OutlineMark[],
  level: number,
): { at: number; title: string }[] {
  const total = countOf(count);
  const deepest = Math.max(1, whole(level));
  const byPage = new Map<number, string>();
  for (const mark of marks) {
    if (!Number.isInteger(mark.page) || mark.page < 0 || mark.page >= total) {
      continue;
    }
    if (whole(mark.level) > deepest || byPage.has(mark.page)) continue;
    byPage.set(mark.page, String(mark.title ?? ''));
  }
  return [...byPage]
    .map(([at, title]) => ({ at, title }))
    .sort((a, b) => a.at - b.at);
}

/** Parts cut at bookmarks, each with its bookmark's title. */
export function outlineParts(
  count: number,
  marks: readonly OutlineMark[],
  level: number,
): SplitPart[] {
  const cuts = outlineCuts(count, marks, level);
  const titles = new Map(cuts.map((cut) => [cut.at, cut.title]));
  return partsAtCuts(
    count,
    cuts.map((cut) => cut.at),
  ).map((part) => {
    const title = titles.get(part.pages[0]);
    return title === undefined ? part : { ...part, title };
  });
}

/** Odd pages (1, 3, 5 as people count) in one part, even in another. */
export function oddEvenParts(count: number): SplitPart[] {
  const total = countOf(count);
  const odd: number[] = [];
  const even: number[] = [];
  for (let page = 0; page < total; page++) {
    (page % 2 === 0 ? odd : even).push(page);
  }
  return [odd, even]
    .filter((pages) => pages.length > 0)
    .map((pages) => ({ pages }));
}

/**
 * Split at blank pages, which are left out, as they were only there to
 * separate. A run of blanks is one place to cut; blanks at either end make
 * no empty part. `drop` is every blank page, so the Board can show them as
 * going.
 */
export function blankCuts(
  count: number,
  blank: readonly boolean[],
): { cuts: number[]; drop: number[] } {
  const total = countOf(count);
  const cuts: number[] = [];
  const drop: number[] = [];
  let seenPage = false;
  let blanksFrom = -1;
  for (let page = 0; page < total; page++) {
    if (blank[page] === true) {
      drop.push(page);
      if (blanksFrom < 0) blanksFrom = page;
      continue;
    }
    // The cut goes where the blanks start, so they end the part before.
    if (blanksFrom >= 0 && seenPage) cuts.push(blanksFrom);
    blanksFrom = -1;
    seenPage = true;
  }
  return { cuts, drop };
}

/** The parts blank pages make, with the blank pages left out. */
export function blankParts(
  count: number,
  blank: readonly boolean[],
): SplitPart[] {
  const { cuts } = blankCuts(count, blank);
  return partsAtCuts(count, cuts)
    .map((part) => ({
      pages: part.pages.filter((page) => blank[page] !== true),
    }))
    .filter((part) => part.pages.length > 0);
}

/**
 * Cuts so each part's pages weigh at most `limit` (bytes, roughly: the
 * weights are estimates). A part is never empty, so one page heavier than
 * the limit is a part of its own; those are listed in `over` so the panel
 * can say that part will be bigger.
 */
export function sizeCuts(
  weights: readonly number[],
  limit: number,
): { cuts: number[]; over: number[] } {
  const most = Number(limit);
  const cuts: number[] = [];
  const over: number[] = [];
  if (!(most > 0)) return { cuts, over };
  let sum = 0;
  let start = 0;
  for (let page = 0; page < weights.length; page++) {
    const raw = Number(weights[page]);
    const weight = Number.isFinite(raw) && raw > 0 ? raw : 0;
    if (page > start && sum + weight > most) {
      cuts.push(page);
      start = page;
      sum = 0;
    }
    sum += weight;
    if (page === start && weight > most) over.push(page);
  }
  return { cuts, over };
}
