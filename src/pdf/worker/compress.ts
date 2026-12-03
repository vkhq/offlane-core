// Makes a PDF smaller by drawing its pictures again at fewer dots an inch,
// keeping only the fonts' letters that are used (unless a form will be
// typed into), and leaving out what nothing uses. The new file is never
// bigger than the one it came from: one that saves too little isn't made
// at all.
//
// How big a picture is shown is learnt by running every page through a
// device that only notes where each picture is drawn: the engine gives the
// same picture for the same object, so each is matched to its object, and
// a picture used on several pages is judged where it is shown biggest and
// drawn again once. Only pictures in plain colour or grey are drawn again;
// masks, pictures with see-through parts, black and white, palettes, CMYK
// and the rest are left as they are, as drawing them again could change
// how they look.
//
// No Electron import, so tests load it under plain Node.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import {
  ALREADY_SMALL,
  type Pixels,
  type Sampled,
  type Shown,
  TARGET_TRIES,
  type Unsampled,
  fitEstimate,
  heaviest,
  isSmallerSize,
  keepsRedrawn,
  missedTarget,
  redrawnSize,
  savingOf,
} from '../../../shared/pdf/compress';
import type { PdfWeight } from '../../../shared/pdf/compress';
import { TOO_BIG_TO_SAVE, tooBigToSave } from '../../../shared/pdf/desk';
import type { CompressPreset } from '../../../shared/pdf/jobs';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type EngineDocument, loadEngine, openPdf } from './engine';
import { GONE, LOCKED, UNREADABLE } from './source';
import { type Size, sizeOf, verifySaved } from './verify';
import { eachDictionary, nameOf, streamBytes, weighPdf } from './weigh';
import {
  SAVE_OPTIONS,
  TOO_BIG,
  isOutOfMemory,
  stopIfCancelled,
  tooBigInstead,
  writeBytesChecked,
} from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;
type EngineImage = ReturnType<PdfDocument['loadImage']>;

/**
 * How a smaller PDF is written: as every PDF is, and with fonts and
 * pictures that were kept unpacked packed losslessly, and small objects
 * packed together, which is often most of what a PDF of text can save.
 */
export const COMPRESS_SAVE_OPTIONS: Readonly<Record<string, string | boolean>> =
  {
    ...SAVE_OPTIONS,
    'compress-fonts': true,
    'compress-images': true,
    objstms: true,
  };

/** The largest file made smaller: it is held whole, here and in the
 *  engine, whose memory stops at 2 GB, while it is worked on. */
const MAX_SOURCE_BYTES = 1024 * 1024 * 1024;

/** Why a picture is left as it is. */
export type LeftAlone =
  /** A stencil, or what makes another picture see-through. */
  | 'mask'
  /** It has see-through parts of its own. */
  | 'masked'
  /** Black and white at one bit, however it is packed. */
  | 'bitonal'
  /** Two or four bits a colour: a few shades only. */
  | 'few-shades'
  /** Colours chosen from a palette. */
  | 'indexed'
  /** Made for print, in four inks. */
  | 'cmyk'
  /** In any other colours: Lab, spot colours, several inks. */
  | 'other-colour'
  /** Packed as JPEG 2000, which the engine reads but isn't proven here. */
  | 'jpeg2000'
  /** Its colours are read some other way than as they are. */
  | 'decode'
  /** Not shown on any page, so its size there can't be known. */
  | 'unseen'
  /** More pixels than can be drawn again safely in the engine's memory. */
  | 'huge'
  /** The engine couldn't read it. */
  | 'unreadable';

/** Every reason a picture is left as it is, for words about it. */
export const LEFT_ALONE: readonly LeftAlone[] = [
  'mask',
  'masked',
  'bitonal',
  'few-shades',
  'indexed',
  'cmyk',
  'other-colour',
  'jpeg2000',
  'decode',
  'unseen',
  'huge',
  'unreadable',
];

