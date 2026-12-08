// SPDX-License-Identifier: GPL-3.0-or-later
// How long an MPEG-4 file (M4A, MP4) says it is, read from the few bytes
// that say so, so a list of recordings shows each one's length without an
// engine being installed or a program started for every file. A file is a
// run of boxes, each starting with its size and a four-letter type; the
// `moov` box holds `mvhd`, which holds the length and the units it is in.
// Pure: whoever has the file reads the bytes asked for.

/** The most bytes a box's start takes: a size, a type and a long size. */
export const BOX_START_BYTES = 16;

/** The most of an `mvhd` box that is read: all of the longer kind. */
export const MVHD_BYTES = 32;

/** A box's type, how long it is from its start, and where what it holds
 *  begins. A size of 0 means "to the end of the file". */
export type BoxStart = { type: string; size: number; header: number };

/** A box's start from its first bytes; null if they aren't one. */
export function boxStart(bytes: Uint8Array): BoxStart | null {
  if (bytes.byteLength < 8) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const type = String.fromCharCode(...bytes.subarray(4, 8));
  const short = view.getUint32(0);
  // A size of 1 says the real size follows, in eight bytes.
  if (short === 1) {
    if (bytes.byteLength < BOX_START_BYTES) return null;
    const size = Number(view.getBigUint64(8));
    return Number.isSafeInteger(size) && size >= BOX_START_BYTES
      ? { type, size, header: BOX_START_BYTES }
      : null;
  }
  return short === 0 || short >= 8 ? { type, size: short, header: 8 } : null;
}

/**
 * The length in seconds an `mvhd` box gives, from what it holds (after its
 * start): a version, then two dates, the units in a second and the length
 * in those units, each date and the length four bytes long in version 0
 * and eight in version 1. Null for anything else, or a length of nothing.
 */
export function mvhdSeconds(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 20) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint8(0);
  let scale: number;
  let length: number;
  if (version === 0) {
    scale = view.getUint32(12);
    length = view.getUint32(16);
    // All ones means the length isn't known.
    if (length === 0xffff_ffff) return null;
  } else if (version === 1 && bytes.byteLength >= MVHD_BYTES) {
    scale = view.getUint32(20);
    length = Number(view.getBigUint64(24));
  } else {
    return null;
  }
  const seconds = length / scale;
  return scale > 0 && Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

/** Reads `length` bytes of a file from `at`; fewer at its end. */
export type ReadAt = (at: number, length: number) => Promise<Uint8Array>;

/** The most boxes looked at on each level: a file of ours has a handful. */
const MAX_BOXES = 64;

/**
 * Finds the box of `type` among those from `from` to `to`; where what it
 * holds begins and ends, or null.
 */
async function findBox(
  read: ReadAt,
  type: string,
  from: number,
  to: number,
): Promise<{ from: number; to: number } | null> {
  let at = from;
  for (let seen = 0; seen < MAX_BOXES && at + 8 <= to; seen++) {
    const box = boxStart(await read(at, BOX_START_BYTES));
    if (!box) return null;
    const end = box.size === 0 ? to : at + box.size;
    if (end > to) return null;
    if (box.type === type) return { from: at + box.header, to: end };
    at = end;
  }
  return null;
}

/** How long a file of `size` bytes says it is, in seconds; null if it is
 *  not an MPEG-4 file, or doesn't say. */
export async function mp4Seconds(
  read: ReadAt,
  size: number,
): Promise<number | null> {
  const moov = await findBox(read, 'moov', 0, size);
  if (!moov) return null;
  const mvhd = await findBox(read, 'mvhd', moov.from, moov.to);
  if (!mvhd) return null;
  return mvhdSeconds(
    await read(mvhd.from, Math.min(MVHD_BYTES, mvhd.to - mvhd.from)),
  );
}
