// SPDX-License-Identifier: GPL-3.0-or-later
// The camera's own JPEG, taken out of a RAW file, made into a photo that
// says what it is: the RAW file's details (camera, lens, exposure, date and
// place, as the camera RAW reader read them) and the orientation the
// picture needs, put in as an EXIF segment of their own. The picture's
// data is never decoded or changed: every segment of the JPEG is kept as
// it was, but any EXIF or XMP of its own, which could say another
// orientation, and everything from its picture data on is copied byte for
// byte.
//
// The JPEG comes from a file a person was given, so it is read as hostile:
// each segment's length is checked against what is left, and a JPEG whose
// frame doesn't say the size the reader gave is refused.
//
// No Electron, sharp or Node import.
import type { RawFacts } from './types';
import { type Entry, MAX_EXIF, write } from './details';

const ASCII = 2;
const SHORT = 3;
const LONG = 4;
const RATIONAL = 5;
const BYTE = 1;
const UNDEFINED = 7;

/** Bytes of `value` in big-endian order, `size` bytes each. */
function numbers(values: number[], size: 1 | 2 | 4): Uint8Array {
  const out = new Uint8Array(values.length * size);
  values.forEach((value, index) => {
    for (let i = 0; i < size; i++) {
      out[index * size + i] = (value >>> (8 * (size - 1 - i))) & 0xff;
    }
  });
  return out;
}

/** Text as EXIF holds it: printable ASCII only, ending in a zero. Text
 *  with anything else is left out rather than changed. */
function ascii(tag: number, text: string | null): Entry | null {
  if (!text || !/^[\x20-\x7e]{1,200}$/.test(text)) return null;
  const value = new Uint8Array(text.length + 1);
  for (let i = 0; i < text.length; i++) value[i] = text.charCodeAt(i);
  return { tag, type: ASCII, count: value.length, value };
}

/** A positive number as the nearest fraction EXIF can hold. */
function fraction(value: number): [number, number] {
  // A shutter speed of a fraction of a second is said as one over a whole
  // number, as the camera says it.
  const MAX = 0xffffffff;
  if (value < 1) {
    const over = Math.round(1 / value);
    if (over > 0 && over <= MAX && Math.abs(1 / over - value) / value < 0.01) {
      return [1, over];
    }
  }
  // As many decimals as the value has, while the numerator still fits.
  let denominator = 1;
  while (
    denominator < 1_000_000 &&
    !Number.isInteger(value * denominator) &&
    value * denominator * 10 <= MAX
  ) {
    denominator *= 10;
  }
  return [Math.min(MAX, Math.round(value * denominator)), denominator];
}

function rational(tag: number, values: number[]): Entry {
  return {
    tag,
    type: RATIONAL,
    count: values.length,
    value: numbers(values.flatMap(fraction), 4),
  };
}

/** The camera's "YYYY-MM-DDTHH:MM:SS" as EXIF writes it. */
const exifDate = (taken: string) =>
  `${taken.slice(0, 10).replaceAll('-', ':')} ${taken.slice(11)}`;

/** Degrees as EXIF's degrees, minutes and seconds. */
function dms(degrees: number): number[] {
  const whole = Math.floor(degrees);
  const minutes = Math.floor((degrees - whole) * 60);
  const seconds =
    Math.round(((degrees - whole) * 60 - minutes) * 60 * 1000) / 1000;
  return [whole, minutes, seconds];
}

/**
 * The details `facts` give, with `orientation`, as an EXIF block (a TIFF
 * structure, as a JPEG's EXIF segment holds after its "Exif" header).
 */
