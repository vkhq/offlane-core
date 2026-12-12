// What kind of image a file is, from its first bytes rather than its name,
// and what each kind can hold. Image tools decide what to make from this, so
// a PNG named .jpg is treated as the PNG it is, and anything that isn't an
// image Offlane reads (an SVG, a PDF, text) is refused before any decoder
// sees it.
//
// No Electron, sharp or Node import: tests and both processes load it.

/** The image formats Offlane reads. HEIC, BMP and camera RAW are opened
 *  through the operating system (see os-image.ts); the rest by sharp. RAW
 *  is read and never written. */
export type ImageFormat =
  | 'jpeg'
  | 'png'
  | 'webp'
  | 'gif'
  | 'tiff'
  | 'avif'
  | 'heic'
  | 'bmp'
  | 'raw';

/** The formats Convert Images makes, as its options name them. */
export const convertFormats = {
  JPEG: 'jpeg',
  PNG: 'png',
  WebP: 'webp',
  HEIC: 'heic',
  AVIF: 'avif',
  TIFF: 'tiff',
} as const satisfies Record<string, ImageFormat>;

/** What a sniffed file turned out to be: an image Offlane reads, an SVG
 *  (refused: it can point at other files), or nothing it knows. */
export type Sniffed = ImageFormat | 'svg' | null;

const ascii = (bytes: Uint8Array, from: number, text: string) => {
  if (bytes.length < from + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[from + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

/** The ISO base media brands (the `ftyp` box) of HEIC and AVIF files. */
const heicBrands = ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1'];
const avifBrands = ['avif', 'avis'];

/**
 * The format of an image from its first bytes (64 are plenty), or 'svg', or
 * null. A HEIF file is AVIF if any of its brands says so, else HEIC.
 *
 * These bytes alone can't tell a camera RAW file from a TIFF, as many RAW
 * kinds are TIFF files inside: the image tools ask raw/detect.ts, which
 * reads further and looks at the name too, and never this directly.
 */
export function sniffImage(bytes: Uint8Array): Sniffed {
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'jpeg';
  }
  if (ascii(bytes, 0, '\x89PNG\r\n\x1a\n')) return 'png';
  if (ascii(bytes, 0, 'RIFF') && ascii(bytes, 8, 'WEBP')) return 'webp';
  if (ascii(bytes, 0, 'GIF87a') || ascii(bytes, 0, 'GIF89a')) return 'gif';
  if (ascii(bytes, 0, 'II*\0') || ascii(bytes, 0, 'MM\0*')) return 'tiff';
  // BigTIFF: the same, with room for files over 4 GB.
  if (ascii(bytes, 0, 'II+\0') || ascii(bytes, 0, 'MM\0+')) return 'tiff';
  if (ascii(bytes, 0, 'BM') && bytes.length >= 26) return 'bmp';
  if (ascii(bytes, 4, 'ftyp')) {
    const size = readUint32(bytes, 0, false);
    const end = Math.min(bytes.length, size >= 16 ? size : 16);
    const brands: string[] = [];
    for (let at = 8; at + 4 <= end; at += 4) {
      if (at === 12) continue; // The minor version, not a brand.
      brands.push(String.fromCharCode(...bytes.subarray(at, at + 4)));
    }
    if (brands.some((brand) => avifBrands.includes(brand))) return 'avif';
    if (brands.some((brand) => heicBrands.includes(brand))) return 'heic';
    return null;
  }
  // An SVG is text: skip a byte order mark and white space, then look for
  // its tag in what follows (an XML declaration or comment may come first).
  const text = String.fromCharCode(...bytes.subarray(0, 512))
    .replace(/^﻿|^\xEF\xBB\xBF/, '')
    .trimStart()
    .toLowerCase();
  if (
    text.startsWith('<svg') ||
    (text.startsWith('<?xml') && text.includes('<svg')) ||
    (text.startsWith('<!--') && text.includes('<svg'))
  ) {
    return 'svg';
  }
  return null;
}

/** A 32-bit whole number at `at`, or 0 past the end. */
export function readUint32(bytes: Uint8Array, at: number, little: boolean) {
  if (at < 0 || at + 4 > bytes.length) return 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return view.getUint32(at, little);
}

/** A BMP's size in pixels, from its header, or null if it can't be read.
 *  A bottom-up BMP gives its height as a negative number. */
export function bmpSize(bytes: Uint8Array) {
  if (!ascii(bytes, 0, 'BM') || bytes.length < 26) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = Math.abs(view.getInt32(18, true));
  const height = Math.abs(view.getInt32(22, true));
  return width > 0 && height > 0 ? { width, height } : null;
}

/** The extension a format's files are saved with. */
export const extensionOf: Record<ImageFormat, string> = {
  jpeg: 'jpg',
  png: 'png',
  webp: 'webp',
  gif: 'gif',
  tiff: 'tiff',
  avif: 'avif',
  heic: 'heic',
  bmp: 'bmp',
  // Never written: only the name a RAW file is copied to for macOS to read.
  raw: 'dng',
};

/** A format's name as a person reads it. */
export const nameOf: Record<ImageFormat, string> = {
  jpeg: 'JPEG',
  png: 'PNG',
  webp: 'WebP',
  gif: 'GIF',
  tiff: 'TIFF',
  avif: 'AVIF',
  heic: 'HEIC',
  bmp: 'BMP',
  raw: 'RAW',
};

/** The formats Offlane's sharp can write; HEIC is written by the operating
 *  system, and BMP not at all. */
export const sharpWrites: readonly ImageFormat[] = [
  'jpeg',
  'png',
  'webp',
  'gif',
  'tiff',
  'avif',
];

/** Formats that hold transparency. */
export const holdsAlpha = (format: ImageFormat) => format !== 'jpeg';

/** Formats that hold more than one frame, as Offlane writes them. */
export const holdsAnimation = (format: ImageFormat) =>
  format === 'gif' || format === 'webp';

/** Formats whose files, as Offlane writes them, keep the camera details and
 *  dates (EXIF). libvips writes no EXIF into TIFF, and GIF has none. */
export const holdsExif = (format: ImageFormat) =>
  format !== 'tiff' && format !== 'gif' && format !== 'bmp';

/** The format a tool that keeps the format writes for `input`: the same,
 *  but PNG for a BMP, which Offlane can't write, and a JPEG for a camera
 *  RAW file, which is never written. */
export const sameFormatOut = (input: ImageFormat): ImageFormat =>
  input === 'bmp' ? 'png' : input === 'raw' ? 'jpeg' : input;
