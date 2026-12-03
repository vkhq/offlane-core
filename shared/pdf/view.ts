// Where the Viewer draws its pages: one below another, each centred, at the
// size the zoom gives, with the space round them fixed in pixels. Like the
// Board, everything is measured from the pages' sizes, never from the
// screen, so a long PDF knows where every page is while only those near the
// view are drawn.
//
// A place in the PDF is kept as a page and how far into it the view is, so
// zooming, resizing the window or reopening a tab comes back to the same
// words, not to the same number of pixels from the top.
//
// No Electron, Node, React or engine imports, so the page and the unit tests
// load it.

import { type PageWidth, widthFor } from './pageUrl';
import type { Turn } from './types';

/** Room round the pages and between them, in CSS pixels, at every zoom. */
export const VIEW_SPACE = {
  side: 24,
  top: 24,
  between: 16,
  bottom: 48,
} as const;

/** The smallest and largest a page is drawn: a quarter of its size in
 *  points, and four times it. One point is one CSS pixel at 100%, as on a
 *  Mac. */
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 4;

/** What + and − step through. */
export const zoomSteps = [
  0.25, 0.33, 0.5, 0.67, 0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4,
] as const;

/** How the person chose the zoom: to fit the window's width, to fit a
 *  whole page, or a size of their own. A fit is worked out again as the
 *  window changes. */
export type ZoomChoice = 'width' | 'page' | number;

/** One page as the Viewer needs it: its size as the file shows it, in
 *  points, and what has been added to its turn. */
export interface ViewPage {
  size: readonly [number, number];
  turn: Turn;
}

/** A size in CSS pixels. */
export interface ViewSize {
  width: number;
  height: number;
}

/** A page's box as it is seen, turn included, in CSS pixels from the top
 *  left of everything the Viewer scrolls. */
export interface ViewBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ViewLayout {
  /** CSS pixels to a point. */
  scale: number;
  boxes: ViewBox[];
  /** How wide and tall everything is: at least the view's width. */
  width: number;
  height: number;
  /** The view it was laid out for. */
  view: ViewSize;
}

/** A4, for a page whose size is missing or makes no sense. */
const fallback: readonly [number, number] = [595, 842];

const sane = (side: number) => Number.isFinite(side) && side > 0;

/** A page's width and height as it is seen, in points, turn included. */
export function shownSize(page: ViewPage): [number, number] {
  const [w, h] =
    sane(page.size[0]) && sane(page.size[1]) ? page.size : fallback;
  return page.turn === 90 || page.turn === 270 ? [h, w] : [w, h];
}

/** A zoom kept between the smallest and the largest; anything that isn't
 *  a number is 100%. */
export function clampScale(scale: number): number {
  if (!Number.isFinite(scale)) return 1;
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, scale));
}

/** The middle value, for sizes: the lower of the two middles. */
function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
}

/**
 * The size the fits are made for: the widest and the tallest page, leaving
 * out the odd one much larger than most (a fold-out map in a report), which
 * would otherwise make every other page small. That one is then wider than
 * the view, and scrolls.
 */
export function typicalSize(pages: readonly ViewPage[]): [number, number] {
  if (pages.length === 0) return [...fallback];
  const sizes = pages.map(shownSize);
  const largest = (side: 0 | 1) => {
    const all = sizes.map((size) => size[side]);
    const limit = median(all) * 1.5;
    return Math.max(...all.filter((value) => value <= limit));
  };
  return [largest(0), largest(1)];
}

/** The tallest the pages may be laid out, in CSS pixels: a browser can't
 *  draw or scroll an element much taller than about 33 million. */
export const HEIGHT_LIMIT = 30_000_000;

/**
 * The largest scale these pages can be shown at: 400%, or less for a PDF
 * so long that its pages laid out larger would pass `HEIGHT_LIMIT`, and
 * the last of them couldn't be reached.
 */
export function scaleLimit(pages: readonly ViewPage[]): number {
  const tall = pages.reduce((sum, page) => sum + shownSize(page)[1], 0);
  if (tall <= 0) return ZOOM_MAX;
  const room =
    HEIGHT_LIMIT -
    VIEW_SPACE.top -
    VIEW_SPACE.bottom -
    pages.length * VIEW_SPACE.between;
  return Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, room / tall));
}

