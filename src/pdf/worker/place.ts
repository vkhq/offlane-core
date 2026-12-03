// Saves a copy of a PDF with things put on its pages: signatures and other
// pictures, typed text, and ticks and crosses.
//
// Each is written into the page's own content, as anything printed on it
// is, never as a note on top that another app could hide, move or leave
// out when printing. Pictures are drawn as they are; ticks and crosses as
// lines, not letters, so they look the same in every app; and text in Noto
// Sans, put into the file with only the letters it uses (see fonts.ts).
//
// Where each goes is given in points on the page as it is seen, from its
// top left corner: turned by the page's own `/Rotate`, and showing only its
// crop box. The engine says how the page's own drawing is placed in that
// view, and the opposite of that places each thing, so it lands where it
// was put at every turn and crop. What the page drew before is wrapped in
// a pair of `q` and `Q`, so anything it left changed (a scale, a colour)
// can't change what is added after.
//
// Form fields are filled in first (see fill.ts), so with `flatten` what was
// typed is what is drawn. With `flatten`, fields and notes on the pages are
// drawn into the pages too, so the copy looks the same everywhere and can't
// be changed by filling it in again. The screen asks before that, if there were any.
//
// No Electron import, so tests load it under plain Node.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

import {
  type Box,
  type Placed,
  TEXT_RGB,
  type TextColour,
} from '../../../shared/pdf/jobs';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { checkFilledIn, fillFields } from './fill';
import { type Face, Faces, trueType } from './fonts';
import { openWhole } from './room';
import { CHANGED } from './source';
import { type Size, sizeOf, verifySaved } from './verify';
import { stopIfCancelled, tooBigInstead, writeChecked } from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;
type PdfPage = Extract<
  ReturnType<PdfDocument['loadPage']>,
  { getTransform: unknown }
>;

export { CHANGED, GONE, LOCKED, UNREADABLE } from './source';

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'placed.pdf';

/** Said when a picture to put on a page can't be read. */
export const PICTURE_BROKEN =
  'A picture to put on the pages couldn’t be read. Add it again, then save.';

/** The largest picture file a job reads: a signature is far smaller. */
export const MOST_PICTURE_BYTES = 20 * 1024 * 1024;

// Where things go.

/** A matrix as PDFs and the engine write one: a point (x, y) goes to
 *  (x·a + y·c + e, x·b + y·d + f). */
export type Matrix = readonly [
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
];

/** `first`, then `then`. */
export function concat(first: Matrix, then: Matrix): Matrix {
  const [a, b, c, d, e, f] = first;
  const [A, B, C, D, E, F] = then;
  return [
    a * A + b * C,
    a * B + b * D,
    c * A + d * C,
    c * B + d * D,
    e * A + f * C + E,
    e * B + f * D + F,
  ];
}

/** What undoes `m`; null if nothing can (it flattens everything). */
export function invert(m: Matrix): Matrix | null {
  const [a, b, c, d, e, f] = m;
  const det = a * d - b * c;
  if (!Number.isFinite(det) || Math.abs(det) < 1e-12) return null;
  return [
    d / det,
    -b / det,
    -c / det,
    a / det,
    (c * f - d * e) / det,
    (b * e - a * f) / det,
  ];
}

