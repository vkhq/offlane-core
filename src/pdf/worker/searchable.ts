// Saves a searchable copy of a scanned PDF: the text recognized on each of
// its scanned pages is written into the page, unseen, over where each line
// was read, so it can be selected, copied and searched, while every page
// looks exactly as it did.
//
// The text is in render mode 3, which draws nothing, in one font made for
// the job that has no letters to draw: each letter is a number, and the
// font's ToUnicode map says which letter each stands for (see
// shared/pdf/searchable.ts). The font file in it holds only Noto Sans's
// space, so it is a real, whole font as the standard asks, a few kilobytes
// however much text there is.
//
// Where each line goes is in points on the page as it is seen, from its top
// left corner, placed through the page's own turn and crop as place.ts
// places text, so it lands on its words at every turn. What the page drew
// before is closed off first, so nothing it left changed reaches the text.
//
// No Electron import, so tests load it under plain Node.
import path from 'node:path';

import {
  type SearchPage,
  SEARCH_ADVANCE,
  SEARCH_ASCENT,
  SEARCH_DESCENT,
  codesHex,
  isMark,
  letterAdvance,
  letterCodes,
  placeLine,
  searchLetters,
  toUnicodeMap,
  visualOrder,
} from '../../../shared/pdf/searchable';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Engine, type EngineDocument, loadEngine } from './engine';
import { Faces, trueType } from './fonts';
import {
  type Matrix,
  addToContents,
  concat,
  freeName,
  matrixText,
  num,
  ownResources,
  pageSizes,
  seenToPage,
} from './place';
import { openWhole } from './room';
import { CHANGED } from './source';
import { verifySaved } from './verify';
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
const RESULT = 'searchable.pdf';

/** The font's name in the file. */
const FONT_NAME = 'OfflaneText';

/** A number in the font's own units, a thousandth of an em. */
const units = (share: number) => Math.round(share * 1000);

/** A dictionary of `entries`, each a value the engine already holds. */
function dictionary(
  pdf: PdfDocument,
  entries: Record<string, PdfObject>,
): PdfObject {
  const made = pdf.newDictionary();
  for (const [key, value] of Object.entries(entries)) made.put(key, value);
  return made;
}

/** An array of whole numbers. */
function numbers(pdf: PdfDocument, values: readonly number[]): PdfObject {
  const made = pdf.newArray();
  for (const value of values) made.push(pdf.newInteger(value));
  return made;
}

/**
 * Adds the font the text is written in, for the letters numbered by
 * `codes`, and gives it back. Every number is drawn as Noto Sans's space,
 * half an em wide but a mark's, which takes no room; its ToUnicode map
 * gives each its letter.
 */
