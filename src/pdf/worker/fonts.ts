// The letters typed text is written in when it is put on a PDF's pages:
// Noto Sans, the face the app itself is drawn in, so what is saved looks as
// it did on screen.
//
// The app ships Noto Sans as WOFF2 files, one for each group of scripts,
// which the engine can't read. They are turned back into plain TrueType
// here: a WOFF2 file is a TrueType font with its tables packed with Brotli
// and its outlines stored a shorter way, and both are undone. The font is a
// variable one; its default, regular weight is kept and what makes it vary
// is left out, as a PDF has no use for it.
//
// Only the letters a job writes are kept in what goes into the file: every
// other outline is emptied (keeping each letter's number, which the text in
// the PDF names it by), so a signature's date adds a few kilobytes, not the
// whole face. A letter no file has is refused by name, before anything is
// written, rather than saved as an empty box.
//
// No Electron import, so tests load it under plain Node.
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { brotliDecompressSync } from 'node:zlib';

import { WorkFailure } from './context';
import type { Engine } from './engine';

type EngineFont = InstanceType<Engine['Font']>;

// Reading WOFF2.

/** Said when a font file the app ships can't be read: only if the app
 *  itself is damaged. */
export const FONT_BROKEN =
  'Offlane couldn’t load the letters to write text with. Reinstall Offlane, then try again.';

/** A table's four-letter name, as its number in the file. */
const tagOf = (text: string): number =>
  ((text.charCodeAt(0) << 24) |
    (text.charCodeAt(1) << 16) |
    (text.charCodeAt(2) << 8) |
    text.charCodeAt(3)) >>>
  0;

const nameOf = (tag: number): string =>
  String.fromCharCode(
    (tag >>> 24) & 0xff,
    (tag >>> 16) & 0xff,
    (tag >>> 8) & 0xff,
    tag & 0xff,
  );

/** The tables WOFF2 names by a number instead of spelling out, in order. */
const KNOWN_TAGS = [
  'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ',
  'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp',
  'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF',
  'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL',
  'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc',
  'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx',
  'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill',
]; // prettier-ignore

const WOFF2 = tagOf('wOF2');
const GLYF = 'glyf';
const LOCA = 'loca';

/** What makes a font vary, or is signed over its old bytes: none of it
 *  means anything once a single weight is written into a PDF. */
const LEFT_OUT = new Set([
  'fvar', 'gvar', 'avar', 'cvar', 'HVAR', 'VVAR', 'MVAR', 'STAT', 'DSIG',
]); // prettier-ignore

/** Tables that say how letters join and move, which a PDF's text, already
 *  laid out, never reads: left out of what is written into a file. */
const LAYOUT = new Set(['GSUB', 'GPOS', 'GDEF', 'BASE', 'JSTF', 'kern']);

/** The most a font may unpack to: far more than any the app ships. */
const MOST_BYTES = 64 * 1024 * 1024;

/** Reads numbers from bytes, big end first, and fails at their end. */
class Reader {
  private readonly view: DataView;
  constructor(
    private readonly bytes: Uint8Array,
    public at = 0,
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  private need(n: number) {
    if (this.at + n > this.bytes.length) throw new Error('Font ends early');
  }
  u8(): number {
    this.need(1);
    return this.bytes[this.at++];
  }
  u16(): number {
    this.need(2);
    const value = this.view.getUint16(this.at);
    this.at += 2;
    return value;
  }
  i16(): number {
    this.need(2);
    const value = this.view.getInt16(this.at);
    this.at += 2;
    return value;
  }
  u32(): number {
    this.need(4);
    const value = this.view.getUint32(this.at);
    this.at += 4;
    return value;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const part = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return part;
  }
  /** The bytes read since `from`. */
  since(from: number): Uint8Array {
    return this.bytes.subarray(from, this.at);
  }
  /** A number of up to 32 bits written seven bits to a byte. */
  base128(): number {
    let value = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.u8();
      // A leading zero would let one number be written two ways.
      if (i === 0 && byte === 0x80) throw new Error('Bad number in font');
      if (value > 0x1ffffff) throw new Error('Bad number in font');
      value = value * 128 + (byte & 0x7f);
      if ((byte & 0x80) === 0) return value;
    }
    throw new Error('Bad number in font');
  }
  /** A number up to 65,535, written in one to three bytes. */
  u255(): number {
    const code = this.u8();
    if (code === 253) return this.u16();
    if (code === 255) return 253 + this.u8();
    if (code === 254) return 253 * 2 + this.u8();
    return code;
  }
}

