// SPDX-License-Identifier: GPL-3.0-or-later
// A camera RAW file made into a picture the image tools can work on. macOS
// decodes it to a TIFF (decodeRaw), and that TIFF is made into a lossless
// PNG, stood upright, with the RAW file's details in it (openRaw): from
// there each tool works on it as it would on any photo. The RAW file
// itself is only ever read.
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

import { withFileSource } from '../kind';
import type { OsImage } from '../os-image';
import { ImageError, damaged, maxPixels, tooLarge } from '../plan';
import type { ImageKind } from './detect';
import { exifFromTiff } from './details';
import type { DecodedRaw } from './types';

/** Said where there is no macOS to read a RAW file. */
export const RAW_NEEDS_MAC = 'Camera RAW files can only be opened on a Mac.';

export type RawDeps = { os: OsImage; signal?: AbortSignal };

/**
 * Decodes the RAW file whose `bytes` were read, of `kind`, to a TIFF in
 * `dir`, through macOS. The bytes are written to a file of the job's own,
 * named with the RAW kind's ending, so what is decoded is what was
 * checked, and the system knows the kind.
 */
export async function decodeRaw(
  bytes: Uint8Array,
  kind: ImageKind,
  dir: string,
  deps: RawDeps,
): Promise<DecodedRaw> {
  if (!deps.os.available()) throw new ImageError(RAW_NEEDS_MAC);
  if (kind.headerPixels !== null && kind.headerPixels > maxPixels) {
    throw new ImageError(tooLarge);
  }
  const source = path.join(dir, `source.${kind.rawExtension ?? 'dng'}`);
  const tiff = path.join(dir, 'decoded.tiff');
  await writeFile(source, bytes, { flag: 'wx' });
  await deps.os.decodeRaw(source, tiff, deps.signal);
  return { tiff };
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
 * lossless PNG, upright, with its colour profile and the RAW file's details.
 * Refused if it is over the pixel limit, or isn't a TIFF at all.
 */
export async function openRaw(tiff: string): Promise<Buffer> {
  const meta = await sharp(tiff, { limitInputPixels: false })
    .metadata()
    .catch(() => null);
  if (meta?.format !== 'tiff' || !meta.width || !meta.height) {
    throw new ImageError(damaged);
  }
  if (meta.width * meta.height > maxPixels) throw new ImageError(tooLarge);
  const exif = await withFileSource(tiff, exifFromTiff).catch(() => null);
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
  return exif ? withExifChunk(png, exif) : png;
}