/** Where `m` takes the point (x, y). */
export function apply(m: Matrix, x: number, y: number): [number, number] {
  return [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
}

/**
 * How points on a page as seen go to the page's own space, which its
 * content draws in: the opposite of the engine's `transform` for it, once
 * the page's top left corner, `bounds`, is the start. Null for a page
 * whose transform flattens it.
 */
export function seenToPage(
  transform: Matrix,
  bounds: readonly number[],
): Matrix | null {
  const undo = invert(transform);
  if (!undo) return null;
  return concat([1, 0, 0, 1, bounds[0] ?? 0, bounds[1] ?? 0], undo);
}

/** A number as a content stream writes it: never with an exponent, and to
 *  a ten-thousandth of a point, far finer than print. */
export function num(value: number): string {
  const rounded = Math.round(value * 10_000) / 10_000;
  return Object.is(rounded, -0) || rounded === 0 ? '0' : String(rounded);
}

export const matrixText = (m: Matrix) => m.map(num).join(' ');

/**
 * How a picture fills `box`: a picture is drawn in a square of one point
 * whose bottom left is its own bottom left, and is stretched from there to
 * the box, its top at the box's top as seen.
 */
export function pictureMatrix(box: Box, toPage: Matrix): Matrix {
  const [x, y, w, h] = box;
  return concat([w, 0, 0, -h, x, y + h], toPage);
}

/** The lines of a tick and of a cross, in a 24 by 24 square, as the
 *  screen draws them. */
const SHAPES: Record<'tick' | 'cross', [number, number][][]> = {
  tick: [
    [
      [4, 12.5],
      [9.5, 18],
      [20, 6],
    ],
  ],
  cross: [
    [
      [5, 5],
      [19, 19],
    ],
    [
      [19, 5],
      [5, 19],
    ],
  ],
};

/** The width of a tick's or a cross's lines: as the screen draws them,
 *  2.5 of the 24 across its shorter side, and never finer than hairline
 *  print. */
export const strokeWidth = (box: Box) =>
  Math.max(0.75, (Math.min(box[2], box[3]) * 2.5) / 24);

/** The drawing of a tick or a cross that fills `box`. */
export function shapeContent(
  kind: 'tick' | 'cross',
  box: Box,
  toPage: Matrix,
): string {
  const [x, y, w, h] = box;
  const lines = SHAPES[kind].map((line) =>
    line
      .map(([u, v], i) => {
        const [px, py] = [x + (u / 24) * w, y + (v / 24) * h];
        return `${num(px)} ${num(py)} ${i === 0 ? 'm' : 'l'}`;
      })
      .join(' '),
  );
  // Drawn in points as seen, so the line keeps its width whichever way
  // the page is turned.
  return `q ${matrixText(toPage)} cm 0 G ${num(strokeWidth(box))} w 1 J 1 j ${lines.join(' ')} S Q`;
}

/** The space between lines of text, as a share of its size, as the
 *  screen spaces them. */
export const LINE_HEIGHT = 1.2;

/**
 * Where the first line of text sits below the top of its box, as a share
 * of its size: as a browser lays out a line `LINE_HEIGHT` high, the space
 * left over from the face's height split above and below it.
 */
export const firstBaseline = (ascent: number, descent: number) =>
  (LINE_HEIGHT - (ascent + descent)) / 2 + ascent;

/** The lines of a thing's text, as the screen shows them: composed (an
 *  accent and its letter as one), a tab as a space. */
export function textLines(text: string): string[] {
  return text
    .normalize('NFC')
    .replace(/\t/g, ' ')
    .split(/\r\n|\r|\n/);
}

/** How text of `colour` is filled: black as plain grey's darkest, as it
 *  always was, and any other by its red, green and blue. */
export function textFill(colour: TextColour = 'black'): string {
  if (colour === 'black') return '0 g';
  const [r, g, b] = TEXT_RGB[colour];
  return `${num(r / 255)} ${num(g / 255)} ${num(b / 255)} rg`;
}

/** Each letter of `text`, whole, in order. */
const lettersOf = (text: string) => [...text];

// Reading what is put on pages.

/** The bytes of a picture main made for the job, read as a source is:
 *  never through a link, and only if it is a file of sensible size. */
export function readPicture(file: string): Uint8Array {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new WorkFailure(PICTURE_BROKEN);
  }
  try {
    const facts = fstatSync(fd);
    if (!facts.isFile() || facts.size < 1 || facts.size > MOST_PICTURE_BYTES) {
      throw new WorkFailure(PICTURE_BROKEN);
    }
    const bytes = new Uint8Array(facts.size);
    let read = 0;
    while (read < bytes.length) {
      const got = readSync(fd, bytes, read, bytes.length - read, read);
      if (got <= 0) break;
      read += got;
    }
    if (read !== bytes.length) throw new WorkFailure(PICTURE_BROKEN);
    return bytes;
  } catch (error) {
    if (error instanceof WorkFailure) throw error;
    throw new WorkFailure(PICTURE_BROKEN);
  } finally {
    closeSync(fd);
  }
}

// Writing into the file.

/** What is shared by every page a job puts things on: each picture and
 *  each face is put into the file once, however many pages use it. */
interface Shared {
  pictures: Map<string, PdfObject>;
  fonts: Map<number, PdfObject>;
  /** The face each letter of the job's text is written in. */
  letters: Map<string, Face>;
  /** The face whose height lays out each line: the first. */
  lineFace: Face | null;
}

/** Each letter's number in its face, and the face's, for a run of text in
 *  one face. */
export interface Run {
  face: Face;
  glyphs: number[];
}

