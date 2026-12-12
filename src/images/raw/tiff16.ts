// SPDX-License-Identifier: GPL-3.0-or-later
// The 16-bit TIFFs of a LibRaw render, read and written a band of rows at
// a time, so a picture of a hundred million pixels never has to be in
// memory whole.
//
// offlane-raw writes what it renders as a plain TIFF: red, green and blue
// at 16 bits each, uncompressed, in strips, with its colour profile. That
// is all that is read. The program works on a file a person was given, so
// its TIFF is read as hostile: every number in it is checked against the
// file's own size and the pixel limit before anything is read by it, and a
// TIFF of any other shape is refused, never half read.
//
// What is written is the same shape, upright, with the same colour profile.
//
// No Electron or sharp import.
import type { FileHandle } from 'node:fs/promises';

/** What reading needs of the render's TIFF, once checked. */
export type Tiff16 = {
  width: number;
  height: number;
  little: boolean;
  rowsPerStrip: number;
  /** Where each strip starts in the file. */
  strips: number[];
  /** Its colour profile, if it has one. */
  icc: Uint8Array | null;
};

/** The TIFF isn't the render it should be. */
export class TiffShapeError extends Error {
  constructor() {
    super('The render isn’t a TIFF Offlane can read.');
    this.name = 'TiffShapeError';
  }
}

/** More fields than any TIFF of a render has. */
const MAX_FIELDS = 64;
/** The largest colour profile kept: far more than a real one. */
const MAX_ICC = 4 * 1024 * 1024;
/** More strips than any TIFF of a render has. */
const MAX_STRIPS = 1_000_000;

const BYTES_OF_TYPE: Record<number, number> = {
  1: 1,
  2: 1,
  3: 2,
  4: 4,
  5: 8,
  7: 1,
  8: 2,
  9: 4,
  10: 8,
  11: 4,
  12: 8,
};

type Field = { type: number; count: number; data: Buffer };

/**
 * Reads and checks the TIFF open in `handle`, of `size` bytes, as the
 * render it should be: no more than `maxPixels`. Throws TiffShapeError for
 * anything else.
 */
