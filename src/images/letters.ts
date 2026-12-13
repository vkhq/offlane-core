// SPDX-License-Identifier: GPL-3.0-or-later
// The letters Mark Up Image writes text and step numbers in: the app's own
// Noto Sans, as outlines, so the drawing needs no font on the Mac and the
// words saved sit where the page showed them. The faces are read from the
// WOFF2 files the app ships, as PDF text is (see pdf/worker/fonts.ts), and
// each letter's outline is turned into SVG path data the first time it is
// asked for.
//
// No Electron or sharp import, so tests load it under plain Node.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Letters } from '../../shared/images/markup';
import {
  type DecodedFont,
  FONT_FILES,
  decodeWoff2,
  fontFolder,
  letterName,
} from '../pdf/worker/fonts';

/** Said when the app's fonts can't be read: only if the app is damaged. */
export const LETTERS_BROKEN =
  'Offlane couldn’t load the letters to write text with. Reinstall Offlane, then try again.';

/** Said of a letter no face has. */
export const noLetter = (letter: string) =>
  `Mark Up can’t write ${letterName(letter)}: Offlane has no letters for it. Remove it from the text, then save again.`;

/** A view of a table's bytes, wherever in its buffer they are. */
const viewOf = (bytes: Uint8Array) =>
  new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Reads the letter numbers of a `cmap` table's Unicode part: format 12
 *  for every letter, or format 4 for the first 65,536. */
export function readCmap(cmap: Uint8Array): Map<number, number> {
  const view = viewOf(cmap);
  const count = view.getUint16(2);
  let best = -1;
  let bestFormat = 0;
  for (let i = 0; i < count; i++) {
    const at = 4 + i * 8;
    const platform = view.getUint16(at);
    const encoding = view.getUint16(at + 2);
    const offset = view.getUint32(at + 4);
    if (offset + 2 > cmap.length) continue;
    const format = view.getUint16(offset);
    const unicode =
      platform === 0 || (platform === 3 && (encoding === 1 || encoding === 10));
    if (!unicode) continue;
    if (format === 12 && bestFormat !== 12) {
      best = offset;
      bestFormat = 12;
    } else if (format === 4 && bestFormat === 0) {
      best = offset;
      bestFormat = 4;
    }
  }
  const map = new Map<number, number>();
  if (best < 0) return map;
  if (bestFormat === 12) {
    const groups = view.getUint32(best + 12);
    for (let g = 0; g < groups; g++) {
      const at = best + 16 + g * 12;
      const start = view.getUint32(at);
      const end = view.getUint32(at + 4);
      const glyph = view.getUint32(at + 8);
      // No face the app ships maps more than a few thousand letters.
      if (end < start || end - start > 0x10000) continue;
      for (let c = start; c <= end; c++) map.set(c, glyph + (c - start));
    }
    return map;
  }
  const segments = view.getUint16(best + 6) / 2;
  const ends = best + 14;
  const starts = ends + segments * 2 + 2;
  const deltas = starts + segments * 2;
  const ranges = deltas + segments * 2;
  for (let s = 0; s < segments; s++) {
    const end = view.getUint16(ends + s * 2);
    const start = view.getUint16(starts + s * 2);
    const delta = view.getInt16(deltas + s * 2);
    const range = view.getUint16(ranges + s * 2);
    for (let c = start; c <= end && c !== 0xffff; c++) {
      let glyph: number;
      if (range === 0) glyph = (c + delta) & 0xffff;
      else {
        const at = ranges + s * 2 + range + (c - start) * 2;
        if (at + 2 > cmap.length) continue;
        glyph = view.getUint16(at);
        if (glyph !== 0) glyph = (glyph + delta) & 0xffff;
      }
      if (glyph !== 0) map.set(c, glyph);
    }
  }
  return map;
}

/** A point of an outline, in the font's own units, up as positive. */
type Pt = { x: number; y: number; on: boolean };

/** A 2 by 2 change of a composite letter's part, then where it goes. */
type Place = [number, number, number, number, number, number];

const IDENTITY: Place = [1, 0, 0, 1, 0, 0];

/** The contours of the letter `index`, its parts put in place; at most
 *  eight parts deep, as no real letter is more. */
