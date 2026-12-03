// Saves pages of a PDF as pictures: PNG, JPEG or WebP, at the dots an inch
// asked for. Each page is drawn as it is seen (its crop box, turned and
// scaled by its own unit), on white, with its annotations and form fields,
// as a person would see it in any PDF app, then saved through sharp, tagged
// as sRGB and with its dots an inch, so other apps show and print it at the
// size of the page.
//
// A page of a hostile file can be any shape, so one that would be over
// `MAX_SIDE` pixels a side at that resolution is left out and the note says
// so; the others are still saved. A page that can't be drawn is left out
// the same way. If no page is saved, the job fails in words that say why.
//
// Files are named after the PDF and the page, with the number padded so
// they list in order: "Lease-03.png".
//
// No Electron import, so tests load it under plain Node.
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import type { PdfJob } from '../../../shared/pdf/jobs';
import { cleanName, partNumber } from '../../../shared/pdf/names';
import { CANCELLED, type PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { CHANGED, openSource } from './source';
import { isOutOfMemory, stopIfCancelled } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type Pixmap = InstanceType<Engine['Pixmap']>;
export type PictureFormat = Extract<PdfJob, { kind: 'pictures' }>['format'];

/** The longest side a picture of a page may have, in pixels. */
export const MAX_SIDE = 12_000;

/** A file's extension for each format. */
export const EXTENSIONS: Readonly<Record<PictureFormat, string>> = {
  png: 'png',
  jpeg: 'jpg',
  webp: 'webp',
};

/**
 * The size in pixels of a page `width` by `height` points drawn at `dpi`,
 * rounded up as the engine rounds a page's edges, outwards (with a little
 * room, so a side of 1754.0001 pixels is 1754): never less than a pixel a
 * side. Null for a page with no size, which
 * can't be drawn.
 */
export function pixelSize(
  width: number,
  height: number,
  dpi: number,
): readonly [width: number, height: number] | null {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    !Number.isFinite(dpi) ||
    width <= 0 ||
    height <= 0 ||
    dpi <= 0
  ) {
    return null;
  }
  const scale = dpi / 72;
  const side = (points: number) =>
    Math.max(1, Math.ceil(points * scale - 0.001));
  return [side(width), side(height)];
}

/** Whether a picture of `size` pixels is small enough to be made. */
export const fits = (size: readonly [number, number]) =>
  size[0] <= MAX_SIDE && size[1] <= MAX_SIDE;

/**
 * The name of the picture of page `page` (from 0) of a PDF called `stem`
 * with `count` pages: "Lease-03.png", padded to as many digits as the last
 * page has, so the files list in order.
 */
export function pictureName(
  stem: string,
  page: number,
  count: number,
  format: PictureFormat,
): string {
  return `${cleanName(stem)}-${partNumber(page + 1, count)}.${EXTENSIONS[format]}`;
}

/** How many pages are named one by one in a note before they are only
 *  counted. */
const NAMED_PAGES = 5;

/**
 * Pages (from 0) in words, starting with a capital: "Page 3", "Pages 3 and
 * 7", "Pages 3, 7 and 9"; a long list is only counted: "12 pages".
 */
export function pagesInWords(pages: readonly number[]): string {
  const numbers = [...pages].sort((a, b) => a - b).map((page) => page + 1);
  if (numbers.length === 1) return `Page ${numbers[0]}`;
  if (numbers.length > NAMED_PAGES) return `${numbers.length} pages`;
  const last = numbers.pop();
  return `Pages ${numbers.join(', ')} and ${last}`;
}

/** What is said of pages left out for being too big at `dpi`. */
export function tooBigNote(pages: readonly number[], dpi: number): string {
  const one = pages.length === 1;
  return `${pagesInWords(pages)} ${one ? 'was' : 'were'} left out: at ${dpi} dpi, ${one ? 'it' : 'they'} would be over ${MAX_SIDE.toLocaleString('en-GB')} pixels a side. Choose a lower resolution for ${one ? 'it' : 'them'}.`;
}

/** What is said of pages left out because they couldn't be drawn. */
export function notDrawnNote(pages: readonly number[]): string {
  const one = pages.length === 1;
  return `${pagesInWords(pages)} couldn’t be drawn, so ${one ? 'it was' : 'they were'} left out.`;
}

/** Said when every page asked for is too big at `dpi`. */
export const noneFit = (dpi: number) =>
  `At ${dpi} dpi, these pages would be over ${MAX_SIDE.toLocaleString('en-GB')} pixels a side. Choose a lower resolution.`;

/** Said when no page asked for could be drawn. */
export const NONE_DRAWN = 'None of these pages could be drawn.';

/** Said when drawing a page at `dpi` needs more memory than there is. */
export const outOfMemory = (dpi: number) =>
  `There wasn’t enough memory to draw these pages at ${dpi} dpi. Choose a lower resolution.`;

/** Said when the disk fills up while pictures are saved. */
export const DISK_FULL = 'There isn’t enough free space to save it.';

/** How each format is saved: JPEG and WebP at `quality`, PNG losslessly. */
function encode(
  image: ReturnType<typeof sharp>,
  format: PictureFormat,
  quality: number,
) {
  switch (format) {
    case 'png':
      return image.png({ compressionLevel: 6 });
    case 'jpeg':
      return image.jpeg({ quality });
    case 'webp':
      return image.webp({ quality });
  }
}

/**
 * The pixels of `pixmap` as a buffer of their own, three bytes each with no
 * padding: the engine's memory may be moved or reused once it is let go of,
 * and sharp reads its input later.
 */
