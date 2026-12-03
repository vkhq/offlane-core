// SPDX-License-Identifier: GPL-3.0-or-later
// Finds where a page has anything on it: the box round everything drawn,
// as it is seen, with its notes. Trimming white margins crops to it.
//
// The page is drawn small, in grey, and the box is round the pixels darker
// than paper. A row or column counts only with a few such pixels in it, so
// a speck of dust on a scan doesn't hold a margin open. The box is rounded
// outwards to whole pixels, so nothing drawn is ever cut by it.
//
// No Electron import.
import type { Box } from '../../../shared/pdf/jobs';
import type { AskWork } from './context';
import { type EngineDocument, loadEngine } from './engine';
import { heldDocument } from './open';
import { loadPageOf } from './text';

type EnginePage = ReturnType<EngineDocument['loadPage']>;

/** The longer side of the picture a page's ink is found on, in pixels:
 *  on A4, a pixel is under a millimetre and a half. */
export const INK_SIDE = 600;

/** The longest side, in points, of a page whose ink is looked for: the
 *  most a crop box may be. */
export const MAX_INK_SIDE = 14_400;

/** Paler than this, out of 255, is paper. */
export const PAPER = 230;

/** How many ink pixels a row or column needs to count. */
export const LEAST_INK = 2;

/**
 * The box round the ink in a grey picture `width` × `height`, one byte a
 * pixel and `stride` bytes a row, in pixels: null when nothing is darker
 * than paper.
 */
export function inkBox(
  pixels: ArrayLike<number>,
  width: number,
  height: number,
  stride = width,
  paper = PAPER,
  least = LEAST_INK,
): Box | null {
  if (
    !(width > 0) ||
    !(height > 0) ||
    stride < width ||
    pixels.length < stride * (height - 1) + width
  ) {
    return null;
  }
  const rows = new Uint32Array(height);
  const columns = new Uint32Array(width);
  for (let y = 0; y < height; y++) {
    const start = y * stride;
    for (let x = 0; x < width; x++) {
      if (pixels[start + x] < paper) {
        rows[y] += 1;
        columns[x] += 1;
      }
    }
  }
  const first = (counts: Uint32Array) =>
    counts.findIndex((count) => count >= least);
  const last = (counts: Uint32Array) =>
    counts.findLastIndex((count) => count >= least);
  const top = first(rows);
  const left = first(columns);
  if (top < 0 || left < 0) return null;
  const bottom = last(rows);
  const right = last(columns);
  return [left, top, right - left + 1, bottom - top + 1];
}

/** Where page `page` has ink, in points on it as seen; null if it has
 *  none. */
export async function pageInk(
  document: EngineDocument,
  index: number,
): Promise<Box | null> {
  const engine = await loadEngine();
  const page: EnginePage = loadPageOf(document, index);
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const longest = Math.max(x1 - x0, y1 - y0);
    // A page longer than a crop box may be has no margins that could be
    // trimmed, and main would take a box on it as a worker gone wrong.
    if (!(longest > 0) || longest > MAX_INK_SIDE) return null;
    const scale = INK_SIDE / longest;
    // With its notes, as they are seen with the page and printed with it.
    const pixmap = page.toPixmap(
      [scale, 0, 0, scale, -x0 * scale, -y0 * scale],
      engine.ColorSpace.DeviceGray,
      false,
      true,
    );
    try {
      const found = inkBox(
        pixmap.getPixels(),
        pixmap.getWidth(),
        pixmap.getHeight(),
        pixmap.getStride(),
      );
      if (!found) return null;
      // Back to points, kept on the page.
      const [x, y, w, h] = found.map((side) => side / scale);
      const width = x1 - x0;
      const height = y1 - y0;
      const left = Math.max(0, x);
      const top = Math.max(0, y);
      return [
        left,
        top,
        Math.min(width, x + w) - left,
        Math.min(height, y + h) - top,
      ];
    } finally {
      pixmap.destroy();
    }
  } finally {
    page.destroy();
  }
}

export const answerInk: AskWork<'ink'> = async (ask) =>
  pageInk(await heldDocument(ask.doc), ask.page);