/**
 * The scale a zoom choice comes to in a view of `view`: a fit is the
 * scale at which the typical page fills the view's width, or is wholly in
 * view. Before the view has a size, it is 100%. Never past what the pages
 * can be shown at (`scaleLimit`).
 */
export function scaleFor(
  pages: readonly ViewPage[],
  choice: ZoomChoice,
  view: ViewSize,
): number {
  const most = scaleLimit(pages);
  const within = (scale: number) => Math.min(most, clampScale(scale));
  if (typeof choice === 'number') return within(choice);
  if (!(view.width > 0)) return within(1);
  const [w, h] = typicalSize(pages);
  const across = (view.width - 2 * VIEW_SPACE.side) / w;
  if (choice === 'width') return within(across);
  const down = (view.height - 2 * VIEW_SPACE.between) / h;
  return within(Math.min(across, view.height > 0 ? down : across));
}

/** Lays the pages out one under another at `scale`, in a view of `view`. */
export function layoutOf(
  pages: readonly ViewPage[],
  scale: number,
  view: ViewSize,
): ViewLayout {
  const sizes = pages.map((page) => {
    const [w, h] = shownSize(page);
    return { w: w * scale, h: h * scale };
  });
  const widest = sizes.reduce((most, size) => Math.max(most, size.w), 0);
  const width = Math.max(view.width, widest + 2 * VIEW_SPACE.side);
  const boxes: ViewBox[] = [];
  let y = VIEW_SPACE.top;
  for (const { w, h } of sizes) {
    boxes.push({ x: (width - w) / 2, y, w, h });
    y += h + VIEW_SPACE.between;
  }
  const height =
    boxes.length === 0 ? 0 : y - VIEW_SPACE.between + VIEW_SPACE.bottom;
  return { scale, boxes, width, height, view };
}

/** The furthest the view can scroll each way. */
export const maxScroll = (layout: ViewLayout) => ({
  top: Math.max(0, layout.height - layout.view.height),
  left: Math.max(0, layout.width - layout.view.width),
});

/** A scroll kept within what can be scrolled. */
export function clampScroll(
  layout: ViewLayout,
  scroll: { top: number; left: number },
): { top: number; left: number } {
  const most = maxScroll(layout);
  const within = (value: number, top: number) =>
    Number.isFinite(value) ? Math.min(top, Math.max(0, value)) : 0;
  return {
    top: within(scroll.top, most.top),
    left: within(scroll.left, most.left),
  };
}

/** Where page `i`'s part of the Viewer starts: the bottom of the page
 *  before it, so the space above a page is part of that page. */
const startOf = (layout: ViewLayout, i: number) => {
  const before = layout.boxes[i - 1];
  return before ? before.y + before.h : 0;
};

/** The page whose part of the Viewer holds `y`: the page itself, or the
 *  space above it. Past the end, the last page. */
export function pageAt(layout: ViewLayout, y: number): number {
  const { boxes } = layout;
  if (boxes.length === 0) return 0;
  // The last page whose part starts at or above y, found by halves.
  let low = 0;
  let high = boxes.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (startOf(layout, middle) <= y) low = middle;
    else high = middle - 1;
  }
  return low;
}

/**
 * A place in the PDF that holds at any zoom and width: the page at the top
 * of the view, and how far into it the top is, as a share of the page's
 * height (or, below 0, of the space above it); and across, where the
 * middle of the view is, as a share of the page's width.
 */
export interface ViewPlace {
  page: number;
  y: number;
  x: number;
}

/** The place a view scrolled to `scroll` shows. */
export function placeAt(
  layout: ViewLayout,
  scroll: { top: number; left: number },
): ViewPlace {
  if (layout.boxes.length === 0) return { page: 0, y: 0, x: 0.5 };
  const page = pageAt(layout, scroll.top);
  const box = layout.boxes[page];
  const space = box.y - startOf(layout, page);
  const y =
    scroll.top < box.y
      ? space > 0
        ? (scroll.top - box.y) / space
        : 0
      : (scroll.top - box.y) / box.h;
  const middle = scroll.left + layout.view.width / 2;
  return { page, y, x: (middle - box.x) / box.w };
}

