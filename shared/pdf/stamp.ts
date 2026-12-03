// SPDX-License-Identifier: GPL-3.0-or-later
// What is stamped on every page of a PDF, or on the pages chosen: page
// numbers in one of nine places, or a watermark of text or a picture,
// turned, see-through, across the middle of each page.
//
// A stamp is sent to the job as a few settings, never as a thing for each
// page, so a PDF of thousands of pages is numbered as quickly as one of
// three, and the job, which knows each page's size and how wide its text
// is in the face it writes, lays each page out the same way the screen
// shows it. The layout is here, so both use one.
//
// Places are in points on a page as it is seen, from its top left corner,
// as everywhere else.
//
// No Electron, Node, React or engine imports, so the page, main, the
// worker and the unit tests all load it.

import type { Box } from './jobs';
import { MAX_PLAN_PAGES } from './plan';

// Page numbers.

/** The nine places page numbers can go, by row and then by column. */
export const SPOTS = [
  'top-left',
  'top',
  'top-right',
  'left',
  'middle',
  'right',
  'bottom-left',
  'bottom',
  'bottom-right',
] as const;
export type Spot = (typeof SPOTS)[number];

/** What each place is called, as its button's tooltip says it. */
export const SPOT_NAMES: Record<Spot, string> = {
  'top-left': 'Top Left',
  top: 'Top Centre',
  'top-right': 'Top Right',
  left: 'Middle Left',
  middle: 'Centre',
  right: 'Middle Right',
  'bottom-left': 'Bottom Left',
  bottom: 'Bottom Centre',
  'bottom-right': 'Bottom Right',
};

/** How a number is written: "1", "Page 1", "1 of 12" or "Page 1 of 12". */
export const NUMBER_STYLES = ['plain', 'page', 'of', 'page-of'] as const;
export type NumberStyle = (typeof NUMBER_STYLES)[number];

/** The sizes numbers can be, in points. */
export const NUMBER_SIZES = { small: 9, medium: 11, large: 14 } as const;
export type NumberSize = keyof typeof NUMBER_SIZES;

/** How far page numbers sit from the page's edges, in points: about a
 *  centimetre, inside what any printer prints. */
export const NUMBER_MARGIN = 28;

/** The largest number a count may start at. */
export const MAX_START = 99_999;

export interface PageNumbers {
  kind: 'numbers';
  spot: Spot;
  style: NumberStyle;
  /** The number the first page numbered gets. */
  start: number;
  /** The first page gets no number, as a cover usually has none; the next
   *  page gets `start`. */
  skipFirst: boolean;
  /** In points. */
  size: number;
}

/** Page numbers as a tool first offers them: "1" at the bottom centre. */
export const FIRST_NUMBERS: PageNumbers = {
  kind: 'numbers',
  spot: 'bottom',
  style: 'plain',
  start: 1,
  skipFirst: false,
  size: NUMBER_SIZES.medium,
};

/** A page's number as written in `style`; `last` is the last number
 *  given, for "of 12". */
export function numberText(style: NumberStyle, n: number, last: number) {
  switch (style) {
    case 'page':
      return `Page ${n}`;
    case 'of':
      return `${n} of ${last}`;
    case 'page-of':
      return `Page ${n} of ${last}`;
    default:
      return String(n);
  }
}

/**
 * What each of `count` pages has written on it, in order: its number as
 * text, or null for a page left without one. The count starts at `start`
 * on the first page numbered, and "of" says the last number given, so a
 * PDF of 12 pages whose cover is skipped reads "1 of 11" to "11 of 11".
 */
export function numbersOf(
  numbers: Pick<PageNumbers, 'style' | 'start' | 'skipFirst'>,
  count: number,
): (string | null)[] {
  const pages = Math.max(0, Math.floor(count));
  const skipped = numbers.skipFirst ? Math.min(1, pages) : 0;
  const last = numbers.start + pages - skipped - 1;
  return Array.from({ length: pages }, (_, page) =>
    page < skipped
      ? null
      : numberText(numbers.style, numbers.start + page - skipped, last),
  );
}

/** How many pages get a number. */
export const numberedCount = (
  numbers: Pick<PageNumbers, 'skipFirst'>,
  count: number,
) => Math.max(0, count - (numbers.skipFirst && count > 0 ? 1 : 0));

/**
 * Where a page number `width` by `height` points goes on a page of `size`
 * as seen, at `spot`: `margin` from the edges it is near, centred between
 * those it isn't. On a page too small for the margin, the margin shrinks
 * to a tenth of the page, so the number still lands on it.
 */
