// SPDX-License-Identifier: GPL-3.0-or-later
// What Crop Pages makes of the box drawn over a PDF's pages: which pages it
// crops, how they are laid on each other to draw it, where the box may go
// and how the keys and the margin fields move it, the box round what the
// pages have on them, Undo and Redo, what the main button says and why it
// can't be pressed, what a run sends, and the handler's check of it.
// Pure, so the page, the handler and the tests all load it.
//
// The box is kept in points from the top left corner of the pages as they
// are seen, the same place on each of them: pages are laid on each other
// by their top left corners. On a page smaller than the box, the part of
// the box on the page is what is kept.

import { type Box, MIN_CROP } from '../../../shared/pdf/jobs';
import { MAX_PLAN_PAGES } from '../../../shared/pdf/plan';

export { MIN_CROP };

/** Added to the file's name when nothing else is typed. */
export const SUFFIX = '-cropped';

/** A page's width and height as it is seen, in points. */
export type Size = readonly [number, number];

/** A file's name without ".pdf", as the saved one is named after it. */
export const stemOf = (name: string) => name.replace(/\.pdf$/i, '');

/** The name the saved file has when the field is left empty. */
export const nameFor = (name: string | undefined) =>
  `${stemOf(name ?? 'PDF')}${SUFFIX}`;

/** The file the box belongs to, as History opens it again: its name, size
 *  and page count, as no id outlives the tab. */
export const markOf = (name: string, bytes: number, pages: number) =>
  `${name}\n${bytes}\n${pages}`;

// Which pages.

export type Which = 'all' | 'odd' | 'even' | 'chosen';

/** The choices, as the panel shows them. */
export const WHICH: readonly { id: Which; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'odd', label: 'Odd' },
  { id: 'even', label: 'Even' },
  { id: 'chosen', label: 'Chosen' },
];

/** Whether a value is one of the choices, as kept with the tab. */
export const isWhich = (value: unknown): value is Which =>
  WHICH.some(({ id }) => id === value);

/** The pages cropped, from 0, in order: odd and even as people count
 *  them, from 1; `chosen` as typed. */
export function pagesOf(
  which: Which,
  count: number,
  chosen: readonly number[] = [],
): number[] {
  const all = Array.from({ length: Math.max(0, count) }, (_, i) => i);
  switch (which) {
    case 'odd':
      return all.filter((page) => page % 2 === 0);
    case 'even':
      return all.filter((page) => page % 2 === 1);
    case 'chosen':
      return [...new Set(chosen)]
        .filter((page) => Number.isInteger(page) && page >= 0 && page < count)
        .sort((a, b) => a - b);
    default:
      return all;
  }
}

// The pages laid on each other.

/** The most pages laid on each other to draw the box over: more would be
 *  slow to draw and no clearer. */
export const STACK_MOST = 12;

/** The pages laid on each other: all of them when there are few, else
 *  `most` spread evenly from the first to the last. */
export function stackOf(pages: readonly number[], most = STACK_MOST): number[] {
  if (pages.length <= most) return [...pages];
  if (most <= 1) return pages.slice(0, Math.max(0, most));
  const step = (pages.length - 1) / (most - 1);
  return [
    ...new Set(
      Array.from({ length: most }, (_, i) => pages[Math.round(i * step)]),
    ),
  ];
}

/** A4, for pages whose sizes are missing or make no sense. */
const A4: Size = [595, 842];

const sane = (size: Size | undefined): size is Size =>
  !!size &&
  Number.isFinite(size[0]) &&
  size[0] > 0 &&
  Number.isFinite(size[1]) &&
  size[1] > 0;

/** How large the pages laid on each other are: as wide as the widest and
 *  as tall as the tallest. */
export function stackSize(sizes: readonly (Size | undefined)[]): Size {
  const usable = sizes.filter(sane);
  if (usable.length === 0) return A4;
  return [
    Math.max(...usable.map(([w]) => w)),
    Math.max(...usable.map(([, h]) => h)),
  ];
}

// The box.

/** The whole of the pages laid on each other: nothing cut. */
export const wholeOf = (size: Size): Box => [0, 0, size[0], size[1]];