/** `line` split where its face changes. */
export function runsOf(line: string, letters: Map<string, Face>): Run[] {
  const runs: Run[] = [];
  for (const letter of lettersOf(line)) {
    const face = letters.get(letter);
    if (!face) continue;
    const glyph = face.font.encodeCharacter(letter.codePointAt(0)!);
    const last = runs.at(-1);
    if (last && last.face === face) last.glyphs.push(glyph);
    else runs.push({ face, glyphs: [glyph] });
  }
  return runs;
}

export const hex4 = (n: number) => n.toString(16).padStart(4, '0');

/**
 * Gives every face the job's text uses to the file, holding only the
 * letters it writes.
 */
function addFaces(
  engine: Engine,
  pdf: PdfDocument,
  things: readonly Placed[],
  shared: Shared,
) {
  const used = new Map<Face, Set<number>>();
  for (const thing of things) {
    if (thing.kind !== 'text') continue;
    for (const line of textLines(thing.text)) {
      for (const run of runsOf(line, shared.letters)) {
        const glyphs = used.get(run.face) ?? new Set<number>();
        for (const glyph of run.glyphs) glyphs.add(glyph);
        used.set(run.face, glyphs);
      }
    }
  }
  for (const [face, glyphs] of used) {
    // A copy of its own, as the engine can't use bytes that move.
    const bytes = trueType(face.decoded, glyphs).slice();
    const font = new engine.Font('NotoSans', bytes);
    shared.fonts.set(face.index, pdf.addFont(font));
  }
}

/** A name for a resource that `taken` doesn't have yet. */
export function freeName(taken: Set<string>, start: string): string {
  let n = 1;
  while (taken.has(`${start}${n}`)) n++;
  const name = `${start}${n}`;
  taken.add(name);
  return name;
}

/**
 * The page's resources as a dictionary of its own, with its own lists of
 * pictures and fonts, so what is added for this page is never added to
 * another that shared them, or to the page tree they came from.
 */
export function ownResources(
  pdf: PdfDocument,
  page: PdfObject,
): {
  resources: PdfObject;
  pictures: PdfObject;
  fonts: PdfObject;
  taken: Set<string>;
} {
  const copyOf = (from: PdfObject): PdfObject => {
    const copy = pdf.newDictionary();
    const source = from.isIndirect() ? from.resolve() : from;
    if (source.isDictionary()) {
      source.forEach((value, key) => copy.put(key, value));
    }
    return copy;
  };
  const resources = copyOf(page.getInheritable('Resources'));
  const pictures = copyOf(resources.get('XObject'));
  const fonts = copyOf(resources.get('Font'));
  resources.put('XObject', pictures);
  resources.put('Font', fonts);
  page.put('Resources', resources);
  const taken = new Set<string>();
  pictures.forEach((_, key) => taken.add(String(key)));
  fonts.forEach((_, key) => taken.add(String(key)));
  return { resources, pictures, fonts, taken };
}

/** Puts `drawing` after what the page drew, which is closed off first so
 *  nothing it left changed reaches it. */
export function addToContents(
  pdf: PdfDocument,
  page: PdfObject,
  drawing: string,
) {
  const before = pdf.addStream('q\n', {});
  const after = pdf.addStream(`\nQ\n${drawing}\n`, {});
  const contents = page.get('Contents');
  const list = pdf.newArray();
  list.push(before);
  const resolved = contents.isIndirect() ? contents.resolve() : contents;
  if (resolved.isArray()) resolved.forEach((part) => list.push(part));
  else if (!contents.isNull()) list.push(contents);
  list.push(after);
  page.put('Contents', list);
}