export function exifFromFacts(
  facts: RawFacts,
  orientation: number,
): Uint8Array {
  const present = (entry: Entry | null): entry is Entry => entry !== null;
  const ifd0 = [
    ascii(0x010f, facts.make),
    ascii(0x0110, facts.model),
    { tag: 0x0112, type: SHORT, count: 1, value: numbers([orientation], 2) },
    facts.takenAt ? ascii(0x0132, exifDate(facts.takenAt)) : null,
  ].filter(present);
  const exif = [
    facts.shutter ? rational(0x829a, [facts.shutter]) : null,
    facts.aperture ? rational(0x829d, [facts.aperture]) : null,
    facts.iso
      ? {
          tag: 0x8827,
          type: SHORT,
          count: 1,
          value: numbers([Math.min(65535, Math.round(facts.iso))], 2),
        }
      : null,
    {
      tag: 0x9000,
      type: UNDEFINED,
      count: 4,
      value: Uint8Array.from([0x30, 0x32, 0x33, 0x32]),
    },
    facts.takenAt ? ascii(0x9003, exifDate(facts.takenAt)) : null,
    facts.focalLength ? rational(0x920a, [facts.focalLength]) : null,
    ascii(0xa434, facts.lens),
  ].filter(present);
  const gps = facts.gps
    ? [
        {
          tag: 0x0000,
          type: BYTE,
          count: 4,
          value: Uint8Array.from([2, 3, 0, 0]),
        },
        ascii(0x0001, facts.gps.lat < 0 ? 'S' : 'N'),
        rational(0x0002, dms(Math.abs(facts.gps.lat))),
        ascii(0x0003, facts.gps.lon < 0 ? 'W' : 'E'),
        rational(0x0004, dms(Math.abs(facts.gps.lon))),
        ...(facts.gps.alt !== null
          ? [
              {
                tag: 0x0005,
                type: BYTE,
                count: 1,
                value: Uint8Array.from([facts.gps.alt < 0 ? 1 : 0]),
              },
              rational(0x0006, [Math.abs(facts.gps.alt)]),
            ]
          : []),
      ].filter(present)
    : [];
  const directories = [ifd0];
  const links: { from: number; tag: number; to: number }[] = [];
  const link = (tag: number, entries: Entry[]) => {
    ifd0.push({ tag, type: LONG, count: 1, value: new Uint8Array(4) });
    links.push({ from: 0, tag, to: directories.length });
    directories.push(entries);
  };
  link(0x8769, exif);
  if (gps.length > 0) link(0x8825, gps);
  return write(false, directories, links);
}

/** Markers whose segment is a frame's header, which gives its size. */
const isFrame = (marker: number) =>
  marker >= 0xc0 &&
  marker <= 0xcf &&
  marker !== 0xc4 &&
  marker !== 0xc8 &&
  marker !== 0xcc;

/** Whether an APP1 segment's data is EXIF or XMP, which could each say
 *  another orientation. */
function saysOrientation(data: Uint8Array): boolean {
  const start = String.fromCharCode(...data.subarray(0, 29));
  return (
    start.startsWith('Exif\0\0') ||
    start.startsWith('http://ns.adobe.com/xap/1.0/\0')
  );
}

/** More segments than any JPEG has before its picture data. */
const MAX_SEGMENTS = 4096;

/**
 * `jpeg` with `exif` as its EXIF, in place of any it had: put first, after
 * a JFIF header if it starts with one. Null if it isn't a JPEG, its
 * segments don't fit, or its frame isn't `width` × `height`.
 */
export function jpegWithExif(
  jpeg: Uint8Array,
  exif: Uint8Array,
  { width, height }: { width: number; height: number },
): Uint8Array | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null;
  if (exif.length > MAX_EXIF) return null;
  const kept: Uint8Array[] = [];
  let jfif: Uint8Array | null = null;
  let at = 2;
  let size: { width: number; height: number } | null = null;
  for (let count = 0; ; count++) {
    if (count > MAX_SEGMENTS || at + 4 > jpeg.length) return null;
    if (jpeg[at] !== 0xff) return null;
    const marker = jpeg[at + 1];
    // Padding before a marker.
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // The picture's data starts, or the file ends, with nothing to read.
    if (marker === 0xda || marker === 0xd9) break;
    // Markers with no length of their own.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(jpeg.subarray(at, at + 2));
      at += 2;
      continue;
    }
    const length = (jpeg[at + 2] << 8) | jpeg[at + 3];
    if (length < 2 || at + 2 + length > jpeg.length) return null;
    const segment = jpeg.subarray(at, at + 2 + length);
    const data = segment.subarray(4);
    if (isFrame(marker)) {
      if (length < 7) return null;
      size = {
        height: (data[1] << 8) | data[2],
        width: (data[3] << 8) | data[4],
      };
    }
    if (marker === 0xe1 && saysOrientation(data)) {
      // Left out: ours says it.
    } else if (marker === 0xe0 && count === 0) {
      jfif = segment;
    } else {
      kept.push(segment);
    }
    at += 2 + length;
  }
  if (!size || size.width !== width || size.height !== height) return null;
  const header = new Uint8Array(10);
  const length = 2 + 6 + exif.length;
  header.set([0xff, 0xe1, length >> 8, length & 0xff]);
  header.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4);
  const parts = [
    jpeg.subarray(0, 2),
    ...(jfif ? [jfif] : []),
    header,
    exif,
    ...kept,
    jpeg.subarray(at),
  ];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** Where a JPEG's picture data starts: what jpegWithExif keeps byte for
 *  byte. -1 if it can't be found within its segments. */
export function pictureDataStart(jpeg: Uint8Array): number {
  let at = 2;
  for (let count = 0; count <= MAX_SEGMENTS && at + 4 <= jpeg.length; count++) {
    if (jpeg[at] !== 0xff) return -1;
    const marker = jpeg[at + 1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    if (marker === 0xda) return at;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at += 2;
      continue;
    }
    at += 2 + ((jpeg[at + 2] << 8) | jpeg[at + 3]);
  }
  return -1;
}