function contoursOf(
  glyphs: readonly Uint8Array[],
  index: number,
  place: Place = IDENTITY,
  depth = 0,
): Pt[][] {
  const glyph = glyphs[index];
  if (!glyph || glyph.length < 10 || depth > 8) return [];
  const view = viewOf(glyph);
  const contours = view.getInt16(0);
  const [a, b, c, d, e, f] = place;
  const put = (x: number, y: number, on: boolean): Pt => ({
    x: a * x + c * y + e,
    y: b * x + d * y + f,
    on,
  });
  if (contours >= 0) {
    let at = 10;
    const ends: number[] = [];
    for (let i = 0; i < contours; i++) {
      ends.push(view.getUint16(at));
      at += 2;
    }
    const count = contours ? ends[contours - 1] + 1 : 0;
    at += 2 + view.getUint16(at);
    const flags: number[] = [];
    while (flags.length < count) {
      const flag = glyph[at++];
      flags.push(flag);
      if (flag & 0x08) {
        let repeat = glyph[at++];
        while (repeat-- > 0 && flags.length < count) flags.push(flag);
      }
    }
    const read = (short: number, same: number): number[] => {
      const values: number[] = [];
      let value = 0;
      for (const flag of flags) {
        if (flag & short) {
          const step = glyph[at++];
          value += flag & same ? step : -step;
        } else if (!(flag & same)) {
          value += view.getInt16(at);
          at += 2;
        }
        values.push(value);
      }
      return values;
    };
    const xs = read(0x02, 0x10);
    const ys = read(0x04, 0x20);
    const out: Pt[][] = [];
    let first = 0;
    for (const end of ends) {
      const contour: Pt[] = [];
      for (let i = first; i <= end; i++) {
        contour.push(put(xs[i], ys[i], (flags[i] & 1) === 1));
      }
      out.push(contour);
      first = end + 1;
    }
    return out;
  }
  // A letter made of others, each moved and perhaps scaled.
  const out: Pt[][] = [];
  let at = 10;
  for (;;) {
    const flags = view.getUint16(at);
    const part = view.getUint16(at + 2);
    at += 4;
    let dx: number;
    let dy: number;
    if (flags & 0x01) {
      dx = view.getInt16(at);
      dy = view.getInt16(at + 2);
      at += 4;
    } else {
      dx = view.getInt8(at);
      dy = view.getInt8(at + 1);
      at += 2;
    }
    // Parts placed by matching points rather than by a move aren't in
    // the faces the app ships; they are put where they are.
    if (!(flags & 0x02)) {
      dx = 0;
      dy = 0;
    }
    const f2 = (offset: number) => view.getInt16(offset) / 16384;
    let m: [number, number, number, number] = [1, 0, 0, 1];
    if (flags & 0x08) {
      const s = f2(at);
      m = [s, 0, 0, s];
      at += 2;
    } else if (flags & 0x40) {
      m = [f2(at), 0, 0, f2(at + 2)];
      at += 4;
    } else if (flags & 0x80) {
      m = [f2(at), f2(at + 2), f2(at + 4), f2(at + 6)];
      at += 8;
    }
    // The part's own change, then the letter's.
    const inner: Place = [m[0], m[1], m[2], m[3], dx, dy];
    const joined: Place = [
      a * inner[0] + c * inner[1],
      b * inner[0] + d * inner[1],
      a * inner[2] + c * inner[3],
      b * inner[2] + d * inner[3],
      a * inner[4] + c * inner[5] + e,
      b * inner[4] + d * inner[5] + f,
    ];
    out.push(...contoursOf(glyphs, part, joined, depth + 1));
    if (!(flags & 0x20)) break;
  }
  return out;
}

/** Contours as SVG path data, a size of 1 across and down as positive,
 *  from `unitsPerEm`. Points off the line are the control points of
 *  curves, with an unwritten point on the line half way between two. */