/** A font's outlines, one entry for each letter, as TrueType writes them;
 *  an empty one for a letter with no outline (a space). */
interface Outlines {
  glyphs: Uint8Array[];
  /** The letters each composite one is made of, by number. */
  parts: number[][];
}

/** A TrueType font read from WOFF2: its tables, with its outlines apart. */
export interface DecodedFont {
  flavor: number;
  /** Every table but `glyf` and `loca`, by name. */
  tables: Map<string, Uint8Array>;
  outlines: Outlines | null;
}

/** Writes a simple outline as TrueType does, from its points. */
function simpleGlyph(
  ends: number[],
  xs: Int32Array,
  ys: Int32Array,
  onCurve: Uint8Array,
  instructions: Uint8Array,
  box: readonly number[],
  overlap: boolean,
): Uint8Array {
  const count = xs.length;
  const flags: number[] = [];
  const xBytes: number[] = [];
  const yBytes: number[] = [];
  let lastX = 0;
  let lastY = 0;
  for (let i = 0; i < count; i++) {
    let flag = onCurve[i] ? 0x01 : 0;
    if (i === 0 && overlap) flag |= 0x40;
    const dx = xs[i] - lastX;
    const dy = ys[i] - lastY;
    lastX = xs[i];
    lastY = ys[i];
    if (dx === 0) flag |= 0x10;
    else if (dx > -256 && dx < 256) {
      flag |= 0x02 | (dx > 0 ? 0x10 : 0);
      xBytes.push(Math.abs(dx));
    } else xBytes.push((dx >> 8) & 0xff, dx & 0xff);
    if (dy === 0) flag |= 0x20;
    else if (dy > -256 && dy < 256) {
      flag |= 0x04 | (dy > 0 ? 0x20 : 0);
      yBytes.push(Math.abs(dy));
    } else yBytes.push((dy >> 8) & 0xff, dy & 0xff);
    flags.push(flag);
  }
  const size =
    10 +
    ends.length * 2 +
    2 +
    instructions.length +
    flags.length +
    xBytes.length +
    yBytes.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setInt16(0, ends.length);
  box.forEach((value, i) => view.setInt16(2 + i * 2, value));
  let at = 10;
  for (const end of ends) {
    view.setUint16(at, end);
    at += 2;
  }
  view.setUint16(at, instructions.length);
  at += 2;
  out.set(instructions, at);
  at += instructions.length;
  out.set(flags, at);
  at += flags.length;
  out.set(xBytes, at);
  at += xBytes.length;
  out.set(yBytes, at);
  return out;
}

/** A coordinate's change, with its sign from bit 0 of `flag`. */
const signed = (flag: number, value: number) => (flag & 1 ? value : -value);

