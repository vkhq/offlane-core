// SPDX-License-Identifier: GPL-3.0-or-later
// Saves a copy of a PDF with page numbers, or a watermark, on its pages.
//
// Each page is laid out here from a few settings (see shared/pdf/stamp.ts),
// as only here are each page's size and the width of its text in the face
// it is written in known: a number at the right edge ends at the margin
// however wide it is, and a watermark spans the share of the page asked
// for whatever its words.
//
// What is added is written into each page's own content after what the
// page drew, closed off from it, as Sign's things are (see place.ts), in
// the same Noto Sans. A watermark is drawn see-through, through a graphics
// state of its own on that page, and turned about its middle.
//
// No Electron import, so tests load it under plain Node.
import path from 'node:path';

import {
  type Stamp,
  type Watermark,
  middleBox,
  numbersOf,
  spotBox,
  turnAbout,
  watermarkSize,
  watermarked,
} from '../../../shared/pdf/stamp';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { type Face, Faces, trueType } from './fonts';
import {
  LINE_HEIGHT,
  type Matrix,
  PICTURE_BROKEN,
  addToContents,
  concat,
  firstBaseline,
  freeName,
  hex4,
  matrixText,
  num,
  ownResources,
  readPicture,
  runsOf,
  seenToPage,
} from './place';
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
export { PICTURE_BROKEN } from './place';

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'stamped.pdf';

/** Said when a watermark's words have nothing in them to write. */
export const NOTHING_TO_WRITE =
  'The watermark has no words to write. Type some, then save.';

/** What the job's text is written with: each letter's face, the faces
 *  put into the file, and the face that lays out a line. */
interface Writing {
  letters: Map<string, Face>;
  fonts: Map<number, PdfObject>;
  lineFace: Face;
}

/** How wide `line` is at a size of one point, in the faces it is written
 *  in. */
export function lineWidth(line: string, letters: Map<string, Face>): number {
  let width = 0;
  for (const run of runsOf(line, letters)) {
    for (const glyph of run.glyphs) width += run.face.font.advanceGlyph(glyph);
  }
  return width;
}

/** Gives each face the job writes with to the file, holding only the
 *  letters it writes. */
async function writingFor(
  engine: Engine,
  pdf: PdfDocument,
  texts: Iterable<string>,
): Promise<Writing | null> {
  const lines = [...new Set(texts)];
  const faces = new Faces(engine);
  const letters = await faces.choose(lines.flatMap((line) => [...line]));
  if (letters.size === 0) return null;
  const used = new Map<Face, Set<number>>();
  for (const line of lines) {
    for (const run of runsOf(line, letters)) {
      const glyphs = used.get(run.face) ?? new Set<number>();
      for (const glyph of run.glyphs) glyphs.add(glyph);
      used.set(run.face, glyphs);
    }
  }
  const fonts = new Map<number, PdfObject>();
  for (const [face, glyphs] of used) {
    // A copy of its own, as the engine can't use bytes that move.
    const bytes = trueType(face.decoded, glyphs).slice();
    fonts.set(face.index, pdf.addFont(new engine.Font('NotoSans', bytes)));
  }
  return { letters, fonts, lineFace: await faces.face(0) };
}

/** What one page is given to draw with: names for the fonts, pictures and
 *  graphics states it uses, in resources of its own. */
class PageResources {
  private readonly names = new Map<PdfObject, string>();
  private readonly lists: {
    fonts: PdfObject;
    pictures: PdfObject;
    states: PdfObject;
    taken: Set<string>;
  };

  constructor(pdf: PdfDocument, page: PdfObject) {
    const { resources, fonts, pictures, taken } = ownResources(pdf, page);
    // Graphics states too get a list of their own, as fonts and pictures
    // did, so one added here is never added to a page that shared them.
    const states = pdf.newDictionary();
    const was = resources.get('ExtGState');
    const source = was.isIndirect() ? was.resolve() : was;
    if (source.isDictionary()) {
      source.forEach((value, key) => {
        states.put(key, value);
        taken.add(String(key));
      });
    }
    resources.put('ExtGState', states);
    this.lists = { fonts, pictures, states, taken };
  }

  private name(resource: PdfObject, list: PdfObject, start: string): string {
    const known = this.names.get(resource);
    if (known) return known;
    const name = freeName(this.lists.taken, start);
    list.put(name, resource);
    this.names.set(resource, name);
    return name;
  }

  font = (font: PdfObject) => this.name(font, this.lists.fonts, 'OflFont');
  picture = (picture: PdfObject) =>
    this.name(picture, this.lists.pictures, 'OflPic');
  state = (state: PdfObject) => this.name(state, this.lists.states, 'OflGs');
}

/** One line of text, drawn from its box's top left with `at` (points as
 *  seen, the line's start turned over) taking it to the page. */
function lineDrawing(
  line: string,
  size: number,
  writing: Writing,
  names: PageResources,
  at: Matrix,
): string {
  const shown = runsOf(line, writing.letters).map(({ face, glyphs }) => {
    const name = names.font(writing.fonts.get(face.index)!);
    return `/${name} ${num(size)} Tf <${glyphs.map(hex4).join('')}> Tj`;
  });
  return `q ${matrixText(at)} cm 0 g BT 0 0 Td ${shown.join(' ')} ET Q`;
}

/** Where a line's start is, as seen, with the line turned over so text
 *  written upwards from it reads the right way up. */
function lineStart(x: number, top: number, size: number, face: Face): Matrix {
  const baseline = top + firstBaseline(face.ascent, face.descent) * size;
  return [1, 0, 0, -1, x, baseline];
}