async function addTextFont(
  engine: Engine,
  pdf: PdfDocument,
  codes: ReadonlyMap<string, number>,
): Promise<PdfObject> {
  const face = await new Faces(engine).face(0);
  const space = face.font.encodeCharacter(32);
  if (space <= 0) throw new Error('The font has no space.');
  // Only the space keeps its outline (it has none), so the file is small.
  const fontBytes = trueType(face.decoded, [space]).slice();
  const fontFile = pdf.addStream(
    fontBytes,
    dictionary(pdf, { Length1: pdf.newInteger(fontBytes.length) }),
  );

  // Every number, from 0 to the highest used, is drawn as the space.
  const highest = codes.size;
  const toGlyph = new Uint8Array((highest + 1) * 2);
  for (let code = 0; code <= highest; code++) {
    toGlyph[code * 2] = space >> 8;
    toGlyph[code * 2 + 1] = space & 0xff;
  }
  const cidToGid = pdf.addStream(toGlyph, pdf.newDictionary());
  const toUnicode = pdf.addStream(toUnicodeMap(codes), pdf.newDictionary());

  const ascent = units(SEARCH_ASCENT);
  const descent = -units(SEARCH_DESCENT);
  const descriptor = pdf.addObject(
    dictionary(pdf, {
      Type: pdf.newName('FontDescriptor'),
      FontName: pdf.newName(FONT_NAME),
      // Symbolic: its letters are its own, not a standard set's.
      Flags: pdf.newInteger(4),
      FontBBox: numbers(pdf, [0, descent, units(SEARCH_ADVANCE), ascent]),
      ItalicAngle: pdf.newInteger(0),
      Ascent: pdf.newInteger(ascent),
      Descent: pdf.newInteger(descent),
      CapHeight: pdf.newInteger(units(0.7)),
      StemV: pdf.newInteger(80),
      FontFile2: fontFile,
    }),
  );
  const cidFont = pdf.addObject(
    dictionary(pdf, {
      Type: pdf.newName('Font'),
      Subtype: pdf.newName('CIDFontType2'),
      BaseFont: pdf.newName(FONT_NAME),
      CIDSystemInfo: dictionary(pdf, {
        Registry: pdf.newString('Adobe'),
        Ordering: pdf.newString('Identity'),
        Supplement: pdf.newInteger(0),
      }),
      FontDescriptor: descriptor,
      DW: pdf.newInteger(units(SEARCH_ADVANCE)),
      CIDToGIDMap: cidToGid,
    }),
  );
  // Marks sit on the letter before them, so they take no room.
  const widths = pdf.newArray();
  for (const [letter, code] of codes) {
    if (!isMark(letter)) continue;
    widths.push(pdf.newInteger(code));
    widths.push(numbers(pdf, [0]));
  }
  if (widths.length > 0) cidFont.put('W', widths);
  const descendants = pdf.newArray();
  descendants.push(cidFont);
  return pdf.addObject(
    dictionary(pdf, {
      Type: pdf.newName('Font'),
      Subtype: pdf.newName('Type0'),
      BaseFont: pdf.newName(FONT_NAME),
      Encoding: pdf.newName('Identity-H'),
      DescendantFonts: descendants,
      ToUnicode: toUnicode,
    }),
  );
}

/** Writes the lines of `page` into it, unseen, in `font`. */
function writeOnPage(
  pdf: PdfDocument,
  page: PdfPage,
  lines: SearchPage['lines'],
  font: PdfObject,
  codes: ReadonlyMap<string, number>,
) {
  const bounds = page.getBounds();
  const toPage = seenToPage(page.getTransform() as Matrix, bounds);
  if (!toPage) throw new WorkFailure(CHANGED);
  const [x0, y0, x1, y1] = bounds;
  const [width, height] = [x1 - x0, y1 - y0];

  const drawing: string[] = [];
  let name: string | null = null;
  for (const line of lines) {
    const letters = visualOrder(
      searchLetters(line.text).filter((letter) => codes.has(letter)),
    );
    const ems = letters.reduce((sum, letter) => sum + letterAdvance(letter), 0);
    const at = placeLine(line.box, width, height, ems);
    if (!at) continue;
    if (name === null) {
      const { fonts, taken } = ownResources(pdf, page.getObject());
      name = freeName(taken, 'OflText');
      fonts.put(name, font);
    }
    // Text is written upwards from its line, so the line's start is
    // turned over first.
    const start = concat([1, 0, 0, -1, at.x, at.baseline], toPage);
    drawing.push(
      `q ${matrixText(start)} cm BT 3 Tr /${name} ${num(at.size)} Tf ${num(at.stretch)} Tz 0 0 Td <${codesHex(letters, codes)}> Tj ET Q`,
    );
  }
  if (drawing.length > 0) {
    addToContents(pdf, page.getObject(), drawing.join('\n'));
  }
}

export const runSearchable: JobWork<'searchable'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  try {
    stopIfCancelled(signal);
    const engine = await loadEngine();
    const pdf = await openWhole(job.input, password);
    const file = path.join(dir, RESULT);
    try {
      const count = pdf.countPages();
      // A page the file doesn't have means it isn't the file that was read.
      if (job.pages.some(({ page }) => page >= count)) {
        throw new WorkFailure(CHANGED);
      }
      const sizes = pageSizes(pdf, signal);
      const codes = letterCodes(job.pages);
      progress(5);
      if (codes.size > 0) {
        const font = await addTextFont(engine, pdf, codes);
        for (const [done, { page: index, lines }] of job.pages.entries()) {
          stopIfCancelled(signal);
          const page = pdf.loadPage(index) as PdfPage;
          try {
            writeOnPage(pdf, page, lines, font, codes);
          } finally {
            page.destroy();
          }
          progress(5 + Math.round(((done + 1) / job.pages.length) * 75));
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
