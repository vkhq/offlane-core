// What a PDF's bytes are spent on: its pictures, its fonts, and everything
// else. It is what explains why a PDF of text hardly gets smaller when its
// pictures are drawn again: there are none to speak of.
//
// Bytes are counted as they are kept in the file, packed, so they can be
// set against the file's own size.
//
// No Electron import, so tests load it under plain Node.
import { type PdfWeight, weightOf } from '../../../shared/pdf/compress';
import type { EngineDocument } from './engine';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;

// Objects are read through their references, never `resolve()`d: in this
// build of the engine, a stream's object taken out that way loses its
// bytes when the file is next saved with unused objects left out. Asking a
// reference what it holds reads the object it names all the same.

/** The name `object` holds, or nothing. */
export function nameOf(object: PdfObject): string {
  return object.isName() ? object.asName() : '';
}

/** The bytes a stream's dictionary says it holds, as kept in the file. A
 *  length that isn't a sensible number counts as nothing. */
export function streamBytes(dict: PdfObject): number {
  const length = dict.get('Length');
  if (!length.isNumber()) return 0;
  const bytes = length.asNumber();
  return Number.isFinite(bytes) && bytes > 0 ? Math.floor(bytes) : 0;
}

/** Where a font's own file may be, in its descriptor. */
const FONT_FILES = ['FontFile', 'FontFile2', 'FontFile3'];

/**
 * Each object of `pdf` in turn, by number, as a reference to a dictionary,
 * with whether it holds a stream. One that can't be read, or isn't a
 * dictionary, is passed over: a damaged object weighs what the rest of the
 * file says.
 */
export function eachDictionary(
  pdf: PdfDocument,
  take: (number: number, dict: PdfObject, stream: boolean) => void,
) {
  const count = pdf.countObjects();
  for (let number = 1; number < count; number++) {
    let ref: PdfObject;
    let stream: boolean;
    try {
      ref = pdf.newIndirect(number);
      if (!ref.isDictionary()) continue;
      stream = ref.isStream();
    } catch {
      continue;
    }
    take(number, ref, stream);
  }
}

/** What the bytes of `pdf`, a file of `total` bytes, are spent on. */
export function weighPdf(pdf: PdfDocument, total: number): PdfWeight {
  let pictures = 0;
  let fonts = 0;
  // A font's file may be named by more than one descriptor; it is in the
  // file once, so it is counted once.
  const fontFiles = new Set<number>();
  eachDictionary(pdf, (_number, dict, stream) => {
    if (stream) {
      if (nameOf(dict.get('Subtype')) === 'Image') {
        pictures += streamBytes(dict);
      }
      return;
    }
    if (nameOf(dict.get('Type')) !== 'FontDescriptor') return;
    for (const key of FONT_FILES) {
      const file = dict.get(key);
      if (!file.isIndirect()) continue;
      const number = file.asIndirect();
      if (fontFiles.has(number)) continue;
      fontFiles.add(number);
      fonts += streamBytes(file);
    }
  });
  return weightOf(total, pictures, fonts);
}
