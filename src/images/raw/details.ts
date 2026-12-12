// SPDX-License-Identifier: GPL-3.0-or-later
// A RAW file's details (EXIF: camera, lens, exposure, dates, location), as
// macOS writes them into the TIFF it decodes the file to, made into an EXIF
// block of their own. libvips reads no EXIF from a TIFF, so without this a
// photo made from a RAW file would lose them all; with it, the block goes
// into the PNG the image tools work from, and each tool keeps or takes out
// what it keeps of any photo's details.
//
// Only what describes the photo is copied: IFD0's camera, dates, author
// and resolution, and the EXIF and GPS directories whole, but for the
// maker's own notes, whose offsets only hold in the file they came from.
// The orientation is always written as upright, since the pixels it goes
// with are turned upright before it is used (see decode.ts).
//
// The TIFF comes from macOS, made from a file a person gave, so it is read
// as hostile: every offset and count is checked, each value is at most a
// few kilobytes, and the block is at most what a JPEG can hold.
//
// No Electron, sharp or Node import.
import type { ByteSource } from './detect';

/** The tags of IFD0 copied: description, camera, resolution, software,
 *  date, author and copyright. */
const IFD0_TAGS = [
  0x010e, 0x010f, 0x0110, 0x011a, 0x011b, 0x0128, 0x0131, 0x0132, 0x013b,
  0x013c, 0x8298,
];

const ORIENTATION = 0x0112;
const EXIF_POINTER = 0x8769;
const GPS_POINTER = 0x8825;

/** Tags of the EXIF directory left out: the maker's notes, and the pointer
 *  to a directory that isn't copied. */
const EXIF_LEFT_OUT = [0x927c, 0xa005];

/** Bytes a value of each type takes, by the type's number. Types not here
 *  (and the IFD type, 13) are left out. */
const typeSizes: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  6: 1,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
};

/** More entries than any real directory has. */
const MAX_ENTRIES = 1024;

/** The longest value copied; a longer one (a long comment) is left out. */
const MAX_VALUE = 4096;

/** The most an EXIF block may be: a JPEG holds no more than 64 KB in it,
 *  with room for its own header. */
export const MAX_EXIF = 60_000;

/** One field, with its value's bytes, in the file's own byte order. */
export type Entry = {
  tag: number;
  type: number;
  count: number;
  value: Uint8Array;
};

export type Reader = {
  little: boolean;
  size: number;
  read: ByteSource['read'];
};

const u16 = (bytes: Uint8Array, at: number, little: boolean) =>
  at + 2 > bytes.length
    ? null
    : little
      ? bytes[at] | (bytes[at + 1] << 8)
      : (bytes[at] << 8) | bytes[at + 1];

const u32 = (bytes: Uint8Array, at: number, little: boolean) =>
  at + 4 > bytes.length
    ? null
    : (little
        ? bytes[at] |
          (bytes[at + 1] << 8) |
          (bytes[at + 2] << 16) |
          (bytes[at + 3] << 24)
        : (bytes[at] << 24) |
          (bytes[at + 1] << 16) |
          (bytes[at + 2] << 8) |
          bytes[at + 3]) >>> 0;

/** A directory's entries at `at`, with their values; null if it isn't
 *  wholly inside the file. Entries of unknown types, or too long, are left
 *  out. */
export async function entriesAt(
  reader: Reader,
  at: number,
): Promise<Entry[] | null> {
  const { little, size } = reader;
  if (at < 8 || at + 2 > size) return null;
  const count = u16(await reader.read(at, 2), 0, little);
  if (count === null || count > MAX_ENTRIES) return null;
  const table = await reader.read(at + 2, count * 12);
  if (table.length < count * 12) return null;
  const entries: Entry[] = [];
  for (let i = 0; i < count; i++) {
    const start = i * 12;
    const tag = u16(table, start, little)!;
    const type = u16(table, start + 2, little)!;
    const items = u32(table, start + 4, little)!;
    const each = typeSizes[type];
    if (!each || items === 0) continue;
    const length = each * items;
    if (length > MAX_VALUE) continue;
    let value: Uint8Array;
    if (length <= 4) {
      value = table.slice(start + 8, start + 8 + length);
    } else {
      const valueAt = u32(table, start + 8, little)!;
      if (valueAt < 8 || valueAt + length > size) continue;
      value = (await reader.read(valueAt, length)).slice();
      if (value.length < length) continue;
    }
    entries.push({ tag, type, count: items, value });
  }
  return entries;
}

/** Where a pointer entry points, if it is one. */
export function pointer(entries: Entry[], tag: number, little: boolean) {
  const entry = entries.find((one) => one.tag === tag);
  if (!entry || entry.count !== 1 || entry.value.length !== 4) return null;
  return u32(entry.value, 0, little);
}