/** Where to scroll to show `place`: as near as the Viewer can come. */
export function scrollTo(
  layout: ViewLayout,
  place: ViewPlace,
): { top: number; left: number } {
  if (layout.boxes.length === 0) return { top: 0, left: 0 };
  const page = Math.max(0, Math.min(layout.boxes.length - 1, place.page));
  const box = layout.boxes[page];
  const space = box.y - startOf(layout, page);
  const top = place.y < 0 ? box.y + place.y * space : box.y + place.y * box.h;
  const left = box.x + place.x * box.w - layout.view.width / 2;
  return clampScroll(layout, { top, left });
}

/** Where to scroll to bring page `page` to the top, with a little of the
 *  space above it showing. */
export function scrollToPage(layout: ViewLayout, page: number): number {
  const box = layout.boxes[page];
  if (!box || page === 0) return 0;
  return clampScroll(layout, {
    top: box.y - VIEW_SPACE.between / 2,
    left: 0,
  }).top;
}

/**
 * Where to scroll so that `point`, in the view, stays over the same spot
 * of the same page when the layout changes from `before` to `after`: what
 * a pinch or a click on + does, about the fingers or the view's middle.
 */
export function zoomAbout(
  before: ViewLayout,
  scroll: { top: number; left: number },
  point: { x: number; y: number },
  after: ViewLayout,
): { top: number; left: number } {
  if (before.boxes.length === 0 || after.boxes.length === 0)
    return { top: 0, left: 0 };
  const y = scroll.top + point.y;
  const x = scroll.left + point.x;
  const page = Math.min(pageAt(before, y), after.boxes.length - 1);
  const was = before.boxes[page];
  const now = after.boxes[page];
  const down = (y - was.y) / was.h;
  const across = (x - was.x) / was.w;
  return clampScroll(after, {
    top: now.y + down * now.h - point.y,
    left: now.x + across * now.w - point.x,
  });
}

/** The pages to draw: `first` to `last`, `last` not included. Those from
 *  `seenFirst` to `seenLast` are in view; the rest are just beyond it. */
export interface ViewWindow {
  first: number;
  last: number;
  seenFirst: number;
  seenLast: number;
}

/**
 * The pages to draw for a view from `top`: those in view, and up to
 * `beyond` on each side within a view's height of it, so scrolling a
 * little finds them drawn and a long PDF draws only a few.
 */
export function windowOf(
  layout: ViewLayout,
  top: number,
  beyond = 3,
): ViewWindow {
  const { boxes } = layout;
  if (boxes.length === 0)
    return { first: 0, last: 0, seenFirst: 0, seenLast: 0 };
  const view = Math.max(0, layout.view.height);
  const bottom = top + view;
  let seenFirst = pageAt(layout, top);
  // The space above a page is not the page: one only just past the top is
  // not in view.
  if (
    boxes[seenFirst].y + boxes[seenFirst].h <= top &&
    seenFirst + 1 < boxes.length
  )
    seenFirst++;
  let seenLast = seenFirst + 1;
  while (seenLast < boxes.length && boxes[seenLast].y < bottom) seenLast++;
  let first = seenFirst;
  while (
    first > 0 &&
    seenFirst - first < beyond &&
    boxes[first - 1].y + boxes[first - 1].h > top - view
  )
    first--;
  let last = seenLast;
  while (
    last < boxes.length &&
    last - seenLast < beyond &&
    boxes[last].y < bottom + view
  )
    last++;
  return { first, last, seenFirst, seenLast };
}

/** A page the Viewer was just sent to, and where it scrolled to send it
 *  there. */
export interface WentTo {
  page: number;
  top: number;
}

/**
 * The page the view is on, as "3 / 12" says it: the one the Viewer was
 * sent to while the view is still where it went; otherwise the page that
 * fills most of the view, the earlier one when two fill it alike. A page
 * sent to near the end may not come to the top, and is still the one.
 */
export function pageShown(
  layout: ViewLayout,
  top: number,
  went?: WentTo | null,
): number {
  const { boxes } = layout;
  if (boxes.length === 0) return 0;
  if (went && went.page < boxes.length && Math.abs(went.top - top) < 1)
    return went.page;
  const bottom = top + Math.max(0, layout.view.height);
  let best = pageAt(layout, top);
  let most = -1;
  for (let i = best; i < boxes.length && boxes[i].y < bottom; i++) {
    const box = boxes[i];
    const seen = Math.min(bottom, box.y + box.h) - Math.max(top, box.y);
    if (seen > most + 0.5) {
      most = seen;
      best = i;
    }
  }
  return best;
}

