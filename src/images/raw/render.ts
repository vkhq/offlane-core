// SPDX-License-Identifier: GPL-3.0-or-later
// A RAW file macOS can't open, made by LibRaw instead (offlane-raw's
// `render`), with its tones matched to the camera's own preview (tone.ts),
// as a 16-bit TIFF the image tools then work on as they would on macOS's.
//
// The render and the preview are each shrunk once, to a few hundred pixels,
// to find the tone step; it is then applied to the whole render at 16 bits,
// a band of rows at a time, into a new TIFF (tiff16.ts): a picture of a
// hundred million pixels is never in memory whole, here.
//
// Where LibRaw can't render the file either, the camera's preview is used
// if it is large enough to stand for the photo, with a note saying so; a
// smaller one is left for Convert Images' own Camera's Preview choice.
//
// Everything is written in the job's folder, which the caller deletes, and
// what isn't needed any more is deleted as it goes, so a full disk is met
// as late as it can be. Runs in the image worker. No Electron import.
import { constants } from 'node:fs';
import { open, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import sharp from 'sharp';

import { RawError, type RawReader, rawWords } from '../../engines/libraw';
import { RAW_UNREADABLE } from '../os-image';
import { ImageError, maxPixels, tooLarge } from '../plan';
import { exifFromFacts, jpegWithExif } from './previewJpeg';
import { isDisplayP3, toDisplayP3 } from './profile';
import { readRows, readTiff16, writeTiff16 } from './tiff16';
import {
  type Picture,
  type Tone,
  curveTable,
  fitTone,
  matchPreview,
  stretchTone,
  toneRow,
} from './tone';
import type { RawFacts, RawPreview } from './types';

/** The notes on what LibRaw made. */
export const LIBRAW_MATCHED =
  'Made with LibRaw, as macOS can’t open this camera’s files yet. Colours follow the camera’s own preview.';
export const LIBRAW_UNMATCHED =
  'Made with LibRaw, as macOS can’t open this camera’s files yet. Colours may differ from the camera’s.';
export const LIBRAW_PREVIEW =
  'This is the preview the camera saved, as neither macOS nor LibRaw can open this camera’s files yet.';

/** A preview at least this large can stand for the photo. */
export const LARGE_PREVIEW = 2_000_000;
/** The largest preview read into memory: far more than any camera saves. */
const MAX_PREVIEW_BYTES = 128 * 1024 ** 2;
/** The longest side the render and preview are first shrunk to. */
const SHRUNK = 600;
/** How many rows are read, toned and written at a time. */
const BAND = 64;

/** What LibRaw made: a TIFF with the details to keep, or the camera's own
 *  JPEG, each with its note. */
export type LibRawMade =
  | { tiff: string; exif: Uint8Array; note: string }
  | { jpeg: Uint8Array; note: string };

/** How the tones were found, for the RAW check to print. */
export type ToneReport =
  | {
      way: 'matched';
      before: number;
      after: number;
      saturation: number;
      quarters: number;
      grey: boolean;
      ms: number;
    }
  | { way: 'stretched'; why: string; ms: number };

/** Throws `error` as words a person can read. A RawError's words are the
 *  reader's own (never the program's); a file LibRaw can't read either is
 *  said as macOS says it, so Convert Images can offer the preview. */
function plain(error: unknown): never {
  if (error instanceof RawError) {
    if (error.code === 'too-big') throw new ImageError(tooLarge);
    if (error.code === 'unsupported') throw new ImageError(RAW_UNREADABLE);
    throw new ImageError(error.message);
  }
  throw error;
}

/** Reads a file the reader made, no larger than `most`, not by a link. */
async function readOurs(file: string, most: number): Promise<Buffer> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > most) {
      throw new ImageError(rawWords('failed'));
    }
    return await readFile(handle);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The camera's largest JPEG preview, as listed, or null. */
const largestJpeg = (facts: RawFacts) =>
  facts.previews
    .filter((preview) => preview.format === 'jpeg')
    .reduce<RawFacts['previews'][number] | null>(
      (best, one) =>
        !best || one.width * one.height > best.width * best.height ? one : best,
      null,
    );

/** The camera's preview, taken out to `out` and read, or null if it has
 *  none or it can't be taken out. */