/** Undoes WOFF2's shorter way of storing outlines. */
function readOutlines(data: Uint8Array): Outlines {
  const head = new Reader(data);
  head.u16(); // Reserved.
  const options = head.u16();
  const count = head.u16();
  head.u16(); // How the old offsets were written: they are written anew.
  const lengths = [];
  for (let i = 0; i < 7; i++) lengths.push(head.u32());
  let at = head.at;
  const part = (length: number) => {
    if (at + length > data.length) throw new Error('Font ends early');
    const reader = new Reader(data.subarray(at, at + length));
    at += length;
    return reader;
  };
  const contours = part(lengths[0]);
  const points = part(lengths[1]);
  const flags = part(lengths[2]);
  const glyph = part(lengths[3]);
  const composite = part(lengths[4]);
  const boxes = part(lengths[5]);
  const instructions = part(lengths[6]);
  const overlaps = options & 1 ? part(Math.ceil(count / 8)) : null;
  const boxBits = boxes.take(4 * Math.floor((count + 31) / 32));
  const hasBit = (bits: Uint8Array, i: number) =>
    (bits[i >> 3] & (0x80 >> (i & 7))) !== 0;
  const overlapBits = overlaps?.take(Math.ceil(count / 8)) ?? null;

  const glyphs: Uint8Array[] = [];
  const parts: number[][] = [];
  for (let id = 0; id < count; id++) {
    const contourCount = contours.i16();
    const explicitBox = hasBit(boxBits, id);
    parts.push([]);
    if (contourCount === 0) {
      if (explicitBox) throw new Error('Bad outline in font');
      glyphs.push(new Uint8Array(0));
      continue;
    }
    if (contourCount === -1) {
      if (!explicitBox) throw new Error('Bad outline in font');
      const box = [boxes.i16(), boxes.i16(), boxes.i16(), boxes.i16()];
      const start = composite.at;
      let more = true;
      let hasInstructions = false;
      const made: number[] = [];
      while (more) {
        const flag = composite.u16();
        made.push(composite.u16());
        let skip = flag & 0x0001 ? 4 : 2;
        if (flag & 0x0008) skip += 2;
        else if (flag & 0x0040) skip += 4;
        else if (flag & 0x0080) skip += 8;
        composite.take(skip);
        more = (flag & 0x0020) !== 0;
        if (flag & 0x0100) hasInstructions = true;
      }
      const components = composite.since(start);
      const code = hasInstructions
        ? instructions.take(glyph.u255())
        : new Uint8Array(0);
      const out = new Uint8Array(
        10 + components.length + (hasInstructions ? 2 + code.length : 0),
      );
      const view = new DataView(out.buffer);
      view.setInt16(0, -1);
      box.forEach((value, i) => view.setInt16(2 + i * 2, value));
      out.set(components, 10);
      if (hasInstructions) {
        view.setUint16(10 + components.length, code.length);
        out.set(code, 12 + components.length);
      }
      glyphs.push(out);
      parts[id] = made;
      continue;
    }
    if (contourCount < 0) throw new Error('Bad outline in font');
    const ends: number[] = [];
    let total = 0;
    for (let c = 0; c < contourCount; c++) {
      total += points.u255();
      ends.push(total - 1);
    }
    if (total > 0xffff) throw new Error('Bad outline in font');
    const xs = new Int32Array(total);
    const ys = new Int32Array(total);
    const onCurve = new Uint8Array(total);
    let x = 0;
    let y = 0;
    for (let p = 0; p < total; p++) {
      const raw = flags.u8();
      onCurve[p] = raw & 0x80 ? 0 : 1;
      const flag = raw & 0x7f;
      let dx: number;
      let dy: number;
      if (flag < 10) {
        dx = 0;
        dy = signed(flag, ((flag & 14) << 7) + glyph.u8());
      } else if (flag < 20) {
        dx = signed(flag, (((flag - 10) & 14) << 7) + glyph.u8());
        dy = 0;
      } else if (flag < 84) {
        const b0 = flag - 20;
        const b1 = glyph.u8();
        dx = signed(flag, 1 + (b0 & 0x30) + (b1 >> 4));
        dy = signed(flag >> 1, 1 + ((b0 & 0x0c) << 2) + (b1 & 0x0f));
      } else if (flag < 120) {
        const b0 = flag - 84;
        const b1 = glyph.u8();
        const b2 = glyph.u8();
        dx = signed(flag, 1 + (Math.floor(b0 / 12) << 8) + b1);
        dy = signed(flag >> 1, 1 + (((b0 % 12) >> 2) << 8) + b2);
      } else if (flag < 124) {
        const b1 = glyph.u8();
        const b2 = glyph.u8();
        const b3 = glyph.u8();
        dx = signed(flag, (b1 << 4) + (b2 >> 4));
        dy = signed(flag >> 1, ((b2 & 0x0f) << 8) + b3);
      } else {
        const b1 = glyph.u8();
        const b2 = glyph.u8();
        const b3 = glyph.u8();
        const b4 = glyph.u8();
        dx = signed(flag, (b1 << 8) + b2);
        dy = signed(flag >> 1, (b3 << 8) + b4);
      }
      x += dx;
      y += dy;
      xs[p] = x;
      ys[p] = y;
    }
    const code = instructions.take(glyph.u255());
    let box: number[];
    if (explicitBox) {
      box = [boxes.i16(), boxes.i16(), boxes.i16(), boxes.i16()];
    } else {
      let [x0, y0, x1, y1] = [xs[0], ys[0], xs[0], ys[0]];
      for (let p = 1; p < total; p++) {
        x0 = Math.min(x0, xs[p]);
        x1 = Math.max(x1, xs[p]);
        y0 = Math.min(y0, ys[p]);
        y1 = Math.max(y1, ys[p]);
      }
      box = [x0, y0, x1, y1];
    }
    const overlap = overlapBits ? hasBit(overlapBits, id) : false;
    glyphs.push(simpleGlyph(ends, xs, ys, onCurve, code, box, overlap));
  }
  return { glyphs, parts };
}

