// SPDX-License-Identifier: GPL-3.0-or-later
// What kind of image a file is, camera RAW files included: the one decision
// every image tool makes before it opens a picture, so that a RAW file is
// never given to sharp. sharp reads a DNG, or any RAW file that is a TIFF
// inside, as the small preview its first picture is, and would make a
// "converted" photo a few hundred pixels wide without a word.
//
// Some RAW kinds have a mark of their own at the start. Many are TIFF files
// inside (DNG, NEF, ARW, PEF and others): a DNG says so with a DNGVersion
// tag in its first directory, which can be long and can start anywhere in
// the file, so it is read where the file says it is, not only from the
// first bytes. The others have no tag of their own, and their name's
// ending is taken as the second sign. A TIFF with neither stays a TIFF.
//
// Every offset and count in the file is treated as hostile: each read is
// checked against the file's size and capped, so a crafted file can make
// this read at most a few hundred kilobytes, and never loop.
//
// No Electron, sharp or Node import: the bytes come from a `ByteSource`,
// over a file or over bytes already in memory.
import { type RawExtension, rawExtensionOf } from '../../../shared/images/raw';
import { type Sniffed, sniffImage } from '../formats';

/** Somewhere bytes are read from: a file, or bytes in memory. `read` may
 *  give fewer bytes than asked for, at the end, and never more. */
export type ByteSource = {
  size: number;
  read: (at: number, length: number) => Promise<Uint8Array>;
};

/** What a file was found to be. */
export type ImageKind = {
  format: Sniffed;
  /** For a RAW file, the ending its copy is given, so the system knows
   *  which kind of RAW file it is reading; null for any other. */
  rawExtension: RawExtension | null;
  /** The most pixels any picture in a TIFF-based file says it has, or
   *  null if none says. Only ever used to refuse a file early: a header
   *  can lie, so the picture is checked again once decoded. */
  headerPixels: number | null;
};

/** How much of the start of a file is read first. */
export const HEAD_BYTES = 512;

/** More entries than any real directory has. Past this a directory is
 *  read no further. */
const MAX_ENTRIES = 1024;

/** More sub-pictures than any camera writes. */
const MAX_SUBS = 16;

const DNG_VERSION = 0xc612;
const IMAGE_WIDTH = 256;
const IMAGE_LENGTH = 257;
const SUB_IFDS = 330;

const ascii = (bytes: Uint8Array, from: number, text: string) => {
  if (bytes.length < from + text.length) return false;
  for (let i = 0; i < text.length; i++) {
    if (bytes[from + i] !== text.charCodeAt(i)) return false;
  }
  return true;
};

/**
 * The RAW kinds with a mark of their own at the start, as the endings each
 * is saved with (the first is the usual one), or null.
 */
export function rawSignature(head: Uint8Array): RawExtension[] | null {
  // Canon's newer RAW files are ISO media files of their own brand.
  if (ascii(head, 4, 'ftyp') && ascii(head, 8, 'crx ')) return ['cr3'];
  if (ascii(head, 0, 'FUJIFILMCCD-RAW')) return ['raf'];
  // Olympus and OM System: a TIFF header with its own magic number.
  if (ascii(head, 0, 'IIRO') || ascii(head, 0, 'IIRS')) return ['orf'];
  if (ascii(head, 0, 'MMOR')) return ['orf'];
  // Panasonic, and Leica's cameras made with it.
  if (ascii(head, 0, 'IIU\0')) return ['rw2', 'rwl'];
  // Canon's older RAW files are TIFF files that say so after the header.
  if (ascii(head, 0, 'II*\0') && ascii(head, 8, 'CR\x02')) return ['cr2'];
  if (ascii(head, 0, 'II\x1a\0\0\0HEAPCCDR')) return ['crw'];
  if (ascii(head, 0, '\0MRM')) return ['mrw'];
  if (ascii(head, 0, 'FOVb')) return ['x3f'];
  return null;
}

/** A whole number of `size` bytes (1, 2, 4 or 8) at `at`, or null past the
 *  end. One of 8 bytes past what a file can have is null too. */
function number(
  bytes: Uint8Array,
  at: number,
  size: number,
  little: boolean,
): number | null {
  if (at < 0 || at + size > bytes.length) return null;
  let value = 0;
  for (let i = 0; i < size; i++) {
    const byte = bytes[little ? at + size - 1 - i : at + i];
    value = value * 256 + byte;
  }
  return Number.isSafeInteger(value) ? value : null;
}

/** The bytes each kind of field value takes, for the kinds read here. */
const valueSizes: Record<number, number> = {
  1: 1, // BYTE
  3: 2, // SHORT
  4: 4, // LONG
  13: 4, // IFD
  16: 8, // LONG8
  18: 8, // IFD8
};

type Field = { tag: number; type: number; count: number; value: Uint8Array };

/** How a TIFF lays out its directories: its byte order, and whether it is
 *  a BigTIFF, whose counts and offsets are 8 bytes long. */
type Layout = { little: boolean; big: boolean; size: number };

/** A directory's fields, read at `at`, or null if it isn't inside the
 *  file. At most MAX_ENTRIES are read, and only those wholly inside. */