/** Writes numbers in one byte order into a growing list of bytes. */
class Writer {
  bytes: number[] = [];
  constructor(readonly little: boolean) {}

  put(value: number, size: 2 | 4, at = this.bytes.length) {
    for (let i = 0; i < size; i++) {
      const shift = this.little ? i : size - 1 - i;
      this.bytes[at + i] = (value >>> (8 * shift)) & 0xff;
    }
  }
}

/**
 * Writes the directories in order, each followed by the values too long to
 * sit in their entries. `links` gives, for a directory, the pointer tags
 * whose values are filled in with where a later directory was put.
 */
export function write(
  little: boolean,
  directories: Entry[][],
  links: { from: number; tag: number; to: number }[],
): Uint8Array {
  const out = new Writer(little);
  out.bytes.push(...(little ? [0x49, 0x49] : [0x4d, 0x4d]));
  out.put(42, 2);
  out.put(8, 4);
  const starts: number[] = [];
  const pointers: { at: number; to: number }[] = [];
  for (const [index, entries] of directories.entries()) {
    const start = out.bytes.length;
    starts.push(start);
    const sorted = [...entries].sort((a, b) => a.tag - b.tag);
    out.put(sorted.length, 2);
    let spill = start + 2 + sorted.length * 12 + 4;
    const later: { at: number; value: Uint8Array }[] = [];
    for (const entry of sorted) {
      out.put(entry.tag, 2);
      out.put(entry.type, 2);
      out.put(entry.count, 4);
      const at = out.bytes.length;
      const link = links.find(
        (one) => one.from === index && one.tag === entry.tag,
      );
      if (link) {
        pointers.push({ at, to: link.to });
        out.put(0, 4);
      } else if (entry.value.length <= 4) {
        out.bytes.push(...entry.value);
        for (let i = entry.value.length; i < 4; i++) out.bytes.push(0);
      } else {
        out.put(spill, 4);
        later.push({ at: spill, value: entry.value });
        // Each value starts on an even byte, as TIFF asks.
        spill += entry.value.length + (entry.value.length % 2);
      }
    }
    out.put(0, 4); // No next directory: nor a thumbnail.
    for (const { value } of later) {
      out.bytes.push(...value);
      if (value.length % 2) out.bytes.push(0);
    }
  }
  for (const { at, to } of pointers) out.put(starts[to], 4, at);
  return Uint8Array.from(out.bytes);
}

/**
 * The details of the TIFF in `source` as an EXIF block (a TIFF structure
 * of its own, as a PNG's eXIf chunk holds it), with the orientation set to
 * upright; or null if the TIFF has none that can be read safely, or they
 * would be too long to keep.
 */
export async function exifFromTiff(
  source: ByteSource,
): Promise<Uint8Array | null> {
  try {
    const head = await source.read(0, 8);
    const order = String.fromCharCode(head[0] ?? 0, head[1] ?? 0);
    if (order !== 'II' && order !== 'MM') return null;
    const little = order === 'II';
    // Only a classic TIFF: macOS writes no BigTIFF for a photo.
    if (u16(head, 2, little) !== 42) return null;
    const reader = { little, size: source.size, read: source.read };
    const first = await entriesAt(reader, u32(head, 4, little) ?? 0);
    if (!first) return null;

    const exifAt = pointer(first, EXIF_POINTER, little);
    const gpsAt = pointer(first, GPS_POINTER, little);
    const exif = exifAt
      ? ((await entriesAt(reader, exifAt)) ?? []).filter(
          (entry) => !EXIF_LEFT_OUT.includes(entry.tag),
        )
      : [];
    const gps =
      gpsAt && gpsAt !== exifAt ? await entriesAt(reader, gpsAt) : null;

    const upright = new Uint8Array(4);
    upright[little ? 0 : 1] = 1;
    const ifd0: Entry[] = [
      ...first.filter((entry) => IFD0_TAGS.includes(entry.tag)),
      { tag: ORIENTATION, type: 3, count: 1, value: upright.subarray(0, 2) },
    ];
    const directories = [ifd0];
    const links: { from: number; tag: number; to: number }[] = [];
    const link = (tag: number, entries: Entry[]) => {
      ifd0.push({ tag, type: 4, count: 1, value: new Uint8Array(4) });
      links.push({ from: 0, tag, to: directories.length });
      directories.push(entries);
    };
    if (exif.length > 0) link(EXIF_POINTER, exif);
    if (gps && gps.length > 0) link(GPS_POINTER, gps);
    // Nothing but the orientation is nothing worth keeping.
    if (ifd0.length === 1) return null;
    const block = write(little, directories, links);
    return block.length <= MAX_EXIF ? block : null;
  } catch {
    return null;
  }
}
