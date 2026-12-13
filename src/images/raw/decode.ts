// SPDX-License-Identifier: GPL-3.0-or-later
// A camera RAW file made into a picture the image tools can work on. macOS
// decodes it to a TIFF (decodeRaw), and that TIFF is made into a lossless
// PNG, stood upright, with the RAW file's details in it (openRaw): from
// there each tool works on it as it would on any photo. The RAW file
// itself is only ever read. This is the one place every tool's RAW file is
// decoded.
//
// Only where macOS can't open the file (a camera newer than the Mac's
// macOS) does LibRaw make it instead, if the Media toolkit has it, with a
// note saying so (render.ts); where it doesn't, the person is told how to
// get it. There is no choice of engine: macOS first, always, as it makes
// the better picture: side by side on real files from eight cameras, its had
// far less colour noise every time and nearly always more detail, and it
// corrects the lens.
//
// The picture is turned upright once, here, by the orientation macOS wrote
// into its TIFF, and the details kept with it say it is upright: so the
// tools, which stand every picture upright by its details, never turn it a
// second time.
//
// Sizes are checked before and after: from the RAW file's own header where
// it gives one, to refuse an honest file too large before macOS spends a
// minute on it, and from the TIFF macOS made, as a header can lie.
//
// Runs in the image worker. No Electron import.
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { crc32 } from 'node:zlib';

import sharp from 'sharp';

import { RawReader } from '../../engines/libraw';
import type { run as runProgram } from '../../engine/runner';
import { withFileSource } from '../kind';
import { type OsImage, RAW_UNREADABLE } from '../os-image';
import { ImageError, damaged, maxPixels, tooLarge } from '../plan';
import { type RawAccess, unreadableWords } from './access';
import type { ImageKind } from './detect';
import { exifFromTiff } from './details';
import { type ToneReport, renderWithLibRaw } from './render';
import type { DecodedRaw } from './types';

/** Said where there is no macOS to read a RAW file. */
export const RAW_NEEDS_MAC = 'Camera RAW files can only be opened on a Mac.';

export type RawDeps = {
  os: OsImage;
  signal?: AbortSignal;
  /** LibRaw, for a file macOS can't open (see access.ts). */
  raw?: RawAccess;
  /** Runs offlane-raw; tests give a fake. */
  run?: typeof runProgram;
  /** Skips macOS and goes straight to LibRaw: only for the RAW check, to
   *  measure LibRaw on files macOS can open. */
  libRawOnly?: boolean;
  /** Told how LibRaw's tones were found: for the RAW check. */
  onTone?: (report: ToneReport) => void;
};

/**
 * Decodes the RAW file whose `bytes` were read, of `kind`, in `dir`:
 * through macOS to a TIFF, or, where macOS can't, through LibRaw (to a
 * TIFF, or as the camera's own preview). The bytes are written to a file
 * of the job's own, named with the RAW kind's ending, so what is decoded
 * is what was checked, and the system knows the kind.
 */
export async function decodeRaw(
  bytes: Uint8Array,
  kind: ImageKind,
  dir: string,
  deps: RawDeps,
): Promise<DecodedRaw> {
  if (!deps.libRawOnly && !deps.os.available()) {
    throw new ImageError(RAW_NEEDS_MAC);
  }
  if (kind.headerPixels !== null && kind.headerPixels > maxPixels) {
    throw new ImageError(tooLarge);
  }
  const source = path.join(dir, `source.${kind.rawExtension ?? 'dng'}`);
  const tiff = path.join(dir, 'decoded.tiff');
  await writeFile(source, bytes, { flag: 'wx' });
  if (!deps.libRawOnly) {
    try {
      await deps.os.decodeRaw(source, tiff, deps.signal);
      return { tiff };
    } catch (error) {
      if (
        deps.signal?.aborted ||
        !(error instanceof ImageError) ||
        error.message !== RAW_UNREADABLE
      ) {
        throw error;
      }
    }
  }
  // macOS can't open it.
  const access = deps.raw ?? null;
  if (!access || !('program' in access)) {
    throw new ImageError(unreadableWords(access));
  }
  const program = access.program;
  const reader = new RawReader({ program: () => program, run: deps.run });
  const made = await renderWithLibRaw(source, dir, reader, {
    signal: deps.signal,
    onTone: deps.onTone,
  });
  return 'jpeg' in made
    ? { jpeg: made.jpeg, note: made.note }
    : { tiff: made.tiff, exif: made.exif, note: made.note };
}

/**
 * The RAW file as the picture the tools work on, and the note to give with
 * what they make of it, if any (see decodeRaw and openRaw).
 */
export async function rawPicture(
  bytes: Uint8Array,
  kind: ImageKind,
  dir: string,
  deps: RawDeps,
): Promise<{ pixels: Buffer; note?: string }> {
  const decoded = await decodeRaw(bytes, kind, dir, deps);
  if (deps.signal?.aborted) throw new ImageError('Cancelled');
  const note = decoded.note ? { note: decoded.note } : {};
  if ('jpeg' in decoded) return { pixels: Buffer.from(decoded.jpeg), ...note };
  return { pixels: await openRaw(decoded.tiff, decoded.exif), ...note };
}

/** `png` with an eXIf chunk of `exif` straight after its header, where a
 *  PNG's details go. */
export function withExifChunk(png: Buffer, exif: Uint8Array): Buffer {
  // The signature (8 bytes), then IHDR: its length, type, 13 bytes of data
  // and its checksum.
  const after = 8 + 4 + 4 + 13 + 4;
  if (png.toString('latin1', 12, 16) !== 'IHDR' || png.length < after) {
    throw new ImageError(damaged);
  }
  const chunk = Buffer.alloc(12 + exif.length);
  chunk.writeUInt32BE(exif.length, 0);
  chunk.write('eXIf', 4, 'latin1');
  chunk.set(exif, 8);
  // Its checksum covers the type and the data.
  chunk.writeUInt32BE(
    crc32(chunk.subarray(4, 8 + exif.length)),
    8 + exif.length,
  );
  return Buffer.concat([png.subarray(0, after), chunk, png.subarray(after)]);
}

/**
 * The TIFF a RAW file was decoded to, as the picture the tools work on: a
 * lossless PNG, upright, with its colour profile and the RAW file's details
 * (`exif`, or else those in the TIFF). Refused if it is over the pixel
 * limit, or isn't a TIFF at all.
 */
export async function openRaw(
  tiff: string,
  exif?: Uint8Array | null,
): Promise<Buffer> {
  const meta = await sharp(tiff, { limitInputPixels: false })
    .metadata()
    .catch(() => null);
  if (meta?.format !== 'tiff' || !meta.width || !meta.height) {
    throw new ImageError(damaged);
  }
  if (meta.width * meta.height > maxPixels) throw new ImageError(tooLarge);
  const details =
    exif === undefined
      ? await withFileSource(tiff, exifFromTiff).catch(() => null)
      : exif;
  let image = sharp(tiff, { limitInputPixels: maxPixels, failOn: 'truncated' })
    .timeout({ seconds: 120 })
    .autoOrient()
    .keepIccProfile();
  // sharp writes 8 bits a channel unless told otherwise: a picture macOS
  // gave at 16 is kept at 16 until a tool writes what it makes.
  if (meta.depth === 'ushort') {
    image = image.toColourspace((meta.channels ?? 3) >= 3 ? 'rgb16' : 'grey16');
  }
  const png = await image.png({ compressionLevel: 1 }).toBuffer();
  return details ? withExifChunk(png, details) : png;
}
