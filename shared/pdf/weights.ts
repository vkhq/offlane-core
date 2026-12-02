// How much of a PDF's file each of its pages takes, so a screen can say how
// big a part cut from it will be before it is saved, and cut parts under a
// size. A page's own things (its text, its pictures) count for it alone;
// things pages share (a font, a logo) are counted once in each part that
// has any page using them, as each saved part carries its own copy. What
// every part carries whatever its pages (the document's own facts and
// settings) is counted once per part too.
//
// The reader looks through a PDF a few pages at a time and says, for each
// object those pages use, its size and the first and last page using it;
// main gathers the parts into one answer for the page. Sizes are rough, and
// lean high: a part is never thought smaller than it will be by much.
//
// No Electron, Node, React or engine imports, so main, the page and the
// unit tests load it.

/** A size in bytes; whole, and one a file may have. */
const isBytes = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** One part of the reader's answer: the objects pages from `from` use, as
 *  [number, bytes, first page, last page], one after another. */
export interface WeightsPart {
  /** How many pages the PDF has. */
  pages: number;
  objects: number[];
  /** What every part carries whatever its pages; said in the first part
   *  only, else 0. */
  common: number;
  /** The page to go on from, or null when every page has been looked at. */
  next: number | null;
}

/** The most objects one part may tell of. */
export const MAX_PART_OBJECTS = 200_000;

/**
 * A part of the reader's answer as main checks it, built afresh, or null.
 * Pages must be from `from` on, and below the PDF's page count, which is
 * at most `most`.
 */
export function checkWeightsPart(
  raw: unknown,
  from: number,
  most: number,
): WeightsPart | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { pages, objects, common, next } = raw as Record<string, unknown>;
  if (!isBytes(pages) || pages > most || from >= Math.max(1, pages)) {
    return null;
  }
  if (!isBytes(common)) return null;
  if (next !== null && !(isBytes(next) && next > from && next < pages)) {
    return null;
  }
  if (
    !Array.isArray(objects) ||
    objects.length % 4 !== 0 ||
    objects.length > MAX_PART_OBJECTS * 4
  ) {
    return null;
  }
  const checked: number[] = [];
  for (let i = 0; i < objects.length; i += 4) {
    const [number, bytes, first, last] = objects.slice(i, i + 4) as unknown[];
    if (!isBytes(number) || number < 1 || !isBytes(bytes)) return null;
    if (!isBytes(first) || !isBytes(last)) return null;
    if (first < from || first > last || last >= pages) return null;
    checked.push(number, bytes, first, last);
  }
  return { pages, objects: checked, common, next };
}

/** What each page of a PDF takes, as a page is told it. */
export interface PageWeights {
  /** Each page's own bytes, by page from 0. */
  pages: number[];
  /** Bytes pages share: [bytes, first page, last page] using them. A part
   *  with any page from first to last is counted as carrying them. */
  shared: [number, number, number][];
  /** What every part carries whatever its pages. */
  common: number;
}

/** The most groups of shared bytes told to a page; more are folded
 *  together, which only makes parts seem bigger. */
export const MAX_SHARED = 4_000;

/** What a saved file has round its objects, whatever they are. */
export const FILE_OVERHEAD = 1_024;

/**
 * The parts of the reader's answer, gathered into what each page of a PDF
 * of `count` pages takes. An object told of by two parts takes the widest
 * range of pages; one used by a single page is that page's own.
 */