/** The next zoom step up (`by` 1) or down (-1) from `scale`, which stays
 *  at the ends. A scale between steps goes to the next step its way. */
export function stepZoom(scale: number, by: 1 | -1): number {
  const now = clampScale(scale);
  if (by > 0) return zoomSteps.find((step) => step > now * 1.001) ?? ZOOM_MAX;
  return (
    [...zoomSteps].reverse().find((step) => step < now * 0.999) ?? ZOOM_MIN
  );
}

/** How much a pinch's scroll changes the scale: a whole step for a firm
 *  pinch, little for a light one. */
const PINCH_RATE = 0.01;

/** The scale after a pinch, which a Mac's trackpad sends as a scroll with
 *  ⌃ held: up (below 0) grows the page. */
export function pinched(scale: number, delta: number): number {
  if (!Number.isFinite(delta)) return clampScale(scale);
  return clampScale(scale * Math.exp(-delta * PINCH_RATE));
}

/** A zoom as the bar says it. */
export const percent = (scale: number) =>
  `${Math.round(clampScale(scale) * 100)}%`;

/** A page's picture before it is turned, centred in its box and then
 *  turned by `turn` to fill it, and the width to ask it at to be sharp on
 *  this screen. Past the largest width there is, the largest is scaled. */
export function pictureFor(
  box: { w: number; h: number },
  turn: Turn,
  pixelRatio = 1,
): { width: number; height: number; ask: PageWidth } {
  const across = turn === 90 || turn === 270;
  const width = across ? box.h : box.w;
  const height = across ? box.w : box.h;
  return { width, height, ask: widthFor(width, pixelRatio) };
}

/** What the page field takes: a page's number, or the PDF's own label for
 *  it ("iv"). Gives the page from 0, or null for anything else. */
export function pageFromField(
  text: string,
  labels: readonly string[],
): number | null {
  const typed = text.trim();
  if (!typed) return null;
  // The PDF's own labels first, as they are what is shown under pages.
  const byLabel = labels.findIndex(
    (label) => label.toLowerCase() === typed.toLowerCase(),
  );
  if (byLabel >= 0) return byLabel;
  if (!/^[0-9]{1,6}$/.test(typed)) return null;
  const number = Number(typed);
  return number >= 1 && number <= labels.length ? number - 1 : null;
}

/** What a key does in the Viewer. */
export type ViewerAction =
  | { do: 'go'; page: number }
  | { do: 'zoom'; by: 1 | -1 }
  | { do: 'zoom-to'; zoom: ZoomChoice };

export interface ViewerPress {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
}

/**
 * What a key pressed in the Viewer does, or null when it is left to the
 * scrolling and the app. Only keys with no ⌘, ⌃ or ⌥: ⌘+ and ⌘− stay the
 * app's own zoom. ← and → turn pages unless the pages are wider than the
 * view, when they scroll it across.
 */
export function viewerKey(
  press: ViewerPress,
  state: { page: number; count: number; wide: boolean },
): ViewerAction | null {
  if (press.metaKey || press.ctrlKey || press.altKey) return null;
  const { page, count, wide } = state;
  if (count <= 0) return null;
  const go = (to: number) => ({
    do: 'go' as const,
    page: Math.max(0, Math.min(count - 1, to)),
  });
  switch (press.key) {
    case 'PageDown':
      return go(page + 1);
    case 'PageUp':
      return go(page - 1);
    case 'ArrowRight':
      return wide ? null : go(page + 1);
    case 'ArrowLeft':
      return wide ? null : go(page - 1);
    case 'Home':
      return go(0);
    case 'End':
      return go(count - 1);
    case '+':
    case '=':
      return { do: 'zoom', by: 1 };
    case '-':
      return { do: 'zoom', by: -1 };
    case '0':
      return { do: 'zoom-to', zoom: 1 };
    default:
      return null;
  }
}

/** How the Viewer was left, kept with the tab so it opens there again. */
export interface ViewerView {
  zoom: ZoomChoice;
  place: ViewPlace;
  /** Whether the column of thumbnails shows. */
  strip: boolean;
}

/** The first page at the top, with the space above it showing. */
export const firstView: ViewerView = {
  zoom: 'width',
  place: { page: 0, y: -1, x: 0.5 },
  strip: true,
};

