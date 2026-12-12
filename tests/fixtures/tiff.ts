// SPDX-License-Identifier: GPL-3.0-or-later
// Small TIFF files built byte by byte, for the tests that tell a camera RAW
// file from a plain TIFF: a DNG is a TIFF whose first picture is a tiny
// preview, with the full picture in a sub-picture and a DNGVersion tag to
// say what it is. Nothing binary is kept in the repository, and every field
// can be bent to make a damaged or crafted file.

/** A field's type, as TIFF numbers them. */
export const BYTE = 1;
export const ASCII = 2;
export const SHORT = 3;
export const LONG = 4;
/** Two LONGs, a numerator and a denominator: give both as values. */
export const RATIONAL = 5;
export const UNDEFINED = 7;
export const LONG8 = 16;

/** A field: its tag, its type and its values. Offsets to other parts of
 *  the file are filled in by `tiff`, by giving a function of them. */
export interface Field {
  tag: number;
  type: number;
  values: number[] | ((at: Layout) => number[]);
}

/** One directory of fields, with the pictures and directories it points
 *  to. */
export interface Directory {
  fields: Field[];
  /** An uncompressed RGB picture of one colour, as its one strip, at 8
   *  bits a channel or 16. */
  picture?: {
    width: number;
    height: number;
    colour?: [number, number, number];
    depth?: 8 | 16;
  };
  /** Directories pointed to by SubIFDs (330). */
  subs?: Directory[];
  /** The EXIF directory, pointed to by 34665. */
  exif?: Directory;
  /** The GPS directory, pointed to by 34853. */
  gps?: Directory;
}

/** Where each part was put, for fields that point at them. */
export interface Layout {
  /** The offset of each sub-directory of the directory being written. */
  subs: number[];
  exif: number;
  strip: number;
}

export interface TiffOptions {
  /** Intel (II) byte order, as most cameras write; else Motorola (MM). */
  little?: boolean;
  /** BigTIFF: 64-bit offsets. */
  big?: boolean;
  /** Bytes put between the header and the first part, so that the first
   *  directory starts well past the start of the file. */
  gap?: number;
  /** Puts this offset in the header instead of the first directory's. */
  firstAt?: number;
}

const sizeOf: Record<number, number> = {
  [BYTE]: 1,
  [ASCII]: 1,
  [SHORT]: 2,
  [LONG]: 4,
  [RATIONAL]: 4,
  [UNDEFINED]: 1,
  [LONG8]: 8,
};

class Writer {
  bytes: number[] = [];
  constructor(
    readonly little: boolean,
    readonly big: boolean,
  ) {}

  get at() {
    return this.bytes.length;
  }

  put(value: number, size: number, where = this.at) {
    for (let i = 0; i < size; i++) {
      const shift = this.little ? i : size - 1 - i;
      // Above 32 bits, shifting wraps: divide instead.
      this.bytes[where + i] = Math.floor(value / 2 ** (8 * shift)) & 0xff;
    }
  }

  /** An offset, as wide as this kind of TIFF writes them. */
  offset(value: number, where = this.at) {
    this.put(value, this.big ? 8 : 4, where);
  }
}

/** The fields that make `picture` the directory's own picture. */
function pictureFields(picture: NonNullable<Directory['picture']>): Field[] {
  const { width, height, depth = 8 } = picture;
  return [
    { tag: 254, type: LONG, values: [0] },
    { tag: 256, type: LONG, values: [width] },
    { tag: 257, type: LONG, values: [height] },
    { tag: 258, type: SHORT, values: [depth, depth, depth] },
    { tag: 259, type: SHORT, values: [1] },
    { tag: 262, type: SHORT, values: [2] },
    { tag: 273, type: LONG, values: (at) => [at.strip] },
    { tag: 277, type: SHORT, values: [3] },
    { tag: 278, type: LONG, values: [height] },
    { tag: 279, type: LONG, values: [width * height * 3 * (depth / 8)] },
    { tag: 284, type: SHORT, values: [1] },
  ];
}

