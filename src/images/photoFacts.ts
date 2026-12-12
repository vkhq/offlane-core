// SPDX-License-Identifier: GPL-3.0-or-later
// When a photo was taken and which camera took it, read from the EXIF the
// camera wrote, without decoding anything: for Batch Rename's Date Taken
// and Camera, and the launcher's facts. It reads JPEG, TIFF, PNG, WebP and
// HEIC photos, and the RAW files whose details are a TIFF's (DNG, CR2,
// NEF, ARW, PEF, ORF, RW2 and others), a CR3's own blocks, and the JPEG a
// RAF carries. A RAW file it reads nothing from can still be asked of the
// camera RAW reader, where that is installed.
//
// Every file is a person's, so read as hostile: only a few small reads,
// each bounded, with every offset and size checked against the file and a
// cap on how many boxes, segments and chunks are looked at.
//
// No Electron or sharp import: tests give bytes.
import type { ByteSource } from './raw/detect';
import { entriesAt, pointer, type Entry } from './raw/details';

export type PhotoFacts = {
  /** "YYYY-MM-DDTHH:MM:SS" by the camera's own clock, or null. */
  taken: string | null;
  make: string | null;
  model: string | null;
  lens: string | null;
};

const MAKE = 0x010f;
const MODEL = 0x0110;
const EXIF_POINTER = 0x8769;
const TAKEN = 0x9003;
const DIGITISED = 0x9004;
const LENS = 0xa434;

/** How far into a file a JPEG's EXIF, a PNG's or a WebP's is looked for. */
const LOOK_WITHIN = 1024 * 1024;
/** More boxes, segments or chunks than any photo has before its EXIF. */
const MAX_PARTS = 256;

/** `source`, from `at` for `size` bytes, as a source of its own. */
const within = (source: ByteSource, at: number, size: number): ByteSource => ({
  size: Math.max(0, Math.min(size, source.size - at)),
  read: (from, length) =>
    from < 0 || from >= size
      ? Promise.resolve(new Uint8Array())
      : source.read(at + from, Math.min(length, size - from)),
});

const be16 = (b: Uint8Array, at: number) => (b[at] << 8) | b[at + 1];
const be32 = (b: Uint8Array, at: number) =>
  ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
const text4 = (b: Uint8Array, at: number) =>
  String.fromCharCode(b[at], b[at + 1], b[at + 2], b[at + 3]);

/** An ASCII entry's text, up to its first zero; null if empty. */
function ascii(entry: Entry | undefined): string | null {
  if (!entry || entry.type !== 2) return null;
  let text = '';
  for (const byte of entry.value) {
    if (byte === 0) break;
    text += String.fromCharCode(byte);
  }
  const trimmed = text.trim();
  return trimmed === '' ? null : trimmed.slice(0, 200);
}

/** EXIF's "YYYY:MM:DD HH:MM:SS" as "YYYY-MM-DDTHH:MM:SS", if it is a real
 *  date and time; a camera with no clock set writes zeros. */
export function takenOf(text: string | null): string | null {
  const match = /^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(
    text ?? '',
  );
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  if (year < 1900 || year > 2200) return null;
  const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  if (
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return null;
  }
  return `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}`;
}

/** A TIFF's header: its byte order and where its first directory is. The
 *  marks Olympus and Panasonic use in place of 42 are taken too. */
async function tiffStart(source: ByteSource) {
  const head = await source.read(0, 8);
  if (head.length < 8) return null;
  const order = String.fromCharCode(head[0], head[1]);
  if (order !== 'II' && order !== 'MM') return null;
  const little = order === 'II';
  const mark = little ? head[2] | (head[3] << 8) : be16(head, 2);
  if (![42, 0x4f52, 0x5352, 0x55].includes(mark)) return null;
  const first = little
    ? (head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24)) >>> 0
    : be32(head, 4);
  return { little, first };
}