const finite = (value: number, or: number) =>
  Number.isFinite(value) ? value : or;

/** A box kept within `size`, no smaller than `MIN_CROP` a side: made
 *  smaller first, then moved the least it can. */
export function keptIn(box: Box, size: Size): Box {
  const [pw, ph] = sane(size) ? size : A4;
  const w = Math.min(pw, Math.max(MIN_CROP, finite(box[2], pw)));
  const h = Math.min(ph, Math.max(MIN_CROP, finite(box[3], ph)));
  const x = Math.min(pw - w, Math.max(0, finite(box[0], 0)));
  const y = Math.min(ph - h, Math.max(0, finite(box[1], 0)));
  return [x, y, w, h];
}

/** The part of `box` on a page of `size`, or null when that is thinner
 *  than `MIN_CROP` either way, as the job takes it. */
export function partOn(box: Box, size: Size): Box | null {
  const x0 = Math.max(0, box[0]);
  const y0 = Math.max(0, box[1]);
  const x1 = Math.min(size[0], box[0] + box[2]);
  const y1 = Math.min(size[1], box[1] + box[3]);
  if (!(x1 - x0 >= MIN_CROP) || !(y1 - y0 >= MIN_CROP)) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

/** How near, in points, a side counts as the page's own edge: a drag that
 *  ends a hair inside it cuts nothing anyone could see. */
const HAIR = 0.5;

/** Whether `box` cuts anything from a page of `size`. */
export const cutsFrom = (box: Box, size: Size): boolean =>
  box[0] > HAIR ||
  box[1] > HAIR ||
  box[0] + box[2] < size[0] - HAIR ||
  box[1] + box[3] < size[1] - HAIR;

// Margins, as the panel's fields give them.

/** A side of the box. */
export type Side = 'top' | 'bottom' | 'left' | 'right';

export const SIDES: readonly { id: Side; label: string }[] = [
  { id: 'top', label: 'Top' },
  { id: 'bottom', label: 'Bottom' },
  { id: 'left', label: 'Left' },
  { id: 'right', label: 'Right' },
];

/** Millimetres in a point. */
const MM = 25.4 / 72;

/** Points as millimetres, to a tenth. */
export const toMillimetres = (points: number) =>
  Math.round(points * MM * 10) / 10;

/** Millimetres as points. */
export const toPoints = (millimetres: number) => millimetres / MM;

/** How far in from each edge of the pages laid on each other the box is,
 *  in millimetres. */
export function marginsOf(box: Box, size: Size): Record<Side, number> {
  return {
    top: toMillimetres(box[1]),
    bottom: toMillimetres(size[1] - box[1] - box[3]),
    left: toMillimetres(box[0]),
    right: toMillimetres(size[0] - box[0] - box[2]),
  };
}

/** The box with one side `millimetres` in from its edge, the side across
 *  from it staying where it is; never so far it passes that side. */
export function withMargin(
  box: Box,
  side: Side,
  millimetres: number,
  size: Size,
): Box {
  const [x, y, w, h] = box;
  const [pw, ph] = size;
  const want = Math.max(0, toPoints(finite(millimetres, 0)));
  switch (side) {
    case 'top': {
      const top = Math.min(want, y + h - MIN_CROP);
      return keptIn([x, top, w, y + h - top], size);
    }
    case 'bottom':
      return keptIn([x, y, w, Math.max(MIN_CROP, ph - want - y)], size);
    case 'left': {
      const left = Math.min(want, x + w - MIN_CROP);
      return keptIn([left, y, x + w - left, h], size);
    }
    default:
      return keptIn([x, y, Math.max(MIN_CROP, pw - want - x), h], size);
  }
}

// Trimming white margins.

/** The box round what the pages have on them: round every page's ink
 *  together, as they lie on each other. Null when none has any. */
export function trimmed(inks: readonly (Box | null)[]): Box | null {
  const found = inks.filter((ink): ink is Box => ink !== null);
  if (found.length === 0) return null;
  const x0 = Math.min(...found.map(([x]) => x));
  const y0 = Math.min(...found.map(([, y]) => y));
  const x1 = Math.max(...found.map(([x, , w]) => x + w));
  const y1 = Math.max(...found.map(([, y, , h]) => y + h));
  return [x0, y0, x1 - x0, y1 - y0];
}

/** Said when every page looked at is blank. */
export const ALL_BLANK =
  'These pages look blank, so there’s nothing to trim to.';

// Keys.

/** How far an arrow moves the box, and with ⇧, in points. */
export const NUDGE = 1;
export const BIG_NUDGE = 10;

export interface BoxPress {
  key: string;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

const ARROWS: Record<string, readonly [number, number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/**
 * The box after a key, or null for a key that isn't the box's: the arrows
 * move it, ⌥ and the arrows move its right and bottom edges, ⇧ ten points
 * at a time. Kept within `size`.
 */
export function boxKey(press: BoxPress, box: Box, size: Size): Box | null {
  const arrow = ARROWS[press.key];
  if (!arrow || press.meta) return null;
  const by = press.shift ? BIG_NUDGE : NUDGE;
  const [dx, dy] = arrow;
  const [x, y, w, h] = box;
  if (press.alt) {
    return keptIn(
      [
        x,
        y,
        Math.min(size[0] - x, Math.max(MIN_CROP, w + dx * by)),
        Math.min(size[1] - y, Math.max(MIN_CROP, h + dy * by)),
      ],
      size,
    );
  }
  return keptIn([x + dx * by, y + dy * by, w, h], size);
}

// Undo and Redo.

export interface BoxHistory {
  past: Box[];
  now: Box;
  future: Box[];
  /** What each step in `past` did, as Undo names it: the latest last. */
  words: string[];
  /** What each step in `future` did, the next first. */
  redoWords: string[];
}

/** The most steps kept to undo. */
export const UNDO_STEPS = 100;

export const historyOf = (box: Box): BoxHistory => ({
  past: [],
  now: box,
  future: [],
  words: [],
  redoWords: [],
});

const sameBox = (a: Box, b: Box) =>
  a.every((side, i) => Math.abs(side - b[i]) < 0.01);

/** The box changed to `box` by something named `words`: "Move Box". The
 *  same history when nothing changed. */
export function changed(
  history: BoxHistory,
  box: Box,
  words: string,
): BoxHistory {
  if (sameBox(history.now, box)) return history;
  return {
    past: [...history.past, history.now].slice(-UNDO_STEPS),
    now: box,
    future: [],
    words: [...history.words, words].slice(-UNDO_STEPS),
    redoWords: [],
  };
}

export function undo(history: BoxHistory): BoxHistory {
  const before = history.past.at(-1);
  if (!before) return history;
  return {
    past: history.past.slice(0, -1),
    now: before,
    future: [history.now, ...history.future],
    words: history.words.slice(0, -1),
    redoWords: [history.words.at(-1) ?? 'Change', ...history.redoWords],
  };
}

export function redo(history: BoxHistory): BoxHistory {
  const [next, ...rest] = history.future;
  if (!next) return history;
  return {
    past: [...history.past, history.now],
    now: next,
    future: rest,
    words: [...history.words, history.redoWords[0] ?? 'Change'],
    redoWords: history.redoWords.slice(1),
  };
}

/** "Undo Move Box", or null with nothing to undo. */
export const undoTitle = (history: BoxHistory): string | null =>
  history.past.length > 0 ? `Undo ${history.words.at(-1) ?? 'Change'}` : null;

export const redoTitle = (history: BoxHistory): string | null =>
  history.future.length > 0 ? `Redo ${history.redoWords[0] ?? 'Change'}` : null;

const isPointsIn = (value: unknown, low: number) =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= low &&
  value <= 14_400;

/** A box kept with the tab, if it is one; else null. */
export function readBox(raw: unknown): Box | null {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  const [x, y, w, h] = raw as unknown[];
  if (!isPointsIn(x, 0) || !isPointsIn(y, 0)) return null;
  if (!isPointsIn(w, MIN_CROP) || !isPointsIn(h, MIN_CROP)) return null;
  return [x as number, y as number, w as number, h as number];
}

/** The history kept with the tab, if it is one; else a fresh one from
 *  `box`. A kept one keeps only its box: the steps before it were of
 *  another time. */
export function readHistory(raw: unknown, box: Box): BoxHistory {
  const kept =
    typeof raw === 'object' && raw !== null
      ? readBox((raw as { now?: unknown }).now)
      : null;
  return historyOf(kept ?? box);
}

// The main button.

/** "Crop 1 Page", "Crop 12 Pages"; "Crop" with none. */
export function mainLabel(count: number): string {
  if (count <= 0) return 'Crop';
  return `Crop ${count} ${count === 1 ? 'Page' : 'Pages'}`;
}

/** What a save did, for its strip and History: "12 pages cropped". */
export const doneWords = (count: number) =>
  `${count} ${count === 1 ? 'page' : 'pages'} cropped`;

/** Why the main button is off with no pages chosen. */
export const NO_PAGES = 'Choose the pages to crop first.';
/** Why it is off while a typed range can't be read. */
export const BAD_RANGE = 'Fix the pages typed first.';
/** Why it is off with the box round all of every page. */
export const NOTHING_CUT =
  'Drag the box’s edges in to choose the part of the pages to keep.';

/** Why it is off while the box leaves almost nothing of a page. */
export const missesPage = (label: string) =>
  `The box leaves almost nothing of page ${label}. Make it larger, or leave that page out.`;

/** The line under the main button: what cropping does, and doesn't. */
export const HIDDEN =
  'The part outside the box is hidden, not removed: it stays in the file, and some apps can show it again.';

/**
 * Why the main button is off, or '' when it can be pressed. `sizes` are
 * the pages' sizes as seen, by page; `labels`, what each is called.
 */
export function saveReason(
  pages: readonly number[],
  box: Box,
  sizes: readonly (Size | undefined)[],
  labels: readonly string[],
  rangeOk = true,
): string {
  if (!rangeOk) return BAD_RANGE;
  if (pages.length === 0) return NO_PAGES;
  let cuts = false;
  for (const page of pages) {
    const size = sizes[page];
    if (!sane(size)) continue;
    if (!partOn(box, size)) return missesPage(labels[page] ?? `${page + 1}`);
    if (cutsFrom(box, size)) cuts = true;
  }
  return cuts ? '' : NOTHING_CUT;
}

// What a run sends.

/** A hundredth of a point is finer than anything drawn. */
const fine = (value: number) => Math.round(value * 100) / 100;

/** What a save of the box on `pages` would make, as a short text: two
 *  saves of the same are the same text. */
export const workOf = (pages: readonly number[], box: Box) =>
  JSON.stringify({ pages, box: box.map(fine) });

/** The values a run is given. */
export function runValues(
  pages: readonly number[],
  box: Box,
  name: string,
): { crop: string; name: string } {
  return { crop: workOf(pages, box), name: name.trim() };
}

/** Said by the handler when what the page sent can't be read. */
export const UNREADABLE =
  'The box drawn couldn’t be read. Draw it again, then save.';

/**
 * What a run was sent, checked whole: the pages, from 0, each once and at
 * most as many as a PDF may have, and the box, no smaller than a sliver.
 * Null for anything else. The page may be hostile: only what a screen
 * makes gets through.
 */
export function readWork(text: unknown): { pages: number[]; box: Box } | null {
  if (typeof text !== 'string' || text === '' || text.length > 400_000) {
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { pages, box } = raw as { pages?: unknown; box?: unknown };
  const checked = readBox(box);
  if (!checked || !Array.isArray(pages)) return null;
  if (pages.length === 0 || pages.length > MAX_PLAN_PAGES) return null;
  const seen = new Set<number>();
  for (const page of pages as unknown[]) {
    if (
      typeof page !== 'number' ||
      !Number.isInteger(page) ||
      page < 0 ||
      page >= MAX_PLAN_PAGES ||
      seen.has(page)
    ) {
      return null;
    }
    seen.add(page);
  }
  return { pages: [...seen], box: checked };
}