function writeDirectory(out: Writer, directory: Directory): number {
  // What it points to is written first, so every offset is known.
  const subs = (directory.subs ?? []).map((sub) => writeDirectory(out, sub));
  const exif = directory.exif ? writeDirectory(out, directory.exif) : 0;
  const gps = directory.gps ? writeDirectory(out, directory.gps) : 0;
  let strip = 0;
  if (directory.picture) {
    const {
      width,
      height,
      colour = [200, 40, 40],
      depth = 8,
    } = directory.picture;
    strip = out.at;
    for (let i = 0; i < width * height; i++) {
      for (const channel of colour) {
        // At 16 bits, the same colour: 0x80 becomes 0x8080.
        if (depth === 16) out.put(channel * 257, 2);
        else out.bytes.push(channel);
      }
    }
  }
  const layout: Layout = { subs, exif, strip };
  const fields = [
    ...(directory.picture ? pictureFields(directory.picture) : []),
    ...directory.fields,
    ...(subs.length
      ? [
          {
            tag: 330,
            type: out.big ? LONG8 : LONG,
            values: () => subs,
          },
        ]
      : []),
    ...(directory.gps
      ? [{ tag: 34853, type: out.big ? LONG8 : LONG, values: () => [gps] }]
      : []),
    ...(directory.exif
      ? [{ tag: 34665, type: out.big ? LONG8 : LONG, values: () => [exif] }]
      : []),
  ].sort((a, b) => a.tag - b.tag);
  if (out.at % 2) out.bytes.push(0);

  const inline = out.big ? 8 : 4;
  const entry = out.big ? 20 : 12;
  const start = out.at;
  const count = fields.length;
  const head = out.big ? 8 : 2;
  const end = start + head + count * entry + inline;
  out.put(count, head);
  // Values too long to sit in their entry go after the directory.
  let spill = end;
  const spilled: { at: number; field: Field; values: number[] }[] = [];
  for (const field of fields) {
    const values =
      typeof field.values === 'function' ? field.values(layout) : field.values;
    const length = values.length * sizeOf[field.type];
    out.put(field.tag, 2);
    out.put(field.type, 2);
    // A rational's two numbers are one value.
    const count = field.type === RATIONAL ? values.length / 2 : values.length;
    out.put(count, out.big ? 8 : 4);
    const valueAt = out.at;
    if (length <= inline) {
      values.forEach((value, i) =>
        out.put(value, sizeOf[field.type], valueAt + i * sizeOf[field.type]),
      );
      for (let i = length; i < inline; i++) out.bytes[valueAt + i] = 0;
    } else {
      out.offset(spill, valueAt);
      spilled.push({ at: spill, field, values });
      spill += length + (length % 2);
    }
  }
  out.offset(0); // No next directory.
  for (const { at, field, values } of spilled) {
    values.forEach((value, i) =>
      out.put(value, sizeOf[field.type], at + i * sizeOf[field.type]),
    );
  }
  for (let i = 0; i < spill; i++) out.bytes[i] ??= 0;
  return start;
}

/** A whole TIFF file whose first directory is `first`. */
export function tiff(first: Directory, options: TiffOptions = {}): Buffer {
  const { little = true, big = false, gap = 0, firstAt } = options;
  const out = new Writer(little, big);
  out.bytes.push(...(little ? [0x49, 0x49] : [0x4d, 0x4d]));
  out.put(big ? 43 : 42, 2);
  if (big) {
    out.put(8, 2);
    out.put(0, 2);
  }
  const headerAt = out.at;
  out.offset(0);
  for (let i = 0; i < gap; i++) out.bytes.push(0);
  const at = writeDirectory(out, first);
  out.offset(firstAt ?? at, headerAt);
  return Buffer.from(out.bytes);
}

/** Text as an ASCII field's values, ended by a zero. */
export const text = (value: string) => [...Buffer.from(value, 'latin1'), 0];

/** The DNGVersion tag of a DNG 1.4 file. */
export const dngVersion: Field = {
  tag: 0xc612,
  type: BYTE,
  values: [1, 4, 0, 0],
};

/**
 * A DNG as a camera writes one: a tiny preview first, then the picture
 * itself, larger, in a sub-directory. The full picture is a plain RGB one
 * here, which no RAW reader would take, but only how the file is laid out
 * matters to the tests.
 */
export function dngLike(
  options: TiffOptions & {
    preview?: { width: number; height: number };
    full?: { width: number; height: number };
    fields?: Field[];
    withVersion?: boolean;
  } = {},
): Buffer {
  const {
    preview = { width: 8, height: 6 },
    full = { width: 64, height: 48 },
    fields = [],
    withVersion = true,
    ...rest
  } = options;
  return tiff(
    {
      picture: preview,
      fields: [
        { tag: 271, type: ASCII, values: text('Camera Maker') },
        { tag: 272, type: ASCII, values: text('Model One') },
        ...(withVersion ? [dngVersion] : []),
        ...fields,
      ],
      subs: [{ picture: { ...full, colour: [30, 90, 200] }, fields: [] }],
    },
    rest,
  );
}