async function takePreview(
  reader: RawReader,
  source: string,
  out: string,
  signal?: AbortSignal,
): Promise<{ bytes: Buffer; preview: RawPreview } | null> {
  try {
    const preview = await reader.preview(source, out, signal);
    const bytes = await readOurs(out, MAX_PREVIEW_BYTES);
    return { bytes, preview };
  } catch (error) {
    if (signal?.aborted) throw new ImageError('Cancelled');
    if (error instanceof RawError && error.code === 'cancelled') {
      throw new ImageError('Cancelled');
    }
    return null;
  } finally {
    await rm(out, { force: true }).catch(() => {});
  }
}

/** A JPEG shrunk to at most SHRUNK pixels along its longest side, as it is
 *  stored (not turned), in sRGB; null if it can't be read. */
async function shrunkJpeg(bytes: Buffer): Promise<Picture | null> {
  try {
    const { data, info } = await sharp(bytes, {
      limitInputPixels: maxPixels,
      failOn: 'truncated',
    })
      .timeout({ seconds: 60 })
      .resize({ width: SHRUNK, height: SHRUNK, fit: 'inside' })
      .removeAlpha()
      .toColourspace('srgb')
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 3) return null;
    const out = new Float32Array(info.width * info.height * 3);
    for (let i = 0; i < out.length; i++) out[i] = data[i] / 255;
    return { width: info.width, height: info.height, data: out };
  } catch {
    return null;
  }
}

/**
 * The tone step for a render shrunk to `render`, from the camera's preview
 * if there is one that is the same picture; else a gentle stretch.
 */
export function chooseTone(
  render: Picture,
  preview: Picture | null,
): { tone: Tone; matched: boolean; report: ToneReport } {
  const started = performance.now();
  const stretched = (why: string) => ({
    tone: stretchTone(render),
    matched: false,
    report: {
      way: 'stretched' as const,
      why,
      ms: performance.now() - started,
    },
  });
  if (!preview) return stretched('no preview');
  const matched = matchPreview(render, preview);
  if (typeof matched === 'string') return stretched(matched);
  const fitted = fitTone(matched.render, matched.preview, {
    grey: matched.grey,
  });
  return {
    tone: fitted.tone,
    matched: true,
    report: {
      way: 'matched',
      before: fitted.before,
      after: fitted.after,
      saturation: fitted.tone.saturation,
      quarters: matched.quarters,
      grey: matched.grey,
      ms: performance.now() - started,
    },
  };
}

/** Throws if the job was cancelled. */
const checkCancelled = (signal?: AbortSignal) => {
  if (signal?.aborted) throw new ImageError('Cancelled');
};

/**
 * The render in `file`, checked, shrunk, toned by what its shrunk copy and
 * `preview` (in sRGB) say, and written to `out`. Its colour profile is
 * kept, and the two are compared in its colours.
 */
