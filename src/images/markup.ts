// SPDX-License-Identifier: GPL-3.0-or-later
// Mark Up Image's part of the image work: the marks drawn into the picture
// at its full size, in the order they were made. Drawn marks are put on as
// the SVG the page draws (shared/images/markup.ts), with text as the app's
// own letters; blur and cover replace the pixels under them, so nothing of
// what was there is left. The picture is then cropped, and written with no
// metadata at all: a location, a camera's preview of the whole picture or
// anything else hidden in the file would undo what was covered.
//
// Run in the image worker, by work.ts. No Electron import, so tests call it
// under plain Node.
import path from 'node:path';
import type { Sharp } from 'sharp';
import sharp from 'sharp';

import {
  type Box,
  type DrawnMark,
  type Letters,
  type MarkUp,
  SIZE_CHANGED,
  blurCell,
  blurSoftness,
  layersOf,
  lettersUsed,
  markBox,
  markupSvg,
  pixelBox,
} from '../../shared/images/markup';
import { type Canvas, withBackdrop } from './backdrop';
import { extensionOf, holdsAlpha, nameOf, sameFormatOut } from './formats';
import { appLetters, noLetter } from './letters';
import type { ImageResult } from './messages';
import type { OsImage } from './os-image';
import {
  type Encoding,
  ImageError,
  type ImageFacts,
  damaged,
  faithful,
  finest,
  maxPixels,
} from './plan';

/** What Mark Up needs of the rest of the image work. */
export type MarkupDeps = {
  os: OsImage;
  signal?: AbortSignal;
  progress?: (percent: number) => void;
  /** Opens decoded bytes as a still picture, with the usual limits. */
  open: (pixels: Buffer) => Sharp;
  /** Sets the encoder for a format on a pipeline (HEIC as a PNG). */
  encode: (pipeline: Sharp, encoding: Encoding) => Sharp;
  /** The letters text is drawn in; the app's own unless a test says. */
  letters?: () => Promise<Letters>;
};

const RAW = (canvas: Canvas) => ({
  raw: { width: canvas.width, height: canvas.height, channels: 4 as const },
  limitInputPixels: maxPixels,
});

const cancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new ImageError('Cancelled');
};

/** The part of the picture a run of drawn marks reaches, with room for
 *  the ends of lines and the edges of letters; null if it is all off the
 *  picture. */
function reach(marks: readonly DrawnMark[], letters: Letters, canvas: Canvas) {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const mark of marks) {
    const [x, y, w, h] = markBox(mark, letters);
    // Letters can reach a little past where they are measured to.
    const pad = 2 + ('size' in mark ? mark.size * 0.5 : 0);
    left = Math.min(left, x - pad);
    top = Math.min(top, y - pad);
    right = Math.max(right, x + w + pad);
    bottom = Math.max(bottom, y + h + pad);
  }
  return pixelBox(
    [left, top, right - left, bottom - top],
    canvas.width,
    canvas.height,
  );
}

/** Draws `marks` into the canvas, as the SVG the page shows, over only
 *  the part they reach. */
async function draw(
  canvas: Canvas,
  marks: readonly DrawnMark[],
  letters: Letters,
): Promise<Canvas> {
  const part = reach(marks, letters, canvas);
  if (!part) return canvas;
  const [left, top] = part;
  const svg = markupSvg(
    canvas.width,
    canvas.height,
    marks,
    letters,
    letters,
    part,
  );
  const data = await sharp(canvas.data, RAW(canvas))
    .composite([
      {
        input: Buffer.from(svg),
        left,
        top,
        limitInputPixels: maxPixels,
        // One unit of the drawing is one pixel of the picture.
        density: 72,
      },
    ])
    .raw()
    .toBuffer();
  return { ...canvas, data };
}

/** Fills `box` with `colour`, every pixel of it, wholly opaque. */
export function cover(canvas: Canvas, box: Box, colour: string): void {
  const r = parseInt(colour.slice(1, 3), 16);
  const g = parseInt(colour.slice(3, 5), 16);
  const b = parseInt(colour.slice(5, 7), 16);
  const [x, y, w, h] = box;
  const row = Buffer.alloc(w * 4);
  for (let i = 0; i < w; i++) row.set([r, g, b, 255], i * 4);
  for (let line = y; line < y + h; line++) {
    row.copy(canvas.data, (line * canvas.width + x) * 4);
  }
}

/**
 * Makes what is under `box` unreadable: first squares of `blurCell`, each
 * the average of the pixels it covers, then softened. What is left depends
 * only on those averages, so no detail finer than a square survives.
 */