/** The page's number, at its place. */
function numberDrawing(
  text: string,
  stamp: Extract<Stamp, { kind: 'numbers' }>,
  seen: Size,
  writing: Writing,
  names: PageResources,
  toPage: Matrix,
): string {
  const { size } = stamp;
  const width = lineWidth(text, writing.letters) * size;
  // Its box is as wide as the number, so it sits as its place says.
  const box = spotBox(stamp.spot, seen, width, size * LINE_HEIGHT);
  const start = lineStart(box[0], box[1], size, writing.lineFace);
  return lineDrawing(text, size, writing, names, concat(start, toPage));
}

/** What a picture watermark is drawn with: its picture, put into the file
 *  once, and its shape. */
interface Picture {
  object: PdfObject;
  aspect: number;
}

/** The watermark, turned about the page's middle, see-through. */
function watermarkDrawing(
  stamp: Watermark,
  seen: Size,
  mark: { writing: Writing; width: number } | { picture: Picture },
  state: string,
  names: PageResources,
  toPage: Matrix,
): string {
  const aspect =
    'picture' in mark ? mark.picture.aspect : mark.width / LINE_HEIGHT;
  const [width, height] = watermarkSize(seen, aspect, stamp.angle, stamp.share);
  const box = middleBox(seen, width, height);
  const turn = turnAbout(box, stamp.angle);
  if ('picture' in mark) {
    const name = names.picture(mark.picture.object);
    const fill: Matrix = [width, 0, 0, -height, box[0], box[1] + height];
    return `q /${state} gs ${matrixText(concat(concat(fill, turn), toPage))} cm /${name} Do Q`;
  }
  const size = height / LINE_HEIGHT;
  const start = lineStart(box[0], box[1], size, mark.writing.lineFace);
  const at = concat(concat(start, turn), toPage);
  return `q /${state} gs ${lineDrawing(stamp.text, size, mark.writing, names, at)} Q`;
}

/** Each page's size as seen, in order. */
function pageSizes(pdf: PdfDocument, signal: AbortSignal): Size[] {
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

/** The picture of a watermark, put into the file. */
function addPicture(engine: Engine, pdf: PdfDocument, file: string): Picture {
  const bytes = readPicture(file);
  let image;
  try {
    image = new engine.Image(bytes);
  } catch {
    throw new WorkFailure(PICTURE_BROKEN);
  }
  try {
    const [width, height] = [image.getWidth(), image.getHeight()];
    if (!(width > 0 && height > 0)) throw new WorkFailure(PICTURE_BROKEN);
    return { object: pdf.addImage(image), aspect: width / height };
  } finally {
    image.destroy();
  }
}

/** A graphics state that draws at `opacity`. */
function seeThrough(pdf: PdfDocument, opacity: number): PdfObject {
  const state = pdf.newDictionary();
  state.put('Type', pdf.newName('ExtGState'));
  state.put('ca', pdf.newReal(opacity));
  state.put('CA', pdf.newReal(opacity));
  return pdf.addObject(state);
}

export const runStamp: JobWork<'stamp'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  const { stamp } = job;
  try {
    stopIfCancelled(signal);
    const engine = await loadEngine();
    const pdf = await openWhole(job.input, password);
    const file = path.join(dir, RESULT);
    try {
      const count = pdf.countPages();
      const sizes = pageSizes(pdf, signal);
      const drawings = new Map<
        number,
        (names: PageResources, toPage: Matrix) => string
      >();
      progress(10);

      if (stamp.kind === 'numbers') {
        const texts = numbersOf(stamp, count);
        const writing = await writingFor(
          engine,
          pdf,
          texts.filter((text): text is string => text !== null),
        );
        texts.forEach((text, index) => {
          if (text === null || !writing) return;
          drawings.set(index, (names, toPage) =>
            numberDrawing(text, stamp, sizes[index], writing, names, toPage),
          );
        });
      } else {
        if (stamp.pages?.some((page) => page >= count)) {
          throw new WorkFailure(CHANGED);
        }
        let mark: { writing: Writing; width: number } | { picture: Picture };
        if (job.picture !== undefined) {
          mark = { picture: addPicture(engine, pdf, job.picture) };
        } else {
          const writing = await writingFor(engine, pdf, [stamp.text]);
          const width = writing ? lineWidth(stamp.text, writing.letters) : 0;
          if (!writing || !(width > 0)) {
            throw new WorkFailure(NOTHING_TO_WRITE);
          }
          mark = { writing, width };
        }
        const state = seeThrough(pdf, stamp.opacity);
        for (let index = 0; index < count; index++) {
          if (!watermarked(stamp, index)) continue;
          drawings.set(index, (names, toPage) =>
            watermarkDrawing(
              stamp,
              sizes[index],
              mark,
              names.state(state),
              names,
              toPage,
            ),
          );
        }
      }

      let done = 0;
      for (const [index, draw] of drawings) {
        if (done % 50 === 0) stopIfCancelled(signal);
        const page = pdf.loadPage(index) as PdfPage;
        try {
          const toPage = seenToPage(
            page.getTransform() as Matrix,
            page.getBounds(),
          );
          if (!toPage) throw new WorkFailure(CHANGED);
          const object = page.getObject();
          addToContents(
            pdf,
            object,
            draw(new PageResources(pdf, object), toPage),
          );
        } finally {
          page.destroy();
        }
        done++;
        if (done % 50 === 0) {
          progress(10 + Math.round((done / drawings.size) * 70));
        }
      }
      progress(80);
      await writeChecked(
        pdf,
        file,
        (written) => verifySaved(written, { sizes, password }),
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
