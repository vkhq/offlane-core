// A picture's size in pixels, read from the start of its file without
// decoding it: so a picture too large to work on is refused, in words,
// before any work, rather than filling the memory of what decodes it.
//
// Pure: no Electron, Node or React imports. It reads only the bytes it is
// given, never past them, and answers null for anything it can't be sure
// of, so a damaged or crafted file is left for the real decoder to refuse.

/** A picture's width and height, in pixels. */
export interface PictureSize {
  width: number;
  height: number;
}

/** How many bytes from the start of a file are enough to find its size:
 *  a JPEG's camera data, which comes before its size, may be long. */
export const SIZE_BYTES = 512 * 1024;

const ascii = (bytes: Uint8Array, at: number, length: number) =>
  String.fromCharCode(...bytes.subarray(at, at + length));

/** Reads unsigned numbers from `bytes`, or null past their end. */
function reader(bytes: Uint8Array, little = false) {
  const has = (at: number, length: number) =>
    at >= 0 && at + length <= bytes.length;
  return {
    u8: (at: number) => (has(at, 1) ? bytes[at] : null),
    u16: (at: number) =>
      has(at, 2)
        ? little
          ? bytes[at] | (bytes[at + 1] << 8)
          : (bytes[at] << 8) | bytes[at + 1]
        : null,
    u24le: (at: number) =>
      has(at, 3)
        ? bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16)
        : null,
    u32: (at: number) =>
      has(at, 4)
        ? little
          ? (bytes[at] |
              (bytes[at + 1] << 8) |
              (bytes[at + 2] << 16) |
              (bytes[at + 3] << 24)) >>>
            0
          : ((bytes[at] << 24) |
              (bytes[at + 1] << 16) |
              (bytes[at + 2] << 8) |
              bytes[at + 3]) >>>
            0
        : null,
  };
}

/** A size, or null unless both sides are whole and above zero. */
const sized = (width: number | null, height: number | null) =>
  width && height && width > 0 && height > 0 ? { width, height } : null;

function png(bytes: Uint8Array): PictureSize | null {
  // The signature, then the IHDR chunk's width and height.
  if (ascii(bytes, 12, 4) !== 'IHDR') return null;
  const read = reader(bytes);
  return sized(read.u32(16), read.u32(20));
}

function gif(bytes: Uint8Array): PictureSize | null {
  const read = reader(bytes, true);
  return sized(read.u16(6), read.u16(8));
}

function bmp(bytes: Uint8Array): PictureSize | null {
  const read = reader(bytes, true);
  const header = read.u32(14);
  if (header === 12) return sized(read.u16(18), read.u16(20));
  const width = read.u32(18);
  const height = read.u32(22);
  if (width === null || height === null) return null;
  // A negative height means its rows run from the top.
  return sized(width | 0, Math.abs(height | 0));
}

function jpeg(bytes: Uint8Array): PictureSize | null {
  const read = reader(bytes);
  let at = 2;
  while (at < bytes.length) {
    if (read.u8(at) !== 0xff) return null;
    const marker = read.u8(at + 1);
    if (marker === null) return null;
    // Fill bytes, and markers that stand alone.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    const length = read.u16(at + 2);
    if (length === null || length < 2) return null;
    // A start of frame, any but the colour tables' and arithmetic's own
    // markers, holds the height, then the width.
    const frame =
      marker >= 0xc0 &&
      marker <= 0xcf &&
      marker !== 0xc4 &&
      marker !== 0xc8 &&
      marker !== 0xcc;
    if (frame) return sized(read.u16(at + 7), read.u16(at + 5));
    // The pictures' data starts: no frame came before it.
    if (marker === 0xda || marker === 0xd9) return null;
    at += 2 + length;
  }
  return null;
}

function webp(bytes: Uint8Array): PictureSize | null {
  const read = reader(bytes, true);
  switch (ascii(bytes, 12, 4)) {
    case 'VP8 ': {
      const width = read.u16(26);
      const height = read.u16(28);
      return sized(
        width === null ? null : width & 0x3fff,
        height === null ? null : height & 0x3fff,
      );
    }
    case 'VP8L': {
      const bits = read.u32(21);
      if (bits === null) return null;
      return sized((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
    }
    case 'VP8X': {
      const width = read.u24le(24);
      const height = read.u24le(27);
      return sized(
        width === null ? null : width + 1,
        height === null ? null : height + 1,
      );
    }
    default:
      return null;
  }
}

function tiff(bytes: Uint8Array): PictureSize | null {
  const little = bytes[0] === 0x49;
  const read = reader(bytes, little);
  const first = read.u32(4);
  if (first === null) return null;
  const count = read.u16(first);
  if (count === null) return null;
  let width: number | null = null;
  let height: number | null = null;
  for (let i = 0; i < count; i++) {
    const entry = first + 2 + i * 12;
    const tag = read.u16(entry);
    const type = read.u16(entry + 2);
    if (tag === null || type === null) return null;
    // A short or a long, held in the entry itself.
    const value = type === 3 ? read.u16(entry + 8) : read.u32(entry + 8);
    if (tag === 256) width = value;
    if (tag === 257) height = value;
  }
  return sized(width, height);
}

/** HEIC and AVIF: the largest picture any `ispe` box says it holds (the
 *  whole picture, beside its tiles and its thumbnail). */
function heif(bytes: Uint8Array): PictureSize | null {
  const read = reader(bytes);
  let best: PictureSize | null = null;
  for (let at = 4; at + 16 <= bytes.length; at++) {
    if (
      bytes[at] !== 0x69 ||
      bytes[at + 1] !== 0x73 ||
      bytes[at + 2] !== 0x70 ||
      bytes[at + 3] !== 0x65
    ) {
      continue;
    }
    const found = sized(read.u32(at + 8), read.u32(at + 12));
    if (
      found &&
      (!best || found.width * found.height > best.width * best.height)
    ) {
      best = found;
    }
  }
  return best;
}

/**
 * The size of the picture whose file starts with `bytes`, from its header:
 * PNG, JPEG, GIF, BMP, WebP, TIFF, HEIC and AVIF. Null for any other kind,
 * or one whose size isn't in the bytes given.
 */
export function pictureSize(bytes: Uint8Array): PictureSize | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0x89 && ascii(bytes, 1, 3) === 'PNG') return png(bytes);
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return jpeg(bytes);
  if (ascii(bytes, 0, 4) === 'GIF8') return gif(bytes);
  if (ascii(bytes, 0, 2) === 'BM') return bmp(bytes);
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    return webp(bytes);
  }
  const order = ascii(bytes, 0, 4);
  if (order === 'II*\0' || order === 'MM\0*') return tiff(bytes);
  if (ascii(bytes, 4, 4) === 'ftyp') return heif(bytes);
  return null;
}

/** The most pixels a picture may have to be worked on: about 16,000 by
 *  16,000, as the image tools take. */
export const MAX_PICTURE_PIXELS = 268_402_689;

/** Why a picture of `size` can't be worked on, in words naming `name`; null
 *  when it can. */
export function pictureTooLarge(
  name: string,
  size: PictureSize | null,
): string | null {
  if (!size || size.width * size.height <= MAX_PICTURE_PIXELS) return null;
  const width = size.width.toLocaleString('en-GB');
  const height = size.height.toLocaleString('en-GB');
  return `${name} is too large to read: ${width} × ${height} pixels, past the 268 million Offlane takes. Make it smaller with Resize Images, then try again.`;
}
