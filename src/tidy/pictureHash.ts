// SPDX-License-Identifier: GPL-3.0-or-later
// A picture's difference hash, read with sharp: the picture is turned the
// way its camera meant, made grey and shrunk to 9 × 8, and those pixels go
// to dHash in shared/tidy/duplicates.ts. sharp is loaded the first time a
// picture is hashed, so the core doesn't load it until Disk Tidy looks for
// similar pictures. No Electron import.
import { DHASH_HEIGHT, DHASH_WIDTH, dHash } from '../../shared/tidy/duplicates';
import { imageKindOf } from '../images/kind';

/** The most pixels a picture may have to be hashed: past this it is left
 *  out rather than decoded, as a huge one would hold the scan up. */
const MOST_PIXELS = 200_000_000;

export interface PictureHash {
  hash: string;
  width: number;
  height: number;
}

/** A picture's hash and size, or null when it can't be read as one. */
export type HashPicture = (file: string) => Promise<PictureHash | null>;

/** The kinds hashed: those sharp reads as they are. A camera RAW file
 *  named like a TIFF would be read as its small preview, so it isn't
 *  hashed. */
const HASHED = new Set(['jpeg', 'png', 'webp', 'gif', 'tiff', 'avif']);

export const hashPicture: HashPicture = async (file) => {
  const { format } = await imageKindOf(file);
  if (!format || !HASHED.has(format)) return null;
  const { default: sharp } = await import('sharp');
  try {
    const image = sharp(file, {
      limitInputPixels: MOST_PIXELS,
      failOn: 'error',
      animated: false,
      sequentialRead: true,
    });
    const meta = await image.metadata();
    if (!meta.width || !meta.height) return null;
    // An orientation of 5 to 8 turns the picture on its side.
    const sideways = (meta.orientation ?? 1) >= 5;
    const { data, info } = await image
      .rotate()
      // A see-through picture is laid on white, as it is mostly seen.
      .flatten({ background: '#ffffff' })
      .toColourspace('b-w')
      .resize(DHASH_WIDTH, DHASH_HEIGHT, { fit: 'fill', kernel: 'linear' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.channels !== 1) return null;
    const hash = dHash(data);
    if (hash === null) return null;
    return {
      hash,
      width: sideways ? meta.height : meta.width,
      height: sideways ? meta.width : meta.height,
    };
  } catch {
    return null;
  }
};