export function spotBox(
  spot: Spot,
  size: readonly [number, number],
  width: number,
  height: number,
  margin = NUMBER_MARGIN,
): Box {
  const [pageWidth, pageHeight] = size;
  const across = Math.min(margin, pageWidth / 10);
  const down = Math.min(margin, pageHeight / 10);
  const column = SPOTS.indexOf(spot) % 3;
  const row = Math.floor(SPOTS.indexOf(spot) / 3);
  const x =
    column === 0
      ? across
      : column === 2
        ? pageWidth - across - width
        : (pageWidth - width) / 2;
  const y =
    row === 0
      ? down
      : row === 2
        ? pageHeight - down - height
        : (pageHeight - height) / 2;
  return [x, y, width, height];
}

// Watermarks.

/** The longest watermark text: one line, a few words. */
export const MAX_WATERMARK_TEXT = 100;

/** How much of the page a watermark spans, as a share of the longest line
 *  across the page's middle at its angle. */
export const WATERMARK_SIZES = {
  small: 0.4,
  medium: 0.65,
  large: 0.9,
} as const;
export type WatermarkSize = keyof typeof WATERMARK_SIZES;

/** How far a watermark can be turned either way, in degrees. */
export const MOST_ANGLE = 90;

/** The faintest and strongest a watermark can be, as how much of what is
 *  under it it covers. */
export const OPACITY = { min: 0.05, max: 1 } as const;

export interface Watermark {
  kind: 'watermark';
  /** The words, on one line; empty for a picture, which is sent beside
   *  the job as a file. */
  text: string;
  /** Turned this many degrees anticlockwise, as seen: 45 rises from the
   *  bottom left to the top right. */
  angle: number;
  /** How much it covers what is under it, from 0.05 to 1. */
  opacity: number;
  /** How much of the page it spans (see WATERMARK_SIZES). */
  share: number;
  /** The pages it goes on, from 0, in order; null for every page. */
  pages: number[] | null;
}

/** A watermark as a tool first offers it. */
export const FIRST_WATERMARK: Watermark = {
  kind: 'watermark',
  text: 'DRAFT',
  angle: 45,
  opacity: 0.2,
  share: WATERMARK_SIZES.medium,
  pages: null,
};

const radians = (degrees: number) => (degrees * Math.PI) / 180;

/** The length of the line across a page of `size` through its middle at
 *  `angle` degrees, edge to edge. */
export function chord(size: readonly [number, number], angle: number) {
  const [width, height] = size;
  const cos = Math.abs(Math.cos(radians(angle)));
  const sin = Math.abs(Math.sin(radians(angle)));
  const along = cos < 1e-9 ? Infinity : width / cos;
  const up = sin < 1e-9 ? Infinity : height / sin;
  return Math.min(along, up);
}

/**
 * How wide and tall a watermark is before it is turned, in points, on a
 * page of `size`: `share` of the line across the page at its angle, with
 * its own shape, `aspect` (width over height), and made smaller if, once
 * turned, a corner would leave the page.
 */
export function watermarkSize(
  size: readonly [number, number],
  aspect: number,
  angle: number,
  share: number,
): [number, number] {
  const [pageWidth, pageHeight] = size;
  const shape = Number.isFinite(aspect) && aspect > 0 ? aspect : 1;
  const width = share * chord(size, angle);
  const height = width / shape;
  const cos = Math.abs(Math.cos(radians(angle)));
  const sin = Math.abs(Math.sin(radians(angle)));
  const across = width * cos + height * sin;
  const down = width * sin + height * cos;
  const fit = Math.min(1, pageWidth / across, pageHeight / down);
  return [width * fit, height * fit];
}

/** A box of `width` by `height` in the middle of a page of `size`. */
export function middleBox(
  size: readonly [number, number],
  width: number,
  height: number,
): Box {
  return [(size[0] - width) / 2, (size[1] - height) / 2, width, height];
}

/**
 * The matrix that turns what is drawn in `box` by `angle` degrees about
 * the box's middle, anticlockwise as seen, in points as seen: a point
 * (x, y) goes to (x·a + y·c + e, x·b + y·d + f), as PDFs write matrices.
 * Points as seen run down the page, so anticlockwise takes a point to
 * the right of the middle upwards.
 */