/** The most pixels a picture may have to be drawn again: 60 million, a
 *  page scanned at 1200 dots an inch. Its colours alone take 180 MB in the
 *  engine's memory, which stops at 2 GB beside the file itself. */
export const MAX_PICTURE_PIXELS = 60_000_000;

/** A picture in a PDF, and what is known of it. */
export interface Picture {
  /** Its object's number. */
  number: number;
  /** Its size in pixels. */
  pixels: Pixels;
  /** How big it is shown at most, in points; 0 by 0 if never shown. */
  shown: Shown;
  /** Its bytes as kept in the file. */
  bytes: number;
  /** Why it is left as it is, or null if it may be drawn again. */
  leftAlone: LeftAlone | null;
}

/** A picture found, with the engine's own picture of it while it is
 *  worked on. */
interface Found extends Picture {
  ref: PdfObject;
  image: EngineImage | null;
}

/** The filters a picture's bytes are packed with, in order. */
function filtersOf(dict: PdfObject): string[] {
  const value = dict.get('Filter');
  if (value.isName()) return [value.asName()];
  if (!value.isArray()) return [];
  const names: string[] = [];
  for (let i = 0; i < value.length; i++) names.push(nameOf(value.get(i)));
  return names;
}

/** Whether `dict` holds something under `key` that isn't nothing or false
 *  or zero. */
function holds(dict: PdfObject, key: string): boolean {
  // Read through the reference, never resolved: see weigh.ts.
  const value = dict.get(key);
  if (value.isNull()) return false;
  if (value.isBoolean()) return value.asBoolean();
  if (value.isNumber()) return value.asNumber() !== 0;
  return true;
}

/** Why a picture of `dict`, read by the engine as `image`, is left as it
 *  is, apart from where it is shown; or null if it may be drawn again. */
function kindOf(dict: PdfObject, image: EngineImage): LeftAlone | null {
  if (image.getImageMask() || holds(dict, 'ImageMask')) return 'mask';
  if (holds(dict, 'SMask') || holds(dict, 'Mask')) return 'masked';
  if (holds(dict, 'SMaskInData')) return 'masked';
  const mask = image.getMask();
  if (mask) {
    mask.destroy();
    return 'masked';
  }
  const filters = filtersOf(dict);
  if (filters.includes('JPXDecode')) return 'jpeg2000';
  if (filters.includes('JBIG2Decode') || filters.includes('CCITTFaxDecode')) {
    return 'bitonal';
  }
  const bits = image.getBitsPerComponent();
  if (bits === 1) return 'bitonal';
  const colours = image.getColorSpace();
  if (!colours) return 'other-colour';
  if (colours.isIndexed()) return 'indexed';
  if (colours.isCMYK()) return 'cmyk';
  const plain =
    (colours.isRGB() && colours.getNumberOfComponents() === 3) ||
    (colours.isGray() && colours.getNumberOfComponents() === 1);
  if (!plain) return 'other-colour';
  if (bits !== 8 && bits !== 16) return 'few-shades';
  if (holds(dict, 'Decode')) return 'decode';
  if (image.getWidth() * image.getHeight() > MAX_PICTURE_PIXELS) return 'huge';
  return null;
}

/** How long a side of a picture is shown, from the matrix it is drawn
 *  with: a picture is drawn into a square of one by one. */
const sideOf = (a: number, b: number) => {
  const side = Math.hypot(a, b);
  return Number.isFinite(side) ? side : 0;
};

/**
 * Every picture in `pdf`, with how big it is shown at most and whether it
 * may be drawn again. The engine's picture of each is held, and must be
 * let go of with `letGo`; if the survey stops part of the way, it lets go
 * of them itself.
 */
async function survey(
  pdf: PdfDocument,
  signal?: AbortSignal,
): Promise<Found[]> {
  const found = new Map<number, Found>();
  try {
    await look(pdf, found, signal);
  } catch (error) {
    letGo([...found.values()]);
    throw error;
  }
  return [...found.values()];
}