/** The facts in a TIFF structure: IFD0's camera, and its EXIF directory's
 *  date. `exifOnly` reads its first directory as the EXIF one, as a CR3's
 *  second block is. */
async function fromTiff(
  source: ByteSource,
  exifOnly = false,
): Promise<PhotoFacts | null> {
  const start = await tiffStart(source);
  if (!start) return null;
  const reader = { little: start.little, size: source.size, read: source.read };
  const first = await entriesAt(reader, start.first);
  if (!first) return null;
  const tag = (list: Entry[], wanted: number) =>
    list.find((entry) => entry.tag === wanted);
  let exif: Entry[] | null = exifOnly ? first : null;
  if (!exifOnly) {
    const at = pointer(first, EXIF_POINTER, start.little);
    if (at) exif = await entriesAt(reader, at);
  }
  return {
    taken: exif
      ? (takenOf(ascii(tag(exif, TAKEN))) ??
        takenOf(ascii(tag(exif, DIGITISED))))
      : null,
    make: exifOnly ? null : ascii(tag(first, MAKE)),
    model: exifOnly ? null : ascii(tag(first, MODEL)),
    lens: exif ? ascii(tag(exif, LENS)) : null,
  };
}

const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0, 0];
const startsExif = (b: Uint8Array) =>
  EXIF_HEADER.every((byte, at) => b[at] === byte);

/** A JPEG's EXIF segment, read as a TIFF. */
async function fromJpeg(source: ByteSource): Promise<PhotoFacts | null> {
  let at = 2;
  for (let parts = 0; parts < MAX_PARTS && at < LOOK_WITHIN; parts++) {
    const head = await source.read(at, 10);
    if (head.length < 4 || head[0] !== 0xff) return null;
    const marker = head[1];
    if (marker === 0xff) {
      at += 1;
      continue;
    }
    // The picture data starts: there is no EXIF after it worth looking for.
    if (marker === 0xda || marker === 0xd9) return null;
    const length = be16(head, 2);
    if (length < 2 || at + 2 + length > source.size) return null;
    if (marker === 0xe1 && length > 8 && startsExif(head.subarray(4))) {
      return fromTiff(within(source, at + 10, length - 8));
    }
    at += 2 + length;
  }
  return null;
}

/** A PNG's eXIf chunk, which comes before its picture data. */
async function fromPng(source: ByteSource): Promise<PhotoFacts | null> {
  let at = 8;
  for (let parts = 0; parts < MAX_PARTS && at < LOOK_WITHIN; parts++) {
    const head = await source.read(at, 8);
    if (head.length < 8) return null;
    const length = be32(head, 0);
    const type = text4(head, 4);
    if (type === 'eXIf') return fromTiff(within(source, at + 8, length));
    if (type === 'IDAT' || type === 'IEND') return null;
    at += 12 + length;
  }
  return null;
}

/** A WebP's EXIF chunk. */
async function fromWebp(source: ByteSource): Promise<PhotoFacts | null> {
  let at = 12;
  for (let parts = 0; parts < MAX_PARTS && at < source.size; parts++) {
    const head = await source.read(at, 14);
    if (head.length < 8) return null;
    const type = text4(head, 0);
    const length =
      (head[4] | (head[5] << 8) | (head[6] << 16) | (head[7] << 24)) >>> 0;
    if (type === 'EXIF') {
      // Some writers put JPEG's "Exif" header before the TIFF.
      const skip = startsExif(head.subarray(8)) ? 6 : 0;
      return fromTiff(within(source, at + 8 + skip, length - skip));
    }
    at += 8 + length + (length % 2);
  }
  return null;
}

type Box = { type: string; at: number; size: number; body: number };

/** The boxes in `source` from `from` to `to`, as an ISO media file has
 *  them: each a size and a type, then its contents. */