export function turnAbout(
  box: Box,
  angle: number,
): [number, number, number, number, number, number] {
  const cos = Math.cos(radians(angle));
  const sin = Math.sin(radians(angle));
  const cx = box[0] + box[2] / 2;
  const cy = box[1] + box[3] / 2;
  // Moved so the middle is at the start, turned, and moved back.
  return [
    cos,
    -sin,
    sin,
    cos,
    cx - cx * cos - cy * sin,
    cy + cx * sin - cy * cos,
  ];
}

/** Whether page `page` (from 0) has the watermark. */
export const watermarked = (
  watermark: Pick<Watermark, 'pages'>,
  page: number,
) => watermark.pages === null || watermark.pages.includes(page);

/** How many of `count` pages have the watermark. */
export const watermarkedCount = (
  watermark: Pick<Watermark, 'pages'>,
  count: number,
) =>
  watermark.pages === null
    ? count
    : watermark.pages.filter((page) => page < count).length;

/** A watermark's text as it is written: on one line, composed, with any
 *  run of spaces as one and none at the ends. */
export const watermarkText = (text: string) =>
  text.normalize('NFC').replace(/\s+/gu, ' ').trim();

// What is sent.

export type Stamp = PageNumbers | Watermark;

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;

const oneOf = <T extends string>(
  value: unknown,
  choices: readonly T[],
): value is T => typeof value === 'string' && choices.includes(value as T);

const isWhole = (value: unknown, low: number, high: number): value is number =>
  typeof value === 'number' &&
  Number.isInteger(value) &&
  value >= low &&
  value <= high;

const isBetween = (
  value: unknown,
  low: number,
  high: number,
): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= low &&
  value <= high;

/** The sizes a number may be, in points: those offered, and room round
 *  them. */
const NUMBER_SIZE_RANGE = { min: 6, max: 36 } as const;

/** The pages a watermark goes on, from 0, in order, none twice. */
function pageList(raw: unknown): number[] | null {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > MAX_PLAN_PAGES) {
    return null;
  }
  const seen = new Set<number>();
  for (const page of raw as unknown[]) {
    if (!isWhole(page, 0, MAX_PLAN_PAGES - 1) || seen.has(page)) return null;
    seen.add(page);
  }
  return [...seen].sort((a, b) => a - b);
}

function parseStamp(raw: unknown): Stamp | null {
  const stamp = record(raw);
  switch (stamp?.kind) {
    case 'numbers': {
      const { spot, style, start, skipFirst, size } = stamp;
      if (!oneOf(spot, SPOTS) || !oneOf(style, NUMBER_STYLES)) return null;
      if (!isWhole(start, 0, MAX_START) || typeof skipFirst !== 'boolean') {
        return null;
      }
      if (!isBetween(size, NUMBER_SIZE_RANGE.min, NUMBER_SIZE_RANGE.max)) {
        return null;
      }
      return { kind: 'numbers', spot, style, start, skipFirst, size };
    }
    case 'watermark': {
      const { text, angle, opacity, share } = stamp;
      if (typeof text !== 'string' || text.length > MAX_WATERMARK_TEXT) {
        return null;
      }
      // Sent as it is written: one line, no space at the ends.
      if (text !== watermarkText(text)) return null;
      if (!isBetween(angle, -MOST_ANGLE, MOST_ANGLE)) return null;
      if (!isBetween(opacity, OPACITY.min, OPACITY.max)) return null;
      if (!isBetween(share, 0.1, 1)) return null;
      const pages = stamp.pages === null ? null : pageList(stamp.pages);
      if (stamp.pages !== null && !pages) return null;
      return { kind: 'watermark', text, angle, opacity, share, pages };
    }
    default:
      return null;
  }
}

/** A stamp, if `raw` is a whole and sensible one; else null. What is given
 *  back is built afresh, so nothing else that came with it goes further. */
export function checkStamp(raw: unknown): Stamp | null {
  try {
    return parseStamp(raw);
  } catch {
    // A getter or proxy that throws is as wrong as any other bad shape.
    return null;
  }
}

/** A stamp as a run sends it, as text. */
export const stampWork = (stamp: Stamp) => JSON.stringify(stamp);

/** The stamp a run was sent as text; null if it isn't one. */
export function readStamp(text: unknown): Stamp | null {
  if (typeof text !== 'string' || text === '' || text.length > 512 * 1024) {
    return null;
  }
  try {
    return checkStamp(JSON.parse(text));
  } catch {
    return null;
  }
}

/** Said by a handler when what the page sent can't be read. */
export const STAMP_UNREADABLE =
  'The settings couldn’t be read. Choose them again and save.';