export function gatherWeights(
  parts: readonly WeightsPart[],
  count: number,
): PageWeights {
  const total = Math.max(0, Math.floor(count) || 0);
  const objects = new Map<number, [number, number, number]>();
  let common = 0;
  for (const part of parts) {
    common += part.common;
    const { objects: flat } = part;
    for (let i = 0; i + 3 < flat.length; i += 4) {
      const [number, bytes, first, last] = [
        flat[i],
        flat[i + 1],
        flat[i + 2],
        flat[i + 3],
      ];
      if (last >= total) continue;
      const known = objects.get(number);
      if (!known) objects.set(number, [bytes, first, last]);
      else {
        known[0] = Math.max(known[0], bytes);
        known[1] = Math.min(known[1], first);
        known[2] = Math.max(known[2], last);
      }
    }
  }
  const pages = Array.from({ length: total }, () => 0);
  const groups = new Map<string, [number, number, number]>();
  for (const [bytes, first, last] of objects.values()) {
    if (first === last) {
      pages[first] += bytes;
      continue;
    }
    const key = `${first}:${last}`;
    const group = groups.get(key);
    if (group) group[0] += bytes;
    else groups.set(key, [bytes, first, last]);
  }
  let shared = [...groups.values()];
  if (shared.length > MAX_SHARED) {
    // The biggest are kept as they are; the rest become one group over all
    // the pages they were used on, which every part is then thought to
    // carry. That leans high, never low.
    shared.sort((a, b) => b[0] - a[0]);
    const rest = shared.slice(MAX_SHARED - 1);
    shared = shared.slice(0, MAX_SHARED - 1);
    shared.push([
      rest.reduce((sum, [bytes]) => sum + bytes, 0),
      Math.min(...rest.map(([, first]) => first)),
      Math.max(...rest.map(([, , last]) => last)),
    ]);
  }
  shared.sort((a, b) => a[1] - b[1] || a[2] - b[2]);
  return { pages, shared, common };
}

/** The first place in `sorted` (ascending) not below `value`. */
function lowerBound(sorted: readonly number[], value: number): number {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** About how many bytes a file of `pages` (from 0, any order) would be. */
export function partBytes(
  weights: PageWeights,
  pages: readonly number[],
): number {
  if (pages.length === 0) return 0;
  const sorted = [...pages].sort((a, b) => a - b);
  let bytes = FILE_OVERHEAD + weights.common;
  for (const page of sorted) bytes += weights.pages[page] ?? 0;
  for (const [shared, first, last] of weights.shared) {
    const at = lowerBound(sorted, first);
    if (at < sorted.length && sorted[at] <= last) bytes += shared;
  }
  return bytes;
}

/**
 * Cuts so each part of the PDF's pages, in order, comes to at most `limit`
 * bytes as partBytes reckons it. A part is never empty, so a page bigger
 * than the limit on its own is a part by itself; such pages are listed in
 * `over`, so the screen can say those parts will be bigger.
 */
export function sizeCutsOf(
  weights: PageWeights,
  limit: number,
): { cuts: number[]; over: number[] } {
  const most = Number(limit);
  const cuts: number[] = [];
  const over: number[] = [];
  const count = weights.pages.length;
  if (!(most > 0) || count === 0) return { cuts, over };
  // Shared bytes by the page they start on, so each is added once, as the
  // part reaches it; those begun before a part starts are added as it
  // starts.
  const { shared } = weights;
  const startingAt = new Map<number, number>();
  for (const [bytes, first] of shared) {
    startingAt.set(first, (startingAt.get(first) ?? 0) + bytes);
  }
  const carriedInto = (start: number) => {
    let bytes = 0;
    for (const [size, first, last] of shared) {
      if (first < start && last >= start) bytes += size;
    }
    return bytes;
  };
  const base = FILE_OVERHEAD + weights.common;
  let start = 0;
  let sum = base;
  for (let page = 0; page < count; page++) {
    const adds = (weights.pages[page] ?? 0) + (startingAt.get(page) ?? 0);
    if (page > start && sum + adds > most) {
      cuts.push(page);
      start = page;
      sum = base + carriedInto(page) + (weights.pages[page] ?? 0);
      sum += startingAt.get(page) ?? 0;
    } else sum += adds;
    // A part already over on its first page is cut again at the next, as
    // anything more would only add to it: the big page is alone.
    if (page === start && sum > most) over.push(page);
  }
  return { cuts, over };
}