/** A TrueType font from the bytes of a WOFF2 file. */
export function decodeWoff2(bytes: Uint8Array): DecodedFont {
  const reader = new Reader(bytes);
  if (reader.u32() !== WOFF2) throw new Error('Not a WOFF2 font');
  const flavor = reader.u32();
  // A collection of fonts in one file: none ships with the app.
  if (flavor === tagOf('ttcf')) throw new Error('Font collections not read');
  reader.u32(); // Length.
  const tableCount = reader.u16();
  reader.u16(); // Reserved.
  reader.u32(); // Size once unpacked.
  const packedLength = reader.u32();
  reader.take(24); // Version, and where metadata and private data are.

  const entries: {
    tag: string;
    length: number;
    stored: number;
    transformed: boolean;
  }[] = [];
  let unpacked = 0;
  for (let i = 0; i < tableCount; i++) {
    const flags = reader.u8();
    const known = flags & 0x3f;
    const tag = known === 0x3f ? nameOf(reader.u32()) : KNOWN_TAGS[known];
    const version = (flags >> 6) & 3;
    const length = reader.base128();
    // For outlines and their offsets, version 0 is the shorter way and 3
    // none; for every other table, any version but 0 is a shorter way.
    const transformed =
      tag === GLYF || tag === LOCA ? version === 0 : version !== 0;
    const stored = transformed ? reader.base128() : length;
    // Metrics stored the shorter way are allowed, but no file the app
    // ships uses it, so it isn't read.
    if (transformed && tag !== GLYF && tag !== LOCA) {
      throw new Error('Unknown table packing');
    }
    unpacked += stored;
    if (unpacked > MOST_BYTES) throw new Error('Font too big');
    entries.push({ tag, length, stored, transformed });
  }
  const data = brotliDecompressSync(reader.take(packedLength), {
    maxOutputLength: MOST_BYTES,
  });
  const tables = new Map<string, Uint8Array>();
  const packed = new Map<string, Uint8Array>();
  let at = 0;
  for (const entry of entries) {
    if (at + entry.stored > data.length) throw new Error('Font ends early');
    const table = new Uint8Array(data.subarray(at, at + entry.stored));
    at += entry.stored;
    if (entry.transformed) packed.set(entry.tag, table);
    else tables.set(entry.tag, table);
  }

  let outlines: Outlines | null = null;
  const packedGlyf = packed.get(GLYF);
  const glyf = tables.get(GLYF);
  if (packedGlyf) outlines = readOutlines(packedGlyf);
  else if (glyf) outlines = splitOutlines(glyf, tables);
  tables.delete(GLYF);
  tables.delete(LOCA);
  return { flavor, tables, outlines };
}

/** The outlines of a `glyf` table stored as it is, by its `loca`. */
function splitOutlines(
  glyf: Uint8Array,
  tables: Map<string, Uint8Array>,
): Outlines {
  const loca = tables.get(LOCA);
  const head = tables.get('head');
  if (!loca || !head || head.length < 54) throw new Error('Bad outlines');
  const long = new DataView(head.buffer).getInt16(50) === 1;
  const reader = new Reader(loca);
  const offsets: number[] = [];
  const step = long ? 4 : 2;
  for (let i = 0; i < loca.length / step; i++) {
    offsets.push(long ? reader.u32() : reader.u16() * 2);
  }
  const glyphs: Uint8Array[] = [];
  const parts: number[][] = [];
  for (let i = 0; i + 1 < offsets.length; i++) {
    const glyph = glyf.slice(offsets[i], offsets[i + 1]);
    glyphs.push(glyph);
    parts.push(componentsOf(glyph));
  }
  return { glyphs, parts };
}

/** The letters a composite outline is made of. */
function componentsOf(glyph: Uint8Array): number[] {
  if (glyph.length < 10) return [];
  const reader = new Reader(glyph);
  if (reader.i16() !== -1) return [];
  reader.take(8);
  const made: number[] = [];
  let more = true;
  while (more) {
    const flag = reader.u16();
    made.push(reader.u16());
    let skip = flag & 0x0001 ? 4 : 2;
    if (flag & 0x0008) skip += 2;
    else if (flag & 0x0040) skip += 4;
    else if (flag & 0x0080) skip += 8;
    reader.take(skip);
    more = (flag & 0x0020) !== 0;
  }
  return made;
}

// Writing TrueType.