export async function readTiff16(
  handle: FileHandle,
  size: number,
  maxPixels: number,
): Promise<Tiff16> {
  const read = async (at: number, length: number) => {
    if (at < 0 || length < 0 || at + length > size) throw new TiffShapeError();
    const out = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const { bytesRead } = await handle.read(
        out,
        done,
        length - done,
        at + done,
      );
      if (bytesRead === 0) throw new TiffShapeError();
      done += bytesRead;
    }
    return out;
  };
  if (size < 8) throw new TiffShapeError();
  const head = await read(0, 8);
  const order = head.toString('latin1', 0, 2);
  if (order !== 'II' && order !== 'MM') throw new TiffShapeError();
  const little = order === 'II';
  const u16 = (data: Buffer, at: number) =>
    little ? data.readUInt16LE(at) : data.readUInt16BE(at);
  const u32 = (data: Buffer, at: number) =>
    little ? data.readUInt32LE(at) : data.readUInt32BE(at);
  if (u16(head, 2) !== 42) throw new TiffShapeError();
  const first = u32(head, 4);
  const countBytes = await read(first, 2);
  const count = u16(countBytes, 0);
  if (count === 0 || count > MAX_FIELDS) throw new TiffShapeError();
  const entries = await read(first + 2, count * 12);
  const fields = new Map<number, Field>();
  for (let index = 0; index < count; index++) {
    const at = index * 12;
    const tag = u16(entries, at);
    const type = u16(entries, at + 2);
    const items = u32(entries, at + 4);
    const each = BYTES_OF_TYPE[type];
    if (!each || fields.has(tag)) throw new TiffShapeError();
    const length = each * items;
    // Anything longer than any field of a render has is refused before
    // it is read.
    if (length > Math.max(MAX_ICC, MAX_STRIPS * 4)) throw new TiffShapeError();
    const data =
      length <= 4
        ? entries.subarray(at + 8, at + 8 + length)
        : await read(u32(entries, at + 8), length);
    fields.set(tag, { type, count: items, data });
  }

  /** A field's whole numbers (SHORT or LONG), or null if it isn't there. */
  const numbers = (tag: number): number[] | null => {
    const field = fields.get(tag);
    if (!field) return null;
    if (field.type !== 3 && field.type !== 4) throw new TiffShapeError();
    const out: number[] = [];
    for (let index = 0; index < field.count; index++) {
      out.push(
        field.type === 3
          ? u16(field.data, index * 2)
          : u32(field.data, index * 4),
      );
    }
    return out;
  };
  const one = (tag: number, fallback?: number): number => {
    const values = numbers(tag);
    if (values === null) {
      if (fallback === undefined) throw new TiffShapeError();
      return fallback;
    }
    if (values.length !== 1) throw new TiffShapeError();
    return values[0];
  };

  const width = one(256);
  const height = one(257);
  if (width < 1 || height < 1 || width * height > maxPixels) {
    throw new TiffShapeError();
  }
  const bits = numbers(258);
  if (!bits || bits.length !== 3 || bits.some((value) => value !== 16)) {
    throw new TiffShapeError();
  }
  if (
    one(259, 1) !== 1 ||
    one(262) !== 2 ||
    one(277) !== 3 ||
    one(284, 1) !== 1 ||
    fields.has(338)
  ) {
    throw new TiffShapeError();
  }
  const format = numbers(339);
  if (format && format.some((value) => value !== 1)) throw new TiffShapeError();
  const rowsPerStrip = Math.min(height, one(278, height));
  if (rowsPerStrip < 1) throw new TiffShapeError();
  const stripCount = Math.ceil(height / rowsPerStrip);
  const strips = numbers(273);
  const counts = numbers(279);
  if (
    !strips ||
    !counts ||
    strips.length !== stripCount ||
    counts.length !== stripCount
  ) {
    throw new TiffShapeError();
  }
  const rowBytes = width * 6;
  for (let index = 0; index < stripCount; index++) {
    const rows = Math.min(rowsPerStrip, height - index * rowsPerStrip);
    if (counts[index] !== rows * rowBytes) throw new TiffShapeError();
    if (strips[index] + counts[index] > size) throw new TiffShapeError();
  }
  const profile = fields.get(34675);
  if (profile && profile.type !== 7 && profile.type !== 1) {
    throw new TiffShapeError();
  }
  return {
    width,
    height,
    little,
    rowsPerStrip,
    strips,
    icc: profile && profile.data.length <= MAX_ICC ? profile.data : null,
  };
}

const nativeLittle = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/**
 * Reads rows `from` to `from + count` of the checked TIFF in `handle` as
 * red, green and blue 16-bit values, in a new array of their own.
 */
export async function readRows(
  handle: FileHandle,
  tiff: Tiff16,
  from: number,
  count: number,
): Promise<Uint16Array> {
  const rowBytes = tiff.width * 6;
  const out = new Uint16Array(count * tiff.width * 3);
  const bytes = Buffer.from(out.buffer, out.byteOffset, out.byteLength);
  for (let row = 0; row < count; row++) {
    const y = from + row;
    const strip = Math.floor(y / tiff.rowsPerStrip);
    const at = tiff.strips[strip] + (y - strip * tiff.rowsPerStrip) * rowBytes;
    let done = 0;
    while (done < rowBytes) {
      const { bytesRead } = await handle.read(
        bytes,
        row * rowBytes + done,
        rowBytes - done,
        at + done,
      );
      if (bytesRead === 0) throw new TiffShapeError();
      done += bytesRead;
    }
  }
  if (tiff.little !== nativeLittle) bytes.swap16();
  return out;
}

/** How many rows go in each strip of a TIFF written here. */
export const ROWS_PER_STRIP = 64;

/** A 16-bit TIFF being written, a band of rows at a time, in order. */
export type Tiff16Writer = {
  /** Adds the next rows: red, green and blue, 16 bits each. */
  write: (rows: Uint16Array) => Promise<void>;
  /** Writes what comes after the picture; the file is whole once done. */
  finish: () => Promise<void>;
};

/**
 * Starts a 16-bit RGB TIFF of `width` × `height` in `handle`, a new empty
 * file, upright, with `icc` as its colour profile if given. Little-endian,
 * in strips of ROWS_PER_STRIP rows, laid out as: its header, the picture,
 * the colour profile, then its one directory.
 */