function rgbOf(pixmap: Pixmap): Buffer {
  const width = pixmap.getWidth();
  const height = pixmap.getHeight();
  const channels = pixmap.getNumberOfComponents();
  const stride = pixmap.getStride();
  const pixels = pixmap.getPixels();
  if (channels !== 3 || pixmap.getAlpha()) throw new WorkFailure(NONE_DRAWN);
  const row = width * 3;
  if (stride === row) return Buffer.copyBytesFrom(pixels, 0, row * height);
  const out = Buffer.allocUnsafe(row * height);
  for (let y = 0; y < height; y++) {
    out.set(pixels.subarray(y * stride, y * stride + row), y * row);
  }
  return out;
}

/**
 * Draws page `index` of `pdf` at `dpi` and saves it to `target` as
 * `format`. Gives `'too-big'` if it would be over `MAX_SIDE` pixels a side,
 * and `'not-drawn'` if it can't be loaded or drawn; nothing is written then.
 */
async function savePage(
  engine: Engine,
  pdf: PdfDocument,
  index: number,
  {
    format,
    dpi,
    quality,
  }: { format: PictureFormat; dpi: number; quality: number },
  target: string,
): Promise<'saved' | 'too-big' | 'not-drawn'> {
  let rgb: Buffer;
  let width: number;
  let height: number;
  let page;
  try {
    page = pdf.loadPage(index);
  } catch (error) {
    if (endsJob(error)) throw error;
    return 'not-drawn';
  }
  let pixmap: Pixmap | null = null;
  try {
    const [x0, y0, x1, y1] = page.getBounds();
    const size = pixelSize(x1 - x0, y1 - y0, dpi);
    if (!size) return 'not-drawn';
    if (!fits(size)) return 'too-big';
    const scale = dpi / 72;
    // Without transparency the engine starts from white, so a page that
    // paints no background of its own is white, as on paper. Annotations
    // and form fields are drawn, as any PDF app shows them.
    pixmap = page.toPixmap(
      engine.Matrix.scale(scale, scale),
      engine.ColorSpace.DeviceRGB,
      false,
      true,
    );
    width = pixmap.getWidth();
    height = pixmap.getHeight();
    // A page whose corner isn't on a whole pixel may cover one more.
    if (width > MAX_SIDE + 1 || height > MAX_SIDE + 1) return 'too-big';
    rgb = rgbOf(pixmap);
  } catch (error) {
    if (endsJob(error)) throw error;
    return 'not-drawn';
  } finally {
    pixmap?.destroy();
    page.destroy();
  }
  // The engine's colours are sRGB's, so the picture says so, and with its
  // dots an inch it prints at the size of the page.
  const image = sharp(rgb, {
    raw: { width, height, channels: 3 },
    limitInputPixels: (MAX_SIDE + 1) * (MAX_SIDE + 1),
  })
    .withMetadata({ density: dpi })
    .withIccProfile('srgb');
  const bytes = await encode(image, format, quality).toBuffer();
  try {
    await writeFile(target, bytes, { flag: 'wx' });
  } catch (error) {
    // Said in the app's own words: the system's would name the folder.
    if ((error as NodeJS.ErrnoException).code === 'ENOSPC') {
      throw new WorkFailure(DISK_FULL);
    }
    throw error;
  }
  return 'saved';
}

/** Whether `error` should end the whole job rather than leave out a page:
 *  out of memory, or cancelled. */
function endsJob(error: unknown): boolean {
  return (
    isOutOfMemory(error) ||
    (error instanceof Error && error.message === CANCELLED)
  );
}

export const runPictures: JobWork<'pictures'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  stopIfCancelled(signal);
  const engine = await loadEngine();
  const pdf = await openSource(job.input, secrets.open?.[0] ?? '');
  const made: string[] = [];
  try {
    const count = pdf.countPages();
    // A page the file doesn't have means it isn't the file the pages were
    // chosen from.
    if (job.pages.some((page) => page >= count)) {
      throw new WorkFailure(CHANGED);
    }
    const stem = path.basename(job.input, path.extname(job.input));
    const pages = [...job.pages].sort((a, b) => a - b);
    const tooBig: number[] = [];
    const notDrawn: number[] = [];
    for (const [done, page] of pages.entries()) {
      stopIfCancelled(signal);
      const target = path.join(dir, pictureName(stem, page, count, job.format));
      const outcome = await savePage(engine, pdf, page, job, target);
      if (outcome === 'saved') made.push(target);
      else if (outcome === 'too-big') tooBig.push(page);
      else notDrawn.push(page);
      progress(((done + 1) / pages.length) * 100);
    }
    stopIfCancelled(signal);
    if (made.length === 0) {
      throw new WorkFailure(
        notDrawn.length === 0 ? noneFit(job.dpi) : NONE_DRAWN,
      );
    }
    const notes = [
      tooBig.length > 0 && tooBigNote(tooBig, job.dpi),
      notDrawn.length > 0 && notDrawnNote(notDrawn),
    ].filter((note): note is string => typeof note === 'string');
    return notes.length > 0
      ? { files: made, note: notes.join(' ') }
      : { files: made };
  } catch (error) {
    // A job that fails leaves nothing: the pictures already made go too.
    await Promise.all(made.map((file) => rm(file, { force: true }))).catch(
      () => {
        // Nothing more can be done here; anything left is in the job's own
        // folder, never beside the person's files.
      },
    );
    // Running out of memory here is drawing a page too big, not saving a
    // PDF too big, so it is said so.
    throw isOutOfMemory(error) ? new WorkFailure(outOfMemory(job.dpi)) : error;
  } finally {
    pdf.destroy();
  }
};