/** The sum TrueType keeps for a table: its bytes as 32-bit numbers. */
function checksum(bytes: Uint8Array): number {
  let sum = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const whole = bytes.length & ~3;
  for (let i = 0; i < whole; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  if (whole < bytes.length) {
    let last = 0;
    for (let i = whole; i < whole + 4; i++) {
      last = (last << 8) | (i < bytes.length ? bytes[i] : 0);
    }
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum;
}

const padded = (n: number) => (n + 3) & ~3;

/** Every letter `keep` needs, with the letters composite ones are made of,
 *  and letter 0, which a font must have. */
function withParts(outlines: Outlines, keep: Iterable<number>): Set<number> {
  const all = new Set<number>([0]);
  const waiting = [...keep];
  while (waiting.length > 0) {
    const id = waiting.pop()!;
    if (all.has(id) || id < 0 || id >= outlines.glyphs.length) continue;
    all.add(id);
    waiting.push(...outlines.parts[id]);
  }
  return all;
}

/**
 * A TrueType file of `font`. With `keep`, only those letters keep their
 * outlines (each letter keeps its number), and the tables for laying out
 * text are left out, so it is as small as it can be inside a PDF.
 */
export function trueType(
  font: DecodedFont,
  keep?: Iterable<number>,
): Uint8Array {
  const tables = new Map<string, Uint8Array>();
  for (const [tag, table] of font.tables) {
    if (LEFT_OUT.has(tag)) continue;
    if (keep && LAYOUT.has(tag)) continue;
    tables.set(tag, table);
  }
  const head = tables.get('head');
  if (!head || head.length < 54) throw new Error('Font has no head');
  const newHead = new Uint8Array(head);
  const headView = new DataView(newHead.buffer);
  // Worked out again below, over the whole file.
  headView.setUint32(8, 0);
  if (font.outlines) {
    const kept = keep ? withParts(font.outlines, keep) : null;
    const glyphs = font.outlines.glyphs;
    const offsets = new Uint32Array(glyphs.length + 1);
    let length = 0;
    glyphs.forEach((glyph, id) => {
      offsets[id] = length;
      if (!kept || kept.has(id)) length += padded(glyph.length);
    });
    offsets[glyphs.length] = length;
    const glyf = new Uint8Array(length);
    glyphs.forEach((glyph, id) => {
      if (!kept || kept.has(id)) glyf.set(glyph, offsets[id]);
    });
    const loca = new Uint8Array(offsets.length * 4);
    const locaView = new DataView(loca.buffer);
    offsets.forEach((offset, i) => locaView.setUint32(i * 4, offset));
    // Offsets are written in full, as 32-bit numbers.
    headView.setInt16(50, 1);
    tables.set(GLYF, glyf);
    tables.set(LOCA, loca);
  }
  tables.set('head', newHead);

  const tags = [...tables.keys()].sort((a, b) => tagOf(a) - tagOf(b));
  const count = tags.length;
  const power = 2 ** Math.floor(Math.log2(count));
  let size = 12 + 16 * count;
  for (const tag of tags) size += padded(tables.get(tag)!.length);
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, font.flavor);
  view.setUint16(4, count);
  view.setUint16(6, power * 16);
  view.setUint16(8, Math.log2(power));
  view.setUint16(10, count * 16 - power * 16);
  let at = 12 + 16 * count;
  let headAt = 0;
  tags.forEach((tag, i) => {
    const table = tables.get(tag)!;
    const record = 12 + 16 * i;
    view.setUint32(record, tagOf(tag));
    view.setUint32(record + 4, checksum(table));
    view.setUint32(record + 8, at);
    view.setUint32(record + 12, table.length);
    if (tag === 'head') headAt = at;
    out.set(table, at);
    at += padded(table.length);
  });
  view.setUint32(headAt + 8, (0xb1b0afba - checksum(out)) >>> 0);
  return out;
}

// The faces the app ships.

/** The package the app's Noto Sans comes from, and the files in it. */
const PACKAGE = path.join('@fontsource-variable', 'noto-sans', 'files');

/**
 * The scripts text may be written in, each a file of its own, tried in
 * this order for each letter. Devanagari is left out: its letters change
 * shape and place as they join, which writing them one by one can't do.
 */
export const FONT_FILES: readonly string[] = [
  'latin',
  'latin-ext',
  'vietnamese',
  'greek',
  'greek-ext',
  'cyrillic',
  'cyrillic-ext',
].map((script) => `noto-sans-${script}-wght-normal.woff2`);

/** The folder beside the built core that the build copies the faces into,
 *  so the core never reads them from whoever runs it. */
export const BUILT_FONTS = 'fonts';

/** How many folders above the code the faces are looked for while it runs
 *  from source: this file is four below the project's node_modules. Never
 *  further, so a folder far outside the project, which anyone could write
 *  to, is never read from. */
const LEVELS_UP = 4;

/**
 * The folder the faces are in: beside the built core, or, running from
 * source, in node_modules a few folders above the code, found as Node finds
 * a package. Null if it isn't there.
 */
export function fontFolder(from: string = __dirname): string | null {
  const built = path.join(from, BUILT_FONTS);
  if (existsSync(path.join(built, FONT_FILES[0]))) return built;
  let at = from;
  for (let level = 0; level <= LEVELS_UP; level++) {
    const folder = path.join(at, 'node_modules', PACKAGE);
    if (existsSync(path.join(folder, FONT_FILES[0]))) return folder;
    const up = path.dirname(at);
    if (up === at) return null;
    at = up;
  }
  return null;
}

/** A face that is ready to write with: as read, and as the engine has it. */
export interface Face {
  /** Its file's place in `FONT_FILES`. */
  index: number;
  decoded: DecodedFont;
  font: EngineFont;
  /** Its height above and below the line, as a share of its size. */
  ascent: number;
  descent: number;
}

/** The faces a job has read so far, by their place in `FONT_FILES`. */
export class Faces {
  private readonly read = new Map<number, Face>();

  constructor(
    private readonly engine: Engine,
    private readonly folder: string | null = fontFolder(),
  ) {}

  /** The face in `FONT_FILES[index]`, read the first time it is asked
   *  for. */
  async face(index: number): Promise<Face> {
    const known = this.read.get(index);
    if (known) return known;
    if (!this.folder) throw new WorkFailure(FONT_BROKEN);
    let decoded: DecodedFont;
    let font: EngineFont;
    try {
      const bytes = await readFile(path.join(this.folder, FONT_FILES[index]));
      decoded = decodeWoff2(new Uint8Array(bytes));
      // A copy of its own: the engine can't use bytes whose buffer is
      // let go of or moved.
      font = new this.engine.Font('NotoSans', trueType(decoded).slice());
    } catch {
      throw new WorkFailure(FONT_BROKEN);
    }
    const [ascent, descent] = lineMetrics(decoded);
    const face: Face = { index, decoded, font, ascent, descent };
    this.read.set(index, face);
    return face;
  }

  /**
   * Which face writes each letter of `characters`, by its place in
   * `FONT_FILES`: the first that has it. Throws, naming the first letter
   * no face has.
   */
  async choose(characters: Iterable<string>): Promise<Map<string, Face>> {
    const chosen = new Map<string, Face>();
    let waiting = [...new Set(characters)];
    for (let index = 0; index < FONT_FILES.length && waiting.length; index++) {
      const face = await this.face(index);
      waiting = waiting.filter((character) => {
        if (face.font.encodeCharacter(character.codePointAt(0)!) <= 0) {
          return true;
        }
        chosen.set(character, face);
        return false;
      });
    }
    if (waiting.length > 0) throw new WorkFailure(noLetter(waiting[0]));
    return chosen;
  }
}

/** How high a face reaches above its line and below it, as shares of its
 *  size, as its `hhea` table says (and as a browser lays out a line). */
function lineMetrics(font: DecodedFont): [number, number] {
  const head = font.tables.get('head');
  const hhea = font.tables.get('hhea');
  if (!head || !hhea || head.length < 54 || hhea.length < 36) {
    return [1.069, 0.293];
  }
  const unitsPerEm = new DataView(head.buffer).getUint16(18) || 1000;
  const view = new DataView(hhea.buffer);
  return [view.getInt16(4) / unitsPerEm, -view.getInt16(6) / unitsPerEm];
}

/** How a letter is named to the person: itself if it can be seen, else
 *  its code ("U+200B"). */
export function letterName(character: string): string {
  const code = character.codePointAt(0) ?? 0;
  const hex = `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  return /^[\p{L}\p{M}\p{N}\p{P}\p{S}]$/u.test(character)
    ? `“${character}”`
    : hex;
}

/** Said of a letter no face has. */
export const noLetter = (character: string): string =>
  `Offlane can’t write ${letterName(character)} into a PDF: it has no letters for it. Remove it from the text, then save again.`;
