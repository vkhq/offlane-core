// SPDX-License-Identifier: GPL-3.0-or-later
// Saves a copy of a PDF whose chosen pages show only part of themselves.
//
// The part kept is given as a box on the page as it is seen, from its top
// left corner, as everything a screen puts on a page is: turned by the
// page's own `/Rotate`, and showing only its crop box. The engine says how
// the page's own space is placed in that view, and the opposite of that
// takes the box's corners back to it, so it is the same part of the page at
// every turn and crop. That part becomes the page's crop box. On a page
// smaller than the box, the part of the box on the page is kept.
//
// Nothing is taken out of the page: what is outside the box is hidden, and
// still in the file. The other boxes a page may have, for printing, are
// kept within the new one, as a PDF must have them.
//
// Before the copy is given its name it is opened again and must have every
// page it had, each the size it should now be.
//
// No Electron import, so tests load it under plain Node.
import path from 'node:path';

import { type Box, MIN_CROP } from '../../../shared/pdf/jobs';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import type { EngineDocument } from './engine';
import { type Matrix, apply, seenToPage } from './place';
import { openWhole } from './room';
import { CHANGED } from './source';
import { type Size, sizeOf, verifySaved } from './verify';
import { stopIfCancelled, tooBigInstead, writeChecked } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;
type PdfPage = Extract<
  ReturnType<PdfDocument['loadPage']>,
  { getTransform: unknown }
>;

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'cropped.pdf';

/** Said when the box misses a page, or leaves only a sliver of it. */
export const MISSES =
  'The box leaves almost nothing of a page. Make the box larger, or leave that page out.';

/** A rectangle in a page's own space: its lower and upper corners. */
export type Rect = readonly [x0: number, y0: number, x1: number, y1: number];

/** The part of `box` on a page of `size` as seen, or null when that part
 *  is thinner than `MIN_CROP` either way. */
export function boxOn(box: Box, size: Size): Box | null {
  const x0 = Math.max(0, box[0]);
  const y0 = Math.max(0, box[1]);
  const x1 = Math.min(size[0], box[0] + box[2]);
  const y1 = Math.min(size[1], box[1] + box[3]);
  if (!(x1 - x0 >= MIN_CROP) || !(y1 - y0 >= MIN_CROP)) return null;
  return [x0, y0, x1 - x0, y1 - y0];
}

/** Where `box`, on the page as seen, is in the page's own space, which
 *  `toPage` goes to. */
export function rectOf(box: Box, toPage: Matrix): Rect {
  const [x, y, w, h] = box;
  const corners = [
    apply(toPage, x, y),
    apply(toPage, x + w, y),
    apply(toPage, x, y + h),
    apply(toPage, x + w, y + h),
  ];
  const xs = corners.map(([cx]) => cx);
  const ys = corners.map(([, cy]) => cy);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/** The part two rectangles share, or null if they share none. */
export function within(a: Rect, b: Rect): Rect | null {
  const x0 = Math.max(a[0], b[0]);
  const y0 = Math.max(a[1], b[1]);
  const x1 = Math.min(a[2], b[2]);
  const y1 = Math.min(a[3], b[3]);
  return x1 > x0 && y1 > y0 ? [x0, y0, x1, y1] : null;
}

/** A rectangle the PDF writes, read in order, its corners either way
 *  round; null if it isn't four numbers. */
function readRect(object: PdfObject): Rect | null {
  if (!object.isArray() || object.length !== 4) return null;
  const sides: number[] = [];
  for (let i = 0; i < 4; i++) {
    const side = object.get(i);
    if (!side.isNumber()) return null;
    sides.push(side.asNumber());
  }
  if (!sides.every(Number.isFinite)) return null;
  const [a, b, c, d] = sides;
  return [Math.min(a, c), Math.min(b, d), Math.max(a, c), Math.max(b, d)];
}

/** The boxes for printing a page may have, which must lie within its crop
 *  box. */
const PRINT_BOXES = ['BleedBox', 'TrimBox', 'ArtBox'] as const;

/**
 * Crops `page` to `box`, on it as seen: its crop box becomes that part of
 * it, within its media box. Gives the page's size as seen once cropped.
 */
export function cropPage(page: PdfPage, box: Box): Size {
  const bounds = page.getBounds();
  const shown = boxOn(box, sizeOf(bounds));
  if (!shown) throw new WorkFailure(MISSES);
  const toPage = seenToPage(page.getTransform() as Matrix, bounds);
  if (!toPage) throw new WorkFailure(CHANGED);
  const object = page.getObject();
  let rect = rectOf(shown, toPage);
  const media = readRect(object.getInheritable('MediaBox'));
  if (media) {
    const inside = within(rect, media);
    if (!inside) throw new WorkFailure(MISSES);
    rect = inside;
  }
  const write = (r: Rect) => r.map(cut);
  object.put('CropBox', write(rect));
  for (const name of PRINT_BOXES) {
    const had = object.get(name);
    if (had.isNull()) continue;
    const kept = readRect(had);
    const inside = kept && within(kept, rect);
    if (inside) object.put(name, write(inside));
    else object.delete(name);
  }
  return [shown[2], shown[3]];
}

/** A side as the file keeps it: to a thousandth of a point. */
const cut = (side: number) => Math.round(side * 1000) / 1000 || 0;

export const runCrop: JobWork<'crop'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  try {
    stopIfCancelled(signal);
    const pdf = await openWhole(job.input, password);
    const file = path.join(dir, RESULT);
    try {
      const count = pdf.countPages();
      if (job.pages.some((page) => page >= count)) {
        throw new WorkFailure(CHANGED);
      }
      const chosen = new Set(job.pages);
      const sizes: Size[] = [];
      for (let index = 0; index < count; index++) {
        if (index % 50 === 0) {
          stopIfCancelled(signal);
          progress(Math.round((index / count) * 70));
        }
        const page = pdf.loadPage(index) as PdfPage;
        try {
          sizes.push(
            chosen.has(index)
              ? cropPage(page, job.box)
              : sizeOf(page.getBounds()),
          );
        } finally {
          page.destroy();
        }
      }
      progress(75);
      await writeChecked(
        pdf,
        file,
        (written) => verifySaved(written, { sizes, password }),
        signal,
      );
    } finally {
      pdf.destroy();
    }
    progress(100);
    return { files: [file] };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
