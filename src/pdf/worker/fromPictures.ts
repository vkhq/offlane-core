// Makes one PDF of pictures, each laid on a sheet of its own, in the order
// given, as shared/pdf/sheets.ts lays them out.
//
// A JPEG goes in as it is: its bytes become the picture in the PDF, so
// nothing is lost to compressing it again, and the way up its camera
// stored with it is followed by the matrix it is drawn with. A PNG goes in
// as the engine reads it; one with see-through parts is put on white
// first, as a page is white, so every app shows it alike. Anything else was
// made into a PNG by the image worker before it came here.
//
// What is written is reopened and checked before it is given its name, as
// every PDF a job makes is (write.ts, verify.ts).
//
// No Electron import, so tests load it under plain Node.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { MAX_SAVE_BYTES } from '../../../shared/pdf/desk';
import { cleanName } from '../../../shared/pdf/names';
import {
  type SheetChoices,
  layOut,
  orientationOf,
  pictureMatrix,
  seenSize,
} from '../../../shared/pdf/sheets';
import type { Turn } from '../../../shared/pdf/types';
import { bytesSource, detectImage } from '../../images/raw/detect';
import { CANCELLED, type PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Engine, loadEngine } from './engine';
import { type Size, verifySaved } from './verify';
import { isOutOfMemory, stopIfCancelled, writeChecked } from './write';

type PdfDocument = InstanceType<Engine['PDFDocument']>;

/** The most pixels a picture may have: as many as sharp reads by default,
 *  far more than any camera makes. */
export const MAX_PIXELS = 268_402_689;

/** Said when the pictures together would make a PDF too big to save. */
export const TOO_MANY_BYTES =
  'These pictures would make a PDF over 300 MB, more than Offlane can save in one go. Make one PDF for each picture, or use fewer at a time.';

/** Said of picture `n` (from 1) when it can't be read. */
export const unreadable = (n: number) =>
  `Picture ${n} couldn’t be read. Remove it, or save it as a JPEG or PNG first, and try again.`;

/** Said of picture `n` (from 1) when it is too big to go in a PDF. */
export const tooBig = (n: number) =>
  `Picture ${n} is too big to put in a PDF. Make it smaller first, and try again.`;

/** What is known of a picture once it is read: the bytes the engine is
 *  given, and its size, way up and resolution. */
export interface Picture {
  bytes: Uint8Array;
  /** As stored, before its way up is followed. */
  pixels: Size;
  orientation: ReturnType<typeof orientationOf>;
  dpi: number;
}

/**
 * Reads the picture at `file` as it goes into a PDF: a JPEG's own bytes, a
 * PNG's, or, for a PNG with see-through parts, the same picture on white.
 * Null for anything else, or a picture that can't be read.
 */
export async function readPicture(file: string): Promise<Picture | null> {
  const bytes = await readFile(file);
  // Told as the image tools tell any picture, so nothing but a JPEG or PNG
  // goes into the PDF as it is.
  const { format: kind } = await detectImage(
    bytesSource(bytes),
    path.basename(file),
  );
  if (kind !== 'jpeg' && kind !== 'png') return null;
  let meta;
  try {
    meta = await sharp(bytes, { limitInputPixels: MAX_PIXELS }).metadata();
  } catch {
    return null;
  }
  const { width, height } = meta;
  if (!width || !height) return null;
  if (width * height > MAX_PIXELS) throw new PictureTooBig();
  const facts = {
    pixels: [width, height] as const,
    orientation: orientationOf(meta.orientation),
    dpi: meta.density ?? 0,
  };
  if (kind === 'jpeg' || !meta.hasAlpha) return { bytes, ...facts };
  // On white, as the page under it is. The way up the picture was stored
  // is kept in `facts`, as sharp writes none.
  const flat = await sharp(bytes, { limitInputPixels: MAX_PIXELS })
    .flatten({ background: '#ffffff' })
    .png({ compressionLevel: 6 })
    .toBuffer();
  return { bytes: flat, ...facts };
}

/** A picture too big to go in a PDF. */
class PictureTooBig extends Error {}

/**
 * `picture` decoded by sharp, stood the right way up and saved as a PNG:
 * for a JPEG of a kind the engine can't read itself. Its pixels are then
 * stored as they are seen.
 */