/** Fills `found` with every picture in `pdf`, as `survey` gives them. */
async function look(
  pdf: PdfDocument,
  found: Map<number, Found>,
  signal?: AbortSignal,
) {
  const engine = await loadEngine();
  // Pictures that another uses to be see-through, which are masks
  // whatever they look like.
  const masks = new Set<number>();
  eachDictionary(pdf, (number, dict, stream) => {
    if (!stream || nameOf(dict.get('Subtype')) !== 'Image') return;
    for (const key of ['SMask', 'Mask']) {
      const named = dict.get(key);
      if (named.isIndirect()) masks.add(named.asIndirect());
    }
    const width = dict.get('Width');
    const height = dict.get('Height');
    found.set(number, {
      number,
      ref: pdf.newIndirect(number),
      image: null,
      pixels: [
        width.isNumber() ? width.asNumber() : 0,
        height.isNumber() ? height.asNumber() : 0,
      ],
      shown: [0, 0],
      bytes: streamBytes(dict),
      leftAlone: null,
    });
  });

  // The engine keeps the picture it read for an object, and gives that
  // same one again while it is held, so where a page draws it says which
  // object it is.
  const byPicture = new Map<number, Found>();
  for (const picture of found.values()) {
    stopIfCancelled(signal);
    try {
      const image = pdf.loadImage(picture.ref);
      picture.image = image;
      picture.pixels = [image.getWidth(), image.getHeight()];
      picture.leftAlone = masks.has(picture.number)
        ? 'mask'
        : kindOf(picture.ref, image);
      byPicture.set(Number(image.pointer), picture);
    } catch (error) {
      if (isOutOfMemory(error)) throw error;
      picture.leftAlone = 'unreadable';
    }
  }

  const seen = (image: EngineImage, matrix: readonly number[]) => {
    const picture = byPicture.get(Number(image.pointer));
    if (!picture) return;
    picture.shown = [
      Math.max(picture.shown[0], sideOf(matrix[0], matrix[1])),
      Math.max(picture.shown[1], sideOf(matrix[2], matrix[3])),
    ];
  };
  const device = new engine.Device({
    fillImage: (image, matrix) => seen(image, matrix),
    // Drawn as a stencil here, so a mask whatever else it may be.
    fillImageMask: (image) => {
      const picture = byPicture.get(Number(image.pointer));
      if (picture) picture.leftAlone = 'mask';
    },
    clipImageMask: (image) => {
      const picture = byPicture.get(Number(image.pointer));
      if (picture) picture.leftAlone = 'mask';
    },
  });
  try {
    for (let index = 0; index < pdf.countPages(); index++) {
      stopIfCancelled(signal);
      const page = pdf.loadPage(index);
      try {
        page.run(device, engine.Matrix.identity);
      } catch (error) {
        // A page that can't be drawn says nothing of its pictures, which
        // are then left as they are unless another page shows them.
        if (isOutOfMemory(error)) throw error;
      } finally {
        page.destroy();
      }
    }
    device.close();
  } finally {
    device.destroy();
  }

  for (const picture of found.values()) {
    if (picture.leftAlone) continue;
    if (!(picture.shown[0] > 0 && picture.shown[1] > 0)) {
      picture.leftAlone = 'unseen';
    }
  }
}

/** Lets go of the engine's pictures held for `pictures`. */
function letGo(pictures: readonly Found[]) {
  for (const picture of pictures) {
    picture.image?.destroy();
    picture.image = null;
  }
}

/** A picture drawn again: its new bytes, packed as JPEG, and its size. */
interface Redrawn {
  bytes: Uint8Array;
  size: Pixels;
}

/**
 * `picture` drawn again for `preset`: at the size the preset needs where it
 * is shown biggest, as a JPEG of the preset's quality, in the colours it
 * was in. Null if the engine gives it in some other shape than expected.
 */