async function directory(
  source: ByteSource,
  layout: Layout,
  at: number,
): Promise<Field[] | null> {
  const { little, big, size } = layout;
  const countSize = big ? 8 : 2;
  const entrySize = big ? 20 : 12;
  const inline = big ? 8 : 4;
  // Never inside the header, and the count at least must be in the file.
  if (!Number.isSafeInteger(at) || at < (big ? 16 : 8)) return null;
  if (at + countSize > size) return null;
  const count = number(await source.read(at, countSize), 0, countSize, little);
  if (count === null || count === 0) return null;
  const wanted = Math.min(count, MAX_ENTRIES) * entrySize;
  const entries = await source.read(at + countSize, wanted);
  const fields: Field[] = [];
  for (let start = 0; start + entrySize <= entries.length; start += entrySize) {
    const tag = number(entries, start, 2, little);
    const type = number(entries, start + 2, 2, little);
    const items = number(entries, start + 4, big ? 8 : 4, little);
    if (tag === null || type === null || items === null) break;
    const valueAt = start + (big ? 12 : 8);
    fields.push({
      tag,
      type,
      count: items,
      value: entries.subarray(valueAt, valueAt + inline),
    });
  }
  return fields;
}

/** A field's values, if they are whole numbers of a kind read here: from
 *  the entry itself, or where it points, up to `most` of them. */
async function values(
  source: ByteSource,
  layout: Layout,
  field: Field,
  most: number,
): Promise<number[]> {
  const size = valueSizes[field.type];
  if (!size || field.count === 0) return [];
  const count = Math.min(field.count, most);
  const inline = layout.big ? 8 : 4;
  let bytes = field.value;
  if (field.count * size > inline) {
    const at = number(field.value, 0, inline, layout.little);
    if (at === null || at < 8 || at >= layout.size) return [];
    bytes = await source.read(at, count * size);
  }
  const found: number[] = [];
  for (let i = 0; i < count; i++) {
    const value = number(bytes, i * size, size, layout.little);
    if (value === null) break;
    found.push(value);
  }
  return found;
}

/** The pixels a directory says its picture has, or null if it doesn't. */
async function pixelsOf(
  source: ByteSource,
  layout: Layout,
  fields: Field[],
): Promise<number | null> {
  const side = async (tag: number) => {
    const field = fields.find((one) => one.tag === tag);
    return field ? ((await values(source, layout, field, 1))[0] ?? 0) : 0;
  };
  const pixels = (await side(IMAGE_WIDTH)) * (await side(IMAGE_LENGTH));
  return pixels > 0 ? pixels : null;
}

/**
 * What a TIFF's first directory says: whether it has a DNGVersion tag, and
 * the most pixels it or any sub-picture it points to says it has. Null if
 * its header or first directory can't be read.
 */
async function readTiff(
  source: ByteSource,
  head: Uint8Array,
): Promise<{ dng: boolean; pixels: number | null } | null> {
  const little = ascii(head, 0, 'II');
  const magic = number(head, 2, 2, little);
  const big = magic === 43;
  if (magic !== 42 && !big) return null;
  // A BigTIFF says its offsets are 8 bytes long, and nothing else.
  if (big && (number(head, 4, 2, little) !== 8 || number(head, 6, 2, little))) {
    return null;
  }
  const layout = { little, big, size: source.size };
  const first = number(head, big ? 8 : 4, big ? 8 : 4, little);
  if (first === null) return null;
  const fields = await directory(source, layout, first);
  if (!fields) return null;
  const dng = fields.some(
    (field) => field.tag === DNG_VERSION && field.count > 0,
  );
  let pixels = await pixelsOf(source, layout, fields);
  const subs = fields.find((field) => field.tag === SUB_IFDS);
  if (subs) {
    // Each is read once, whatever the file says.
    const offsets = new Set(await values(source, layout, subs, MAX_SUBS));
    offsets.delete(first);
    for (const at of offsets) {
      const sub = await directory(source, layout, at);
      const more = sub && (await pixelsOf(source, layout, sub));
      if (more && (!pixels || more > pixels)) pixels = more;
    }
  }
  return { dng, pixels };
}

/** A RAW file's kind, with the ending its copy is given: the name's own,
 *  if it is one this kind is saved with. */
const raw = (
  endings: RawExtension[],
  named: RawExtension | null,
  pixels: number | null,
): ImageKind => ({
  format: 'raw',
  rawExtension: named && endings.includes(named) ? named : endings[0],
  headerPixels: pixels,
});

/**
 * What kind of image `source` is, with `name` as the second sign for the
 * RAW kinds that are TIFF files inside and have no tag of their own. A
 * plain TIFF, whoever made it, stays a TIFF; so does one whose directory
 * can't be read, for sharp to judge.
 */
export async function detectImage(
  source: ByteSource,
  name: string,
): Promise<ImageKind> {
  const plain = (format: Sniffed): ImageKind => ({
    format,
    rawExtension: null,
    headerPixels: null,
  });
  if (!Number.isSafeInteger(source.size) || source.size <= 0) {
    return plain(null);
  }
  const head = await source.read(0, Math.min(HEAD_BYTES, source.size));
  const named = rawExtensionOf(name);
  const signed = rawSignature(head);
  if (signed) return raw(signed, named, null);
  const sniffed = sniffImage(head);
  if (sniffed !== 'tiff') return plain(sniffed);
  const tiff = await readTiff(source, head);
  if (tiff?.dng) return raw(['dng', 'gpr'], named, tiff.pixels);
  if (named) return raw([named], named, tiff?.pixels ?? null);
  return plain('tiff');
}

/** Bytes already in memory, as a `ByteSource`. */
export const bytesSource = (bytes: Uint8Array): ByteSource => ({
  size: bytes.length,
  read: async (at, length) =>
    at < 0 || at >= bytes.length
      ? new Uint8Array()
      : bytes.subarray(at, Math.min(bytes.length, at + Math.max(0, length))),
});