async function boxes(
  source: ByteSource,
  from: number,
  to: number,
): Promise<Box[]> {
  const found: Box[] = [];
  let at = from;
  while (at + 8 <= to && found.length < MAX_PARTS) {
    const head = await source.read(at, 16);
    if (head.length < 8) break;
    let size = be32(head, 0);
    let body = 8;
    if (size === 1) {
      if (head.length < 16 || be32(head, 8) !== 0) break;
      size = be32(head, 12);
      body = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < body || at + size > to) break;
    found.push({ type: text4(head, 4), at, size, body: at + body });
    at += size;
  }
  return found;
}

/** The UUID of the box in a CR3 that holds its details. */
const CANON_UUID = '85c0b687820f11e08111f4ce462b6a48';

const hex = (b: Uint8Array) =>
  [...b].map((byte) => byte.toString(16).padStart(2, '0')).join('');

/** A CR3's details: its first block a TIFF with the camera, its second
 *  the EXIF directory with the date. */
async function fromCr3(source: ByteSource): Promise<PhotoFacts | null> {
  const top = await boxes(source, 0, source.size);
  const moov = top.find((box) => box.type === 'moov');
  if (!moov) return null;
  for (const box of await boxes(source, moov.body, moov.at + moov.size)) {
    if (box.type !== 'uuid') continue;
    const id = await source.read(box.body, 16);
    if (hex(id) !== CANON_UUID) continue;
    const inner = await boxes(source, box.body + 16, box.at + box.size);
    const block = (type: string) => {
      const found = inner.find((one) => one.type === type);
      return found
        ? within(source, found.body, found.at + found.size - found.body)
        : null;
    };
    const cmt1 = block('CMT1');
    const cmt2 = block('CMT2');
    const camera = cmt1 ? await fromTiff(cmt1) : null;
    const dated = cmt2 ? await fromTiff(cmt2, true) : null;
    if (!camera && !dated) return null;
    return {
      taken: dated?.taken ?? camera?.taken ?? null,
      make: camera?.make ?? null,
      model: camera?.model ?? null,
      lens: dated?.lens ?? null,
    };
  }
  return null;
}

/** A number of `size` bytes (0, 4 or 8) at `at`, big-endian; null where it
 *  wouldn't fit in a safe integer. */
function sized(b: Uint8Array, at: number, size: number): number | null {
  if (size === 0) return 0;
  if (size === 4) return be32(b, at);
  if (size === 8) return be32(b, at) === 0 ? be32(b, at + 4) : null;
  return null;
}

/** A HEIC's EXIF item: found by its type in the item list, and where it is
 *  in the item locations. */