async function redraw(
  picture: Found,
  preset: CompressPreset,
): Promise<Redrawn | null> {
  if (!picture.image) return null;
  let pixmap: ReturnType<EngineImage['toPixmap']>;
  try {
    pixmap = picture.image.toPixmap();
  } catch (error) {
    // A picture the engine can't unpack is left as it is.
    if (isOutOfMemory(error)) throw error;
    return null;
  }
  let raw: Buffer;
  let width: number;
  let height: number;
  let channels: number;
  try {
    width = pixmap.getWidth();
    height = pixmap.getHeight();
    channels = pixmap.getNumberOfComponents();
    if (pixmap.getAlpha() || (channels !== 1 && channels !== 3)) return null;
    if (width < 1 || height < 1) return null;
    // Copied out row by row, as a row in the engine may be longer than
    // its pixels, and the engine's memory may move once it runs again.
    const stride = pixmap.getStride();
    const from = pixmap.getPixels();
    const row = width * channels;
    raw = Buffer.alloc(row * height);
    for (let y = 0; y < height; y++) {
      raw.set(from.subarray(y * stride, y * stride + row), y * row);
    }
  } finally {
    pixmap.destroy();
  }
  const size = redrawnSize([width, height], picture.shown, preset.dpi);
  let made = sharp(raw, {
    raw: { width, height, channels: channels as 1 | 3 },
  });
  if (isSmallerSize([width, height], size)) {
    made = made.resize(size[0], size[1], { fit: 'fill', kernel: 'lanczos3' });
  }
  if (channels === 1) made = made.toColourspace('b-w');
  const bytes = await made.jpeg({ quality: preset.quality }).toBuffer();
  return { bytes, size };
}

/** Puts `redrawn` in place of `picture`'s bytes, in the colours it was. */
function replace(pdf: PdfDocument, picture: Found, redrawn: Redrawn) {
  const { ref } = picture;
  ref.writeRawStream(redrawn.bytes);
  ref.put('Filter', pdf.newName('DCTDecode'));
  ref.delete('DecodeParms');
  // How long it was once unpacked, which it no longer is.
  ref.delete('DL');
  ref.put('Width', redrawn.size[0]);
  ref.put('Height', redrawn.size[1]);
  ref.put('BitsPerComponent', 8);
}

/** The size of each page of `pdf` as seen, in order. */
function pageSizes(pdf: PdfDocument): Size[] {
  const sizes: Size[] = [];
  for (let index = 0; index < pdf.countPages(); index++) {
    const page = pdf.loadPage(index);
    try {
      sizes.push(sizeOf(page.getBounds()));
    } finally {
      page.destroy();
    }
  }
  return sizes;
}

/** The PDF's bytes, read whole, or a failure in words for the person. */
export async function readSource(input: string): Promise<Uint8Array> {
  try {
    const facts = await stat(input);
    if (!facts.isFile()) throw new WorkFailure(GONE);
    if (facts.size > MAX_SOURCE_BYTES) throw new WorkFailure(TOO_BIG);
    return await readFile(input);
  } catch (error) {
    if (error instanceof WorkFailure) throw error;
    const code = (error as { code?: unknown } | null)?.code;
    // Only the kind of failure is looked at: the error's own words name the
    // path, and with it the person's name.
    if (code === 'ENOENT' || code === 'ENOTDIR') throw new WorkFailure(GONE);
    throw new WorkFailure(isOutOfMemory(error) ? TOO_BIG : UNREADABLE);
  }
}

