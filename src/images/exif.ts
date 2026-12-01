// Reading and taking out parts of an image's EXIF: the camera details,
// dates and location a photo carries. Remove Metadata uses this when only
// some of them are to go, since sharp can keep all of a file's EXIF or none
// of it.
//
// EXIF is a small TIFF structure: directories (IFDs) of 12-byte entries,
// each a tag, a type, a count and either the value itself (4 bytes or less)
// or where it is. An entry taken out has its value's bytes zeroed too, so
// nothing of it is left behind, and every offset is checked against the
// buffer: a crafted file gets null, never a read or write outside it.
//
// No Electron, sharp or Node import: tests and both processes load it.

/** What to take out. */
export type ExifDrop = {
  location: boolean;
  camera: boolean;
  dateTime: boolean;
};

/** Tags that point to another directory. */
const exifPointer = 0x8769;
const gpsPointer = 0x8825;

/** The dates and times, wherever they are. */
const dateTags = {
  ifd0: [0x0132],
  exif: [0x9003, 0x9004, 0x9010, 0x9011, 0x9012, 0x9290, 0x9291, 0x9292],
  gps: [0x0007, 0x001d],
};

/** What says which camera or lens took it, and how. */
const cameraTags = {
  ifd0: [0x010f, 0x0110, 0x0131, 0x013c, 0xc4a5],
  exif: [
    0x829a, 0x829d, 0x8822, 0x8827, 0x8830, 0x8832, 0x9201, 0x9202, 0x9203,
    0x9204, 0x9205, 0x9206, 0x9207, 0x9208, 0x9209, 0x920a, 0x9214, 0x927c,
    0xa20e, 0xa20f, 0xa210, 0xa217, 0xa300, 0xa301, 0xa401, 0xa402, 0xa403,
    0xa404, 0xa405, 0xa406, 0xa407, 0xa408, 0xa409, 0xa40a, 0xa40c, 0xa420,
    0xa430, 0xa431, 0xa432, 0xa433, 0xa434, 0xa435,
  ],
};

/** Bytes a value of each type takes, by the type's number. */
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
  13: 4,
};

/** More entries than any real directory has. */
const maxEntries = 1000;

type Entry = {
  tag: number;
  /** Where the entry itself is. */
  at: number;
  /** Where its value is, and how many bytes. */
  valueAt: number;
  valueSize: number;
};

type Directory = { at: number; entries: Entry[]; next: number };

/** A reader and writer over the TIFF part, checked at every step. */
class Tiff {
  readonly view: DataView;
  readonly little: boolean;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const order = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0);
    if (order !== 'II' && order !== 'MM') throw new Error('Not EXIF');
    this.little = order === 'II';
    if (this.u16(2) !== 42) throw new Error('Not EXIF');
  }

  private inside(at: number, size: number) {
    if (!Number.isInteger(at) || at < 0 || at + size > this.bytes.length) {
      throw new Error('Outside the EXIF');
    }
  }

  u16(at: number) {
    this.inside(at, 2);
    return this.view.getUint16(at, this.little);
  }

  u32(at: number) {
    this.inside(at, 4);
    return this.view.getUint32(at, this.little);
  }

  setU16(at: number, value: number) {
    this.inside(at, 2);
    this.view.setUint16(at, value, this.little);
  }

  setU32(at: number, value: number) {
    this.inside(at, 4);
    this.view.setUint32(at, value, this.little);
  }

  zero(at: number, size: number) {
    if (size <= 0) return;
    this.inside(at, size);
    this.bytes.fill(0, at, at + size);
  }

  directory(at: number): Directory {
    const count = this.u16(at);
    if (count > maxEntries) throw new Error('Too many entries');
    const entries: Entry[] = [];
    for (let i = 0; i < count; i++) {
      const entryAt = at + 2 + i * 12;
      const tag = this.u16(entryAt);
      const type = this.u16(entryAt + 2);
      const items = this.u32(entryAt + 4);
      // An unknown type's size is unknown: its value is left where it is.
      const valueSize = (typeSizes[type] ?? 0) * items;
      const valueAt = valueSize > 4 ? this.u32(entryAt + 8) : entryAt + 8;
      if (valueSize > 4) this.inside(valueAt, valueSize);
      entries.push({ tag, at: entryAt, valueAt, valueSize });
    }
    const next = this.u32(at + 2 + count * 12);
    return { at, entries, next };
  }

  /** Takes the entries `drop` picks out of a directory: their values are
   *  zeroed, the rest move up, and the slots left over are zeroed. */
  remove(directory: Directory, drop: (entry: Entry) => boolean) {
    const kept = directory.entries.filter((entry) => !drop(entry));
    if (kept.length === directory.entries.length) return;
    for (const entry of directory.entries) {
      if (drop(entry) && entry.valueSize > 4) {
        this.zero(entry.valueAt, entry.valueSize);
      }
    }
    const slots = directory.entries.map((entry) =>
      this.bytes.slice(entry.at, entry.at + 12),
    );
    const keptSlots = directory.entries.flatMap((entry, i) =>
      drop(entry) ? [] : [slots[i]],
    );
    const start = directory.at + 2;
    this.zero(start, directory.entries.length * 12 + 4);
    this.setU16(directory.at, keptSlots.length);
    keptSlots.forEach((slot, i) => this.bytes.set(slot, start + i * 12));
    this.setU32(start + keptSlots.length * 12, directory.next);
  }

  /** Zeroes a whole directory: its entries' values, then itself. */
  wipe(directory: Directory) {
    for (const entry of directory.entries) {
      if (entry.valueSize > 4) this.zero(entry.valueAt, entry.valueSize);
    }
    this.zero(directory.at, 2 + directory.entries.length * 12 + 4);
  }
}