export async function blur(canvas: Canvas, box: Box): Promise<void> {
  const [x, y, w, h] = box;
  const cell = blurCell(box);
  const squares = Buffer.alloc(w * h * 4);
  for (let top = 0; top < h; top += cell) {
    for (let left = 0; left < w; left += cell) {
      const bottom = Math.min(h, top + cell);
      const right = Math.min(w, left + cell);
      const sum = [0, 0, 0, 0];
      for (let line = top; line < bottom; line++) {
        let at = ((y + line) * canvas.width + x + left) * 4;
        for (let col = left; col < right; col++, at += 4) {
          sum[0] += canvas.data[at];
          sum[1] += canvas.data[at + 1];
          sum[2] += canvas.data[at + 2];
          sum[3] += canvas.data[at + 3];
        }
      }
      const count = (bottom - top) * (right - left);
      const mean = sum.map((part) => Math.round(part / count));
      for (let line = top; line < bottom; line++) {
        for (let col = left; col < right; col++) {
          squares.set(mean, (line * w + col) * 4);
        }
      }
    }
  }
  const soft = await sharp(squares, {
    raw: { width: w, height: h, channels: 4 },
  })
    .blur(blurSoftness(box))
    .raw()
    .toBuffer();
  for (let line = 0; line < h; line++) {
    soft.copy(
      canvas.data,
      ((y + line) * canvas.width + x) * 4,
      line * w * 4,
      (line + 1) * w * 4,
    );
  }
}

/**
 * The picture `pixels`, as `facts` describe it, with `work`'s marks drawn
 * in, cropped and saved in `dir` in the format it came in (a RAW file as
 * a JPEG, a BMP as a PNG). Throws a sentence a person can read.
 */
export async function markupWork(
  work: MarkUp,
  decoded: { pixels: Buffer; facts: ImageFacts; note?: string },
  dir: string,
  deps: MarkupDeps,
): Promise<ImageResult> {
  const { pixels, facts } = decoded;
  // Marks made on a picture of another size would land in the wrong
  // places, and a blur could miss what it was meant to hide.
  if (facts.width !== work.width || facts.height !== work.height) {
    throw new ImageError(SIZE_CHANGED);
  }
  const used = lettersUsed(work.marks);
  const layers = layersOf(work.marks);
  // Only drawn marks need the letters: a backdrop alone, or blur and cover
  // alone, never reads them.
  const drawing = layers.some((layer) => 'drawn' in layer);
  const letters = await (
    drawing ? (deps.letters ?? appLetters)() : Promise.resolve(null)
  ).catch((error: unknown) => {
    throw new ImageError(
      error instanceof Error ? error.message : String(error),
    );
  });
  for (const letter of used) {
    if (!/\s/u.test(letter) && letters?.outline(letter) === null) {
      throw new ImageError(noLetter(letter));
    }
  }

  // Upright, its first frame, in sRGB as the marks' colours are, with an
  // alpha channel to draw with.
  const opened = await deps
    .open(pixels)
    .autoOrient()
    .toColourspace('srgb')
    .ensureAlpha()
    .raw({ depth: 'uchar' })
    .toBuffer({ resolveWithObject: true });
  let canvas: Canvas = {
    data: opened.data,
    width: opened.info.width,
    height: opened.info.height,
  };
  if (opened.info.channels !== 4) throw new ImageError(damaged);
  cancelled(deps.signal);
  deps.progress?.(30);

  for (const [i, layer] of layers.entries()) {
    if ('drawn' in layer) {
      // Always there when something is drawn: loaded above.
      if (letters) canvas = await draw(canvas, layer.drawn, letters);
    } else if (layer.region.kind === 'cover') {
      cover(canvas, layer.region.box, layer.region.colour);
    } else await blur(canvas, layer.region.box);
    cancelled(deps.signal);
    deps.progress?.(30 + (50 * (i + 1)) / layers.length);
  }

  if (work.crop) {
    const [left, top, width, height] = work.crop;
    const data = await sharp(canvas.data, RAW(canvas))
      .extract({ left, top, width, height })
      .raw()
      .toBuffer();
    canvas = { data, width, height };
  }
  // The backdrop goes under what is kept, and fills what was transparent.
  if (work.backdrop) {
    canvas = await withBackdrop(canvas, work.backdrop, deps.signal);
    deps.progress?.(90);
  }
  const transparent = facts.hasAlpha && !work.backdrop;

  const out = sameFormatOut(facts.format);
  const flatten = transparent && !holdsAlpha(out);
  let image = sharp(canvas.data, RAW(canvas));
  // A picture with no transparency gets none from its marks.
  if (flatten) image = image.flatten({ background: '#ffffff' });
  else if (!transparent) image = image.removeAlpha();
  // Written with no metadata: sharp keeps none unless told to.
  const ext = extensionOf[out];
  // A PNG is written whole, never reduced to a palette: a cover's colour
  // and every pixel left as it was stay exactly so.
  const encoding: Encoding =
    out === 'png'
      ? { format: 'png', options: { compressionLevel: 9, palette: false } }
      : facts.format === 'raw'
        ? finest(out)
        : faithful(out);
  const file = path.join(dir, `marked.${ext}`);
  if (encoding.format === 'heic') {
    const between = path.join(dir, 'marked-encode.png');
    await deps.encode(image, encoding).toFile(between);
    cancelled(deps.signal);
    await deps.os.encodeHeic(between, file, encoding.quality, deps.signal);
  } else {
    await deps.encode(image, encoding).toFile(file);
  }
  cancelled(deps.signal);
  deps.progress?.(100);

  const notes = [
    decoded.note,
    facts.pages > 1 &&
      'Only the first frame was kept, as the picture saved doesn’t move.',
    flatten &&
      `${nameOf[out]} has no transparency, so the transparent parts are white.`,
    facts.hasExif &&
      'Its location, camera details and other hidden details were removed.',
  ].filter((note): note is string => Boolean(note));
  return { file, ext, ...(notes.length && { note: notes.join(' ') }) };
}