/** The PDF opened afresh, unlocked with `password` if it needs one. */
export async function openSource(
  source: Uint8Array,
  password: string,
): Promise<PdfDocument> {
  let document: EngineDocument;
  try {
    document = await openPdf(source);
  } catch (error) {
    // The engine's own words may quote the file, so they are never passed on.
    throw new WorkFailure(isOutOfMemory(error) ? TOO_BIG : UNREADABLE);
  }
  const pdf = document.asPDF();
  if (!pdf) {
    document.destroy();
    throw new WorkFailure(UNREADABLE);
  }
  if (pdf.needsPassword() && pdf.authenticatePassword(password) === 0) {
    pdf.destroy();
    throw new WorkFailure(LOCKED);
  }
  return pdf;
}

/** Whether `pdf` has a form with fields in it. */
function hasForm(pdf: PdfDocument): boolean {
  const fields = pdf.getTrailer().get('Root', 'AcroForm', 'Fields');
  return fields.isArray() && fields.length > 0;
}

/**
 * `pdf` saved in memory as a smaller file is: fonts keep only the letters
 * used, unless a form still needs them whole, and the file is written with
 * `COMPRESS_SAVE_OPTIONS`. Saving leaves out what nothing uses, which may
 * number objects anew, so it is the last thing done with `pdf`.
 */
function saveSmaller(pdf: PdfDocument): Uint8Array {
  // A form's fields are typed into later, in letters no page shows yet, so
  // the fonts of a PDF with a form are kept whole.
  if (!hasForm(pdf)) {
    try {
      pdf.subsetFonts();
    } catch (error) {
      // A font the engine can't cut down is kept whole: the file is only
      // less small for it.
      if (isOutOfMemory(error)) throw error;
    }
  }
  const buffer = pdf.saveToBuffer({ ...COMPRESS_SAVE_OPTIONS });
  try {
    // A copy of its own, as the engine's memory may move once it runs
    // again.
    return buffer.asUint8Array().slice();
  } finally {
    buffer.destroy();
  }
}

/** A smaller PDF made in memory, and the sizes its pages must have. */
export interface Made {
  bytes: Uint8Array;
  sizes: Size[];
}

/**
 * The PDF in `source` made smaller with `preset`, in memory: every picture
 * that may be is drawn again, and kept if it is worth it; fonts keep only
 * the letters used; what nothing uses is left out. Bookmarks, links, forms
 * and the rest are kept as they are. `progress` hears from 0 to 100.
 */
export async function compressOnce(
  source: Uint8Array,
  password: string,
  preset: CompressPreset,
  signal?: AbortSignal,
  progress: (percent: number) => void = () => {},
): Promise<Made> {
  const pdf = await openSource(source, password);
  try {
    const sizes = pageSizes(pdf);
    const pictures = await survey(pdf, signal);
    try {
      const work = pictures.filter((picture) => !picture.leftAlone);
      // Everything but the pictures drawn again is saved as it is: if that
      // alone is too big to save, the engine would run out of memory
      // saving it, so nothing is tried.
      const redrawable = work.reduce((sum, picture) => sum + picture.bytes, 0);
      if (tooBigToSave(source.length - redrawable)) {
        throw new WorkFailure(TOO_BIG_TO_SAVE);
      }
      for (const [done, picture] of work.entries()) {
        stopIfCancelled(signal);
        const redrawn = await redraw(picture, preset);
        if (
          redrawn &&
          keepsRedrawn(
            picture.bytes,
            redrawn.bytes.length,
            isSmallerSize(picture.pixels, redrawn.size),
          )
        ) {
          replace(pdf, picture, redrawn);
        }
        progress(((done + 1) / work.length) * 90);
      }
    } finally {
      letGo(pictures);
    }
    stopIfCancelled(signal);
    const bytes = saveSmaller(pdf);
    progress(100);
    return { bytes, sizes };
  } finally {
    pdf.destroy();
  }
}

/** What a PDF holds and what each preset would likely make of it. */
export interface CompressEstimate {
  weight: PdfWeight;
  /** The likely bytes after each preset asked for, in the same order. */
  sizes: number[];
  /** The pictures, and which are left as they are. */
  pictures: Picture[];
}