export async function asPng(picture: Picture): Promise<Picture> {
  const { data, info } = await sharp(picture.bytes, {
    limitInputPixels: MAX_PIXELS,
  })
    .autoOrient()
    .png({ compressionLevel: 6 })
    .toBuffer({ resolveWithObject: true });
  return {
    bytes: data,
    pixels: [info.width, info.height],
    orientation: 1,
    dpi: picture.dpi,
  };
}

/** A number as a PDF's content writes it: short, never in e-notation. */
const written = (value: number) => {
  const fixed = value.toFixed(4).replace(/\.?0+$/, '');
  return fixed === '-0' ? '0' : fixed;
};

/**
 * Adds `picture` to `pdf` as a page of its own at the end, laid on its
 * sheet as `choices` say and turned by `turn`, and gives the page's size.
 */
export function addSheet(
  engine: Engine,
  pdf: PdfDocument,
  picture: Picture,
  turn: Turn,
  choices: SheetChoices,
): Size {
  const image = new engine.Image(picture.bytes);
  try {
    const seen = seenSize(
      picture.pixels,
      picture.dpi,
      picture.orientation,
      turn,
    );
    const { page, picture: place } = layOut(seen, choices);
    const matrix = pictureMatrix(picture.orientation, turn, place, page[1]);
    const resources = pdf.addObject({
      XObject: { Im0: pdf.addImage(image) },
    });
    const content = `q ${matrix.map(written).join(' ')} cm /Im0 Do Q`;
    const sheet = pdf.addPage([0, 0, page[0], page[1]], 0, resources, content);
    pdf.insertPage(-1, sheet);
    return page;
  } finally {
    image.destroy();
  }
}

/** Whether `error` should end the job as it is: it was cancelled, or is
 *  already in words for the person. */
const passOn = (error: unknown) =>
  error instanceof WorkFailure ||
  (error instanceof Error && error.message === CANCELLED);

export const runFromPictures: JobWork<'from-pictures'> = async (
  job,
  { dir, signal, progress },
): Promise<PdfJobResult> => {
  stopIfCancelled(signal);
  // A file's bytes are all read in, and the PDF made in memory, so pictures
  // that together are more than a PDF can be saved at are turned away
  // before any is read.
  let total = 0;
  for (const input of job.inputs) total += (await stat(input)).size;
  if (total > MAX_SAVE_BYTES) throw new WorkFailure(TOO_MANY_BYTES);

  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  try {
    const choices: SheetChoices = {
      paper: job.sheets.paper,
      margin: job.sheets.margin,
      orientation: job.sheets.orientation ?? 'auto',
    };
    const sizes: Size[] = [];
    for (const [index, input] of job.inputs.entries()) {
      stopIfCancelled(signal);
      const n = index + 1;
      try {
        const picture = await readPicture(input);
        if (!picture) throw new WorkFailure(unreadable(n));
        const turn = job.sheets.turns[index];
        let size: Size;
        try {
          size = addSheet(engine, pdf, picture, turn, choices);
        } catch (error) {
          if (isOutOfMemory(error)) throw error;
          // A JPEG of a kind the engine doesn't know, which sharp can read.
          size = addSheet(engine, pdf, await asPng(picture), turn, choices);
        }
        sizes.push(size);
      } catch (error) {
        if (passOn(error)) throw error;
        if (error instanceof PictureTooBig || isOutOfMemory(error)) {
          throw new WorkFailure(tooBig(n));
        }
        // The engine couldn't read what sharp could: a JPEG of a kind it
        // doesn't know, say.
        throw new WorkFailure(unreadable(n));
      }
      progress((n / job.inputs.length) * 90);
    }
    stopIfCancelled(signal);
    const stem = path.basename(job.inputs[0], path.extname(job.inputs[0]));
    const target = path.join(dir, `${cleanName(stem, 'Pictures')}.pdf`);
    await writeChecked(
      pdf,
      target,
      (file) => verifySaved(file, { sizes, password: '' }),
      signal,
    );
    progress(100);
    return { files: [target] };
  } finally {
    pdf.destroy();
  }
};