export function writeTiff16(
  handle: FileHandle,
  width: number,
  height: number,
  icc: Uint8Array | null,
): Tiff16Writer {
  const rowBytes = width * 6;
  const pictureBytes = rowBytes * height;
  const stripCount = Math.ceil(height / ROWS_PER_STRIP);
  const iccAt = 8 + pictureBytes;
  const iccLength = icc?.length ?? 0;
  // Each value too long for its field goes after the directory.
  const directoryAt = iccAt + iccLength + ((iccAt + iccLength) % 2);
  if (directoryAt + 4096 + stripCount * 8 > 0xffffffff) {
    throw new TiffShapeError();
  }

  let position = 0;
  let rowsDone = 0;
  const put = async (data: Uint8Array) => {
    let done = 0;
    while (done < data.length) {
      const { bytesWritten } = await handle.write(
        data,
        done,
        data.length - done,
        position + done,
      );
      done += bytesWritten;
    }
    position += data.length;
  };

  const header = Buffer.alloc(8);
  header.write('II', 0, 'latin1');
  header.writeUInt16LE(42, 2);
  header.writeUInt32LE(directoryAt, 4);
  let started = false;

  return {
    async write(rows) {
      if (!started) {
        await put(header);
        started = true;
      }
      const count = rows.length / (width * 3);
      if (!Number.isInteger(count) || rowsDone + count > height) {
        throw new TiffShapeError();
      }
      const bytes = Buffer.from(rows.buffer, rows.byteOffset, rows.byteLength);
      if (!nativeLittle) {
        const copy = Buffer.from(bytes);
        copy.swap16();
        await put(copy);
      } else {
        await put(bytes);
      }
      rowsDone += count;
    },
    async finish() {
      if (!started) {
        await put(header);
        started = true;
      }
      if (rowsDone !== height) throw new TiffShapeError();
      if (icc) await put(icc);
      if (position % 2) await put(new Uint8Array(1));

      type Entry = { tag: number; type: number; values: number[] };
      const offsets = Array.from(
        { length: stripCount },
        (_, index) => 8 + index * ROWS_PER_STRIP * rowBytes,
      );
      const counts = offsets.map(
        (_, index) =>
          Math.min(ROWS_PER_STRIP, height - index * ROWS_PER_STRIP) * rowBytes,
      );
      const entries: Entry[] = [
        { tag: 256, type: 4, values: [width] },
        { tag: 257, type: 4, values: [height] },
        { tag: 258, type: 3, values: [16, 16, 16] },
        { tag: 259, type: 3, values: [1] },
        { tag: 262, type: 3, values: [2] },
        { tag: 273, type: 4, values: offsets },
        { tag: 274, type: 3, values: [1] },
        { tag: 277, type: 3, values: [3] },
        { tag: 278, type: 4, values: [ROWS_PER_STRIP] },
        { tag: 279, type: 4, values: counts },
        { tag: 284, type: 3, values: [1] },
      ];
      const count = entries.length + (icc ? 1 : 0);
      const fixed = 2 + count * 12 + 4;
      const later: Buffer[] = [];
      let laterAt = directoryAt + fixed;
      const directory = Buffer.alloc(fixed);
      directory.writeUInt16LE(count, 0);
      let at = 2;
      const field = (
        tag: number,
        type: number,
        items: number,
        value: Buffer,
      ) => {
        directory.writeUInt16LE(tag, at);
        directory.writeUInt16LE(type, at + 2);
        directory.writeUInt32LE(items, at + 4);
        if (value.length <= 4) {
          value.copy(directory, at + 8);
        } else {
          directory.writeUInt32LE(laterAt, at + 8);
          later.push(value);
          laterAt += value.length;
        }
        at += 12;
      };
      for (const { tag, type, values } of entries) {
        const each = type === 3 ? 2 : 4;
        const value = Buffer.alloc(values.length * each);
        values.forEach((item, index) =>
          each === 2
            ? value.writeUInt16LE(item, index * 2)
            : value.writeUInt32LE(item, index * 4),
        );
        field(tag, type, values.length, value);
      }
      if (icc) {
        directory.writeUInt16LE(34675, at);
        directory.writeUInt16LE(7, at + 2);
        directory.writeUInt32LE(icc.length, at + 4);
        directory.writeUInt32LE(iccAt, at + 8);
        at += 12;
      }
      // No directory after this one.
      directory.writeUInt32LE(0, at);
      if (position !== directoryAt) throw new TiffShapeError();
      await put(directory);
      for (const value of later) await put(value);
    },
  };
}