/**
 * What `source` holds, and the bytes each of `presets` would likely make
 * of it, without making a file: the heaviest pictures are really drawn
 * again, and the rest judged from them; what fonts and the rest of the
 * file save is measured by saving it once with its pictures as they are.
 * Never more than the file is now.
 */
export async function estimateCompress(
  source: Uint8Array,
  password: string,
  presets: readonly CompressPreset[],
  signal?: AbortSignal,
): Promise<CompressEstimate> {
  const pdf = await openSource(source, password);
  try {
    const weight = weighPdf(pdf, source.length);
    const found = await survey(pdf, signal);
    const judged: { sampled: Sampled[]; rest: Unsampled[] }[] = [];
    try {
      const work = found.filter((picture) => !picture.leftAlone);
      const samples = new Set(heaviest(work.map((picture) => picture.bytes)));
      for (const preset of presets) {
        const sampled: Sampled[] = [];
        const rest: Unsampled[] = [];
        for (const [at, picture] of work.entries()) {
          stopIfCancelled(signal);
          const size = redrawnSize(picture.pixels, picture.shown, preset.dpi);
          const fewerPixels = isSmallerSize(picture.pixels, size);
          const pixels = size[0] * size[1];
          if (!samples.has(at)) {
            rest.push({ before: picture.bytes, pixels, fewerPixels });
            continue;
          }
          const redrawn = await redraw(picture, preset);
          const after =
            redrawn &&
            keepsRedrawn(picture.bytes, redrawn.bytes.length, fewerPixels)
              ? redrawn.bytes.length
              : picture.bytes;
          sampled.push({ before: picture.bytes, after, pixels, fewerPixels });
        }
        judged.push({ sampled, rest });
      }
    } finally {
      letGo(found);
    }
    stopIfCancelled(signal);
    // Saved only once every picture has been looked at, as saving may
    // number objects anew.
    // A file too big to save in one go would run the engine out of memory
    // being saved whole, so it is taken to save nothing beside its
    // pictures: an estimate that leans high, as the rest of it does.
    const base = tooBigToSave(source.length)
      ? source.length
      : Math.min(source.length, saveSmaller(pdf).length);
    const sizes = judged.map(({ sampled, rest }) =>
      Math.min(source.length, fitEstimate(base, sampled, rest)),
    );
    const pictures = found.map(
      ({ number, pixels, shown, bytes, leftAlone }) => ({
        number,
        pixels,
        shown,
        bytes,
        leftAlone,
      }),
    );
    return { weight, sizes, pictures };
  } finally {
    pdf.destroy();
  }
}

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'compressed.pdf';

export const runCompress: JobWork<'compress'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  try {
    stopIfCancelled(signal);
    const source = await readSource(job.input);
    const password = secrets.open?.[0] ?? '';
    const { target } = job;
    const tries = target === undefined ? [job.preset] : TARGET_TRIES;
    let best: Made | null = null;
    for (const [at, preset] of tries.entries()) {
      stopIfCancelled(signal);
      const made = await compressOnce(
        source,
        password,
        preset,
        signal,
        (percent) => progress(((at + percent / 100) / tries.length) * 90),
      );
      if (!best || made.bytes.length < best.bytes.length) best = made;
      if (target === undefined || made.bytes.length <= target) break;
    }
    if (!best || savingOf(source.length, best.bytes.length) === 'as-small') {
      return { files: [], note: ALREADY_SMALL };
    }
    const kept = best;
    const file = path.join(dir, RESULT);
    await writeBytesChecked(
      kept.bytes,
      file,
      (written) => verifySaved(written, { sizes: kept.sizes, password }),
      signal,
    );
    progress(100);
    const missed = target !== undefined && kept.bytes.length > target;
    return {
      files: [file],
      ...(missed && { note: missedTarget(target, kept.bytes.length) }),
    };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