/**
 * A view kept with a tab, read back: anything it doesn't make sense of is
 * the first view's, so a damaged or old session still opens. A page past
 * the end is the last page.
 */
export function readView(raw: unknown, count: number): ViewerView {
  if (typeof raw !== 'object' || raw === null) return firstView;
  const saved = raw as Partial<Record<keyof ViewerView, unknown>>;
  const zoom: ZoomChoice =
    saved.zoom === 'width' || saved.zoom === 'page'
      ? saved.zoom
      : typeof saved.zoom === 'number' && Number.isFinite(saved.zoom)
        ? clampScale(saved.zoom)
        : firstView.zoom;
  const place = (
    typeof saved.place === 'object' && saved.place !== null ? saved.place : {}
  ) as Partial<Record<keyof ViewPlace, unknown>>;
  const within = (value: unknown, low: number, high: number, or: number) =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(high, Math.max(low, value))
      : or;
  const page =
    typeof place.page === 'number' && Number.isInteger(place.page)
      ? Math.max(0, Math.min(Math.max(0, count - 1), place.page))
      : 0;
  return {
    zoom,
    place: {
      page,
      y: within(place.y, -1, 1, firstView.place.y),
      x: within(place.x, -1, 2, firstView.place.x),
    },
    strip: typeof saved.strip === 'boolean' ? saved.strip : firstView.strip,
  };
}

// The column of thumbnails at the Viewer's left.

/** How large a thumbnail in the column is at most: its page's box. */
export const STRIP_THUMB = { width: 112, height: 120 } as const;

/** Room above and below the thumbnails, and between them. */
export const STRIP_SPACE = { top: 12, between: 4, bottom: 16 } as const;

export interface StripCell {
  /** The top of its cell. */
  y: number;
  /** How tall its page is drawn: what PageThumb is given. */
  height: number;
  /** How tall its whole cell is, its number included. */
  cell: number;
}

export interface StripLayout {
  cells: StripCell[];
  height: number;
}

/**
 * Lays the column out: each page as tall as fits `STRIP_THUMB`, keeping its
 * shape (as a thumbnail draws it, within the same limit on long pages), so
 * a landscape page is shorter rather than wider. `cellOf` gives a cell's
 * whole height from a page drawn that tall.
 */
export function stripOf(
  pages: readonly ViewPage[],
  cellOf: (height: number) => number,
  aspectLimit: number,
): StripLayout {
  const cells: StripCell[] = [];
  let y = STRIP_SPACE.top;
  for (const page of pages) {
    const [w, h] = shownSize(page);
    const aspect = Math.min(aspectLimit, Math.max(1 / aspectLimit, w / h));
    const height = Math.max(
      1,
      Math.min(STRIP_THUMB.height, Math.floor(STRIP_THUMB.width / aspect)),
    );
    const cell = cellOf(height);
    cells.push({ y, height, cell });
    y += cell + STRIP_SPACE.between;
  }
  return {
    cells,
    height:
      cells.length === 0 ? 0 : y - STRIP_SPACE.between + STRIP_SPACE.bottom,
  };
}

/** The cells to draw in a column `view` pixels tall scrolled to `top`,
 *  with up to `beyond` more each side. */
export function stripWindow(
  strip: StripLayout,
  top: number,
  view: number,
  beyond = 4,
): { first: number; last: number } {
  const { cells } = strip;
  if (cells.length === 0) return { first: 0, last: 0 };
  let low = 0;
  let high = cells.length - 1;
  // The first cell whose bottom is below the top, found by halves.
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (cells[middle].y + cells[middle].cell <= top) low = middle + 1;
    else high = middle;
  }
  let last = low;
  while (last < cells.length && cells[last].y < top + view) last++;
  return {
    first: Math.max(0, low - beyond),
    last: Math.min(cells.length, last + beyond),
  };
}

/** Where to scroll the column so cell `place` is wholly in view: where it
 *  is when it already is, else just far enough. */
export function stripScrollToShow(
  strip: StripLayout,
  place: number,
  top: number,
  view: number,
): number {
  const cell = strip.cells[place];
  if (!cell) return top;
  const start = Math.max(0, cell.y - STRIP_SPACE.between);
  const end = cell.y + cell.cell + STRIP_SPACE.between;
  if (start < top) return start;
  if (end > top + view) return Math.min(start, end - view);
  return top;
}