/** The TIFF part of EXIF as sharp gives it ("Exif\0\0" first, or not). */
const tiffPart = (exif: Uint8Array) =>
  exif.length >= 6 && String.fromCharCode(...exif.subarray(0, 6)) === 'Exif\0\0'
    ? exif.subarray(6)
    : exif;

/** The directory an entry points to, if it is one and hasn't been seen. */
function pointed(
  tiff: Tiff,
  from: Directory,
  tag: number,
  seen: Set<number>,
): Directory | null {
  const entry = from.entries.find((one) => one.tag === tag);
  if (!entry) return null;
  const at = tiff.u32(entry.at + 8);
  if (at === 0 || seen.has(at)) return null;
  seen.add(at);
  return tiff.directory(at);
}

/** What an EXIF holds, by directory, for checking a result: the tags in
 *  each, and whether there is a thumbnail. Null if it can't be read. */
export function listExif(exif: Uint8Array): {
  ifd0: number[];
  exif: number[];
  gps: number[];
  thumbnail: boolean;
} | null {
  try {
    const tiff = new Tiff(new Uint8Array(tiffPart(exif)));
    const seen = new Set<number>();
    const ifd0 = tiff.directory(tiff.u32(4));
    seen.add(ifd0.at);
    const sub = pointed(tiff, ifd0, exifPointer, seen);
    const gps = pointed(tiff, ifd0, gpsPointer, seen);
    return {
      ifd0: ifd0.entries.map((entry) => entry.tag),
      exif: sub?.entries.map((entry) => entry.tag) ?? [],
      gps: gps?.entries.map((entry) => entry.tag) ?? [],
      thumbnail: ifd0.next !== 0,
    };
  } catch {
    return null;
  }
}

/**
 * A copy of `exif` (as sharp gives it) without what `drop` asks for, and
 * always without its thumbnail, which is a second, smaller copy of the
 * picture. Null if it can't be read safely, in which case the caller should
 * keep none of it.
 */
export function redactExif(
  exif: Uint8Array,
  drop: ExifDrop,
): Uint8Array | null {
  const copy = new Uint8Array(exif);
  try {
    const tiff = new Tiff(tiffPart(copy));
    const seen = new Set<number>();
    const ifd0 = tiff.directory(tiff.u32(4));
    seen.add(ifd0.at);
    const sub = pointed(tiff, ifd0, exifPointer, seen);
    const gps = pointed(tiff, ifd0, gpsPointer, seen);
    // Read before anything changes, so its offsets still hold.
    const thumbnail =
      ifd0.next !== 0 && !seen.has(ifd0.next)
        ? tiff.directory(ifd0.next)
        : null;

    if (thumbnail) {
      const offset = thumbnail.entries.find((one) => one.tag === 0x0201);
      const length = thumbnail.entries.find((one) => one.tag === 0x0202);
      if (offset && length) {
        const at = tiff.u32(offset.at + 8);
        const size =
          length.valueSize === 2
            ? tiff.u16(length.at + 8)
            : tiff.u32(length.at + 8);
        tiff.zero(at, size);
      }
      tiff.wipe(thumbnail);
      ifd0.next = 0;
    }

    const has = (list: number[]) => (entry: Entry) => list.includes(entry.tag);
    const ifd0Drop = [
      ...(drop.camera ? cameraTags.ifd0 : []),
      ...(drop.dateTime ? dateTags.ifd0 : []),
      ...(drop.location ? [gpsPointer] : []),
    ];
    if (sub) {
      tiff.remove(
        sub,
        has([
          ...(drop.camera ? cameraTags.exif : []),
          ...(drop.dateTime ? dateTags.exif : []),
        ]),
      );
    }
    if (gps) {
      if (drop.location) tiff.wipe(gps);
      else if (drop.dateTime) tiff.remove(gps, has(dateTags.gps));
    }
    tiff.remove(ifd0, has(ifd0Drop));
    // The thumbnail's link goes even if no entry of IFD0's did.
    tiff.setU32(ifd0.at + 2 + tiff.u16(ifd0.at) * 12, 0);
    return copy;
  } catch {
    return null;
  }
}