export function pathOf(contours: Pt[][], unitsPerEm: number): string {
  const n = (value: number) => String(Math.round(value * 10_000) / 10_000);
  const xy = (p: { x: number; y: number }) =>
    `${n(p.x / unitsPerEm)} ${n(-p.y / unitsPerEm)}`;
  const mid = (p: Pt, q: Pt): Pt => ({
    x: (p.x + q.x) / 2,
    y: (p.y + q.y) / 2,
    on: true,
  });
  let d = '';
  for (const contour of contours) {
    if (contour.length === 0) continue;
    // Start on a point on the line, made between two if none is.
    let start = contour.findIndex((p) => p.on);
    let points = contour;
    if (start < 0) {
      points = [mid(contour[0], contour[1] ?? contour[0]), ...contour];
      start = 0;
    }
    const ordered = [...points.slice(start), ...points.slice(0, start)];
    d += `M${xy(ordered[0])}`;
    let control: Pt | null = null;
    for (let i = 1; i <= ordered.length; i++) {
      const p = ordered[i % ordered.length];
      if (p.on) {
        d += control ? `Q${xy(control)} ${xy(p)}` : `L${xy(p)}`;
        control = null;
      } else if (control) {
        const between = mid(control, p);
        d += `Q${xy(control)} ${xy(between)}`;
        control = p;
      } else control = p;
    }
    d += 'Z';
  }
  return d;
}

/** One face as Mark Up reads it. */
type Face = {
  map: Map<number, number>;
  glyphs: readonly Uint8Array[];
  advances: (glyph: number) => number;
  unitsPerEm: number;
};

function faceOf(font: DecodedFont): Face {
  const cmap = font.tables.get('cmap');
  const head = font.tables.get('head');
  const hhea = font.tables.get('hhea');
  const hmtx = font.tables.get('hmtx');
  if (!cmap || !head || !hhea || !hmtx || !font.outlines) {
    throw new Error('Missing tables');
  }
  const unitsPerEm = viewOf(head).getUint16(18) || 1000;
  const metrics = viewOf(hhea).getUint16(34);
  const widths = viewOf(hmtx);
  return {
    map: readCmap(cmap),
    glyphs: font.outlines.glyphs,
    unitsPerEm,
    advances: (glyph) => {
      const at = Math.min(glyph, metrics - 1) * 4;
      return at + 2 <= hmtx.length ? widths.getUint16(at) : 0;
    },
  };
}

/** The letters of the faces given, tried in order for each letter, with
 *  the first face's heights. */
export function lettersOf(fonts: readonly DecodedFont[]): Letters {
  const faces = fonts.map(faceOf);
  const [first] = fonts;
  const units = faces[0].unitsPerEm;
  const hhea = viewOf(first.tables.get('hhea')!);
  const os2 = first.tables.get('OS/2');
  // Version 2 and later say how tall a capital is.
  const capHeight =
    os2 && os2.length >= 90 && viewOf(os2).getUint16(0) >= 2
      ? viewOf(os2).getInt16(88) / units
      : 0.714;
  const found = new Map<string, { advance: number; outline: string } | null>();
  const look = (letter: string) => {
    if (found.has(letter)) return found.get(letter)!;
    const code = letter.codePointAt(0) ?? 0;
    let result: { advance: number; outline: string } | null = null;
    for (const face of faces) {
      const glyph = face.map.get(code);
      if (!glyph) continue;
      result = {
        advance: face.advances(glyph) / face.unitsPerEm,
        outline: pathOf(contoursOf(face.glyphs, glyph), face.unitsPerEm),
      };
      break;
    }
    found.set(letter, result);
    return result;
  };
  return {
    ascent: hhea.getInt16(4) / units,
    descent: -hhea.getInt16(6) / units,
    capHeight,
    advance: (letter) => look(letter)?.advance ?? 0,
    outline: (letter) => look(letter)?.outline ?? null,
  };
}

/** Whether a face has `letter`, as text is checked before it is drawn. */
export const hasLetter = (letters: Letters, letter: string) =>
  letters.outline(letter) !== null;

/** The letters read so far, by the folder they were read from. */
const loaded = new Map<string, Promise<Letters>>();

/**
 * The app's Noto Sans, read once in a process and kept: from `from`, the
 * folder the app's WOFF2 files are in. Throws LETTERS_BROKEN if they can't
 * be read, and tries again the next time.
 */
export function appLetters(
  from: string | null = fontFolder(),
): Promise<Letters> {
  if (!from) return Promise.reject(new Error(LETTERS_BROKEN));
  const known = loaded.get(from);
  if (known) return known;
  const pending = (async () => {
    try {
      const fonts = await Promise.all(
        FONT_FILES.map(async (name) =>
          decodeWoff2(new Uint8Array(await readFile(path.join(from, name)))),
        ),
      );
      return lettersOf(fonts);
    } catch {
      throw new Error(LETTERS_BROKEN);
    }
  })();
  loaded.set(from, pending);
  pending.catch(() => loaded.delete(from));
  return pending;
}