async function fromHeif(source: ByteSource): Promise<PhotoFacts | null> {
  const top = await boxes(source, 0, Math.min(source.size, LOOK_WITHIN * 4));
  const meta = top.find((box) => box.type === 'meta');
  if (!meta || meta.size > LOOK_WITHIN) return null;
  // The meta box is a full box: four bytes of version and flags first.
  const inner = await boxes(source, meta.body + 4, meta.at + meta.size);
  const iinf = inner.find((box) => box.type === 'iinf');
  const iloc = inner.find((box) => box.type === 'iloc');
  if (!iinf || !iloc) return null;

  const info = await source.read(iinf.body, iinf.at + iinf.size - iinf.body);
  const countSize = info[0] === 0 ? 2 : 4;
  let item: number | null = null;
  for (const entry of await boxes(
    within(source, iinf.body, info.length),
    4 + countSize,
    info.length,
  )) {
    if (entry.type !== 'infe') continue;
    // Boxes of the copy read into `info`, so where they are is in it.
    const at = entry.body;
    const version = info[at];
    if (version < 2) continue;
    const idSize = version === 2 ? 2 : 4;
    const id = idSize === 2 ? be16(info, at + 4) : be32(info, at + 4);
    if (text4(info, at + 4 + idSize + 2) === 'Exif') {
      item = id;
      break;
    }
  }
  if (item === null) return null;

  const loc = await source.read(iloc.body, iloc.at + iloc.size - iloc.body);
  const version = loc[0];
  if (version > 2 || loc.length < 8) return null;
  const offsetSize = loc[4] >> 4;
  const lengthSize = loc[4] & 15;
  const baseSize = loc[5] >> 4;
  const indexSize = version === 0 ? 0 : loc[5] & 15;
  let at = 6;
  const count = version < 2 ? be16(loc, at) : be32(loc, at);
  at += version < 2 ? 2 : 4;
  for (let n = 0; n < Math.min(count, MAX_PARTS) && at < loc.length; n++) {
    const id = version < 2 ? be16(loc, at) : be32(loc, at);
    at += version < 2 ? 2 : 4;
    // Where the data is: only in the file itself is read.
    const method = version === 0 ? 0 : be16(loc, at) & 15;
    if (version > 0) at += 2;
    at += 2; // The data reference.
    const base = sized(loc, at, baseSize);
    at += baseSize;
    const extents = be16(loc, at);
    at += 2;
    const first = { offset: 0 as number | null, length: 0 as number | null };
    for (let e = 0; e < extents; e++) {
      at += indexSize;
      const offset = sized(loc, at, offsetSize);
      at += offsetSize;
      const length = sized(loc, at, lengthSize);
      at += lengthSize;
      if (e === 0) Object.assign(first, { offset, length });
    }
    if (at > loc.length) return null;
    if (id !== item) continue;
    if (method !== 0 || base === null || first.offset === null) return null;
    if (first.length === null) return null;
    const start = base + first.offset;
    const size = first.length || source.size - start;
    if (start + size > source.size || size < 4) return null;
    // The item starts with how far into it the TIFF is.
    const skip = be32(await source.read(start, 4), 0);
    if (4 + skip >= size) return null;
    return fromTiff(within(source, start + 4 + skip, size - 4 - skip));
  }
  return null;
}

/** A RAF's details are in the JPEG it carries, which its header points to. */
async function fromRaf(source: ByteSource): Promise<PhotoFacts | null> {
  const head = await source.read(84, 8);
  if (head.length < 8) return null;
  const at = be32(head, 0);
  const size = be32(head, 4);
  if (at < 92 || size < 4 || at + size > source.size) return null;
  const jpeg = within(source, at, size);
  const start = await jpeg.read(0, 2);
  return start[0] === 0xff && start[1] === 0xd8 ? fromJpeg(jpeg) : null;
}

/** Image brands of an ISO media file that hold a HEIF picture. */
const HEIF_BRANDS = ['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1', 'avif'];

/**
 * When the photo in `source` was taken and by which camera, from its EXIF;
 * null if it has none that can be read, or isn't a photo this reads.
 * Never throws.
 */
export async function photoFacts(
  source: ByteSource,
): Promise<PhotoFacts | null> {
  try {
    const head = await source.read(0, 16);
    if (head.length < 12) return null;
    let found: PhotoFacts | null = null;
    if (head[0] === 0xff && head[1] === 0xd8) found = await fromJpeg(source);
    else if (text4(head, 0) === '\x89PNG') found = await fromPng(source);
    else if (text4(head, 0) === 'RIFF' && text4(head, 8) === 'WEBP') {
      found = await fromWebp(source);
    } else if (
      String.fromCharCode(...head.subarray(0, 15)) === 'FUJIFILMCCD-RAW'
    ) {
      found = await fromRaf(source);
    } else if (text4(head, 4) === 'ftyp') {
      const brand = text4(head, 8);
      if (brand === 'crx ') found = await fromCr3(source);
      else if (HEIF_BRANDS.includes(brand)) found = await fromHeif(source);
    } else {
      found = await fromTiff(source);
    }
    if (
      !found ||
      (!found.taken && !found.make && !found.model && !found.lens)
    ) {
      return null;
    }
    return found;
  } catch {
    return null;
  }
}