/** Puts `things`, all on one page, into that page. */
function placeOnPage(
  engine: Engine,
  pdf: PdfDocument,
  page: PdfPage,
  things: readonly Placed[],
  shared: Shared,
) {
  const toPage = seenToPage(page.getTransform() as Matrix, page.getBounds());
  if (!toPage) throw new WorkFailure(CHANGED);
  const object = page.getObject();
  const { pictures, fonts, taken } = ownResources(pdf, object);
  const names = new Map<PdfObject, string>();
  const nameFor = (
    resource: PdfObject,
    list: PdfObject,
    start: string,
  ): string => {
    const known = names.get(resource);
    if (known) return known;
    const name = freeName(taken, start);
    list.put(name, resource);
    names.set(resource, name);
    return name;
  };

  const drawing: string[] = [];
  for (const thing of things) {
    switch (thing.kind) {
      case 'picture': {
        let picture = shared.pictures.get(thing.file);
        if (!picture) {
          const bytes = readPicture(thing.file);
          let image;
          try {
            image = new engine.Image(bytes);
          } catch {
            throw new WorkFailure(PICTURE_BROKEN);
          }
          try {
            picture = pdf.addImage(image);
          } finally {
            image.destroy();
          }
          shared.pictures.set(thing.file, picture);
        }
        const name = nameFor(picture, pictures, 'OflPic');
        drawing.push(
          `q ${matrixText(pictureMatrix(thing.box, toPage))} cm /${name} Do Q`,
        );
        break;
      }
      case 'tick':
      case 'cross':
        drawing.push(shapeContent(thing.kind, thing.box, toPage));
        break;
      case 'text': {
        const face = shared.lineFace;
        if (!face) break;
        const [x, y] = thing.box;
        const size = thing.size;
        const top = firstBaseline(face.ascent, face.descent) * size;
        textLines(thing.text).forEach((line, i) => {
          const runs = runsOf(line, shared.letters);
          if (runs.length === 0) return;
          const baseline = y + top + i * LINE_HEIGHT * size;
          // Text is written upwards from its line, so the line's start
          // is turned over first.
          const at = concat([1, 0, 0, -1, x, baseline], toPage);
          const shown = runs.map(({ face: runFace, glyphs }) => {
            const font = shared.fonts.get(runFace.index)!;
            const name = nameFor(font, fonts, 'OflFont');
            return `/${name} ${num(size)} Tf <${glyphs.map(hex4).join('')}> Tj`;
          });
          drawing.push(
            `q ${matrixText(at)} cm ${textFill(thing.colour)} BT 0 0 Td ${shown.join(' ')} ET Q`,
          );
        });
        break;
      }
    }
  }
  if (drawing.length > 0) addToContents(pdf, object, drawing.join('\n'));
}

/** Each page's size as seen, in order. */
export function pageSizes(pdf: PdfDocument, signal: AbortSignal): Size[] {
  const sizes: Size[] = [];
  const count = pdf.countPages();
  for (let index = 0; index < count; index++) {
    if (index % 100 === 0) stopIfCancelled(signal);
    const page = pdf.loadPage(index);
    try {
      sizes.push(sizeOf(page.getBounds()));
    } finally {
      page.destroy();
    }
  }
  return sizes;
}

export const runPlace: JobWork<'place'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  try {
    stopIfCancelled(signal);
    const engine = await loadEngine();
    // The letters are chosen before the PDF is opened, so a letter no
    // face has is said at once, and nothing is read or written for it.
    const faces = new Faces(engine);
    const letters = await faces.choose(
      job.things.flatMap((thing) =>
        thing.kind === 'text' ? textLines(thing.text).flatMap(lettersOf) : [],
      ),
    );
    const shared: Shared = {
      pictures: new Map(),
      fonts: new Map(),
      letters,
      lineFace: letters.size > 0 ? await faces.face(0) : null,
    };
    const pdf = await openWhole(job.input, password);
    const file = path.join(dir, RESULT);
    try {
      const count = pdf.countPages();
      if (job.things.some((thing) => thing.page >= count)) {
        throw new WorkFailure(CHANGED);
      }
      const sizes = pageSizes(pdf, signal);
      const filled = fillFields(pdf, job.fields, signal);
      progress(10);
      addFaces(engine, pdf, job.things, shared);
      const byPage = new Map<number, Placed[]>();
      for (const thing of job.things) {
        const list = byPage.get(thing.page) ?? [];
        list.push(thing);
        byPage.set(thing.page, list);
      }
      let done = 0;
      for (const [index, things] of byPage) {
        stopIfCancelled(signal);
        const page = pdf.loadPage(index) as PdfPage;
        try {
          placeOnPage(engine, pdf, page, things, shared);
        } finally {
          page.destroy();
        }
        done++;
        progress(10 + Math.round((done / byPage.size) * 60));
      }
      if (job.flatten) {
        stopIfCancelled(signal);
        pdf.bake(true, true);
      }
      progress(80);
      await writeChecked(
        pdf,
        file,
        async (written) => {
          await verifySaved(written, { sizes, password });
          // Fields drawn into the pages are fields no longer, so only
          // those kept as fields are read back.
          if (!job.flatten) await checkFilledIn(written, password, filled);
        },
        signal,
      );
    } finally {
      pdf.destroy();
    }
    progress(100);
    return { files: [file] };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