export async function toneRender(
  file: string,
  out: string,
  preview: Picture | null,
  signal?: AbortSignal,
  said: { width: number; height: number } | null = null,
): Promise<{ matched: boolean; report: ToneReport }> {
  // Not by a link: only a file the program made itself.
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => {
    throw new ImageError(rawWords('failed'));
  });
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new ImageError(rawWords('failed'));
    const tiff = await readTiff16(handle, info.size, maxPixels).catch(() => {
      throw new ImageError(rawWords('failed'));
    });
    // What the program said it made must be what it made.
    if (said && (said.width !== tiff.width || said.height !== tiff.height)) {
      throw new ImageError(rawWords('failed'));
    }

    // Shrunk by a whole factor, each pixel the mean of its block.
    const factor = Math.max(
      1,
      Math.ceil(Math.max(tiff.width, tiff.height) / SHRUNK),
    );
    const width = Math.ceil(tiff.width / factor);
    const height = Math.ceil(tiff.height / factor);
    const sums = new Float64Array(width * height * 3);
    const counts = new Uint32Array(width * height);
    for (let from = 0; from < tiff.height; from += BAND) {
      checkCancelled(signal);
      const rows = Math.min(BAND, tiff.height - from);
      const band = await readRows(handle, tiff, from, rows);
      for (let row = 0; row < rows; row++) {
        const y = Math.floor((from + row) / factor);
        for (let x = 0; x < tiff.width; x++) {
          const at = (row * tiff.width + x) * 3;
          const cell = y * width + Math.floor(x / factor);
          sums[cell * 3] += band[at];
          sums[cell * 3 + 1] += band[at + 1];
          sums[cell * 3 + 2] += band[at + 2];
          counts[cell]++;
        }
      }
    }
    const shrunk = new Float32Array(width * height * 3);
    for (let cell = 0; cell < counts.length; cell++) {
      for (let c = 0; c < 3; c++) {
        shrunk[cell * 3 + c] = sums[cell * 3 + c] / counts[cell] / 65535;
      }
    }
    const chosen = chooseTone(
      { width, height, data: shrunk },
      preview && isDisplayP3(tiff.icc) ? toDisplayP3(preview) : preview,
    );
    const table = curveTable(chosen.tone);

    const output = await open(out, 'wx');
    try {
      const writer = writeTiff16(output, tiff.width, tiff.height, tiff.icc);
      for (let from = 0; from < tiff.height; from += BAND) {
        checkCancelled(signal);
        const rows = Math.min(BAND, tiff.height - from);
        const band = await readRows(handle, tiff, from, rows);
        toneRow(band, chosen.tone, table);
        await writer.write(band);
      }
      await writer.finish();
    } finally {
      await output.close().catch(() => {});
    }
    return { matched: chosen.matched, report: chosen.report };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Makes the RAW file `source` (the job's own copy) with LibRaw, in `dir`.
 * Its details are what the reader read of it, and it is upright.
 */
export async function renderWithLibRaw(
  source: string,
  dir: string,
  reader: RawReader,
  {
    signal,
    onTone,
  }: { signal?: AbortSignal; onTone?: (report: ToneReport) => void } = {},
): Promise<LibRawMade> {
  let facts: RawFacts;
  try {
    facts = await reader.identify(source, signal);
  } catch (error) {
    checkCancelled(signal);
    plain(error);
  }
  checkCancelled(signal);
  // A picture said to be larger than the limit isn't rendered at all.
  if (facts.width && facts.height && facts.width * facts.height > maxPixels) {
    throw new ImageError(tooLarge);
  }

  // The camera's preview first: to match the tones to, or to stand for
  // the photo if LibRaw can't render it.
  const taken = largestJpeg(facts)
    ? await takePreview(reader, source, path.join(dir, 'preview.jpg'), signal)
    : null;
  checkCancelled(signal);

  const rendered = path.join(dir, 'render.tiff');
  const toned = path.join(dir, 'toned.tiff');
  try {
    let said: { width: number; height: number } | null = null;
    try {
      said = await reader.render(source, rendered, signal);
    } catch (error) {
      checkCancelled(signal);
      if (error instanceof RawError && error.code === 'unsupported') {
        return previewInstead(taken, facts);
      }
      plain(error);
    }
    checkCancelled(signal);
    const preview = taken ? await shrunkJpeg(taken.bytes) : null;
    checkCancelled(signal);
    const { matched, report } = await toneRender(
      rendered,
      toned,
      preview,
      signal,
      said,
    );
    onTone?.(report);
    return {
      tiff: toned,
      exif: exifFromFacts(facts, 1),
      note: matched ? LIBRAW_MATCHED : LIBRAW_UNMATCHED,
    };
  } catch (error) {
    await rm(toned, { force: true }).catch(() => {});
    throw error;
  } finally {
    // Not needed once toned, nor if anything failed: it is as large as
    // the picture.
    await rm(rendered, { force: true }).catch(() => {});
  }
}

/** The camera's own preview, `taken` already, where LibRaw can't render
 *  the file: only one large enough to stand for the photo, else macOS's
 *  words stand (and Convert Images offers its own Camera's Preview). */
function previewInstead(
  taken: { bytes: Buffer; preview: RawPreview } | null,
  facts: RawFacts,
): LibRawMade {
  if (!taken || taken.preview.width * taken.preview.height < LARGE_PREVIEW) {
    throw new ImageError(RAW_UNREADABLE);
  }
  const jpeg = jpegWithExif(
    taken.bytes,
    exifFromFacts(facts, taken.preview.orientation),
    taken.preview,
  );
  if (!jpeg) throw new ImageError(RAW_UNREADABLE);
  return { jpeg, note: LIBRAW_PREVIEW };
}
