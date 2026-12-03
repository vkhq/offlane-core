// Saves a copy of a PDF with marked places redacted: everything under each
// mark gone for good, not hidden. The text there is taken out of the page,
// the pixels of pictures under it are blanked, lines and shapes wholly under
// it are removed, and a black box is drawn where it was. Notes, links and
// form fields over a marked place are removed with it.
//
// Words are taken whole (see shared/pdf/redact.ts), and each word taken is
// then taken out of every piece of text the file holds off its pages: its
// title and other details, bookmarks, page labels, notes, field values,
// links' addresses and the names of attached files. A link to an address
// that held one is removed, as is an attached file that held one, since
// neither means anything with part of it gone.
//
// The new file is written whole, never as changes added to the old one, so
// no earlier version of a page comes with it. Before it is kept it is
// opened again and read through: every page, every piece of text in it and,
// for a word left nowhere on a page, every stream decompressed. Any word
// found where it should be gone fails the job, and nothing is kept.
//
// No Electron import, so tests load it under plain Node.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Box, RedactMark } from '../../../shared/pdf/jobs';
import {
  MAX_TERM,
  NOT_REDACTED,
  countTerms,
  hasTerm,
  keyOf,
  overlaps,
  redactNote,
  termPattern,
  termsOf,
  underAny,
  withoutSpokenTerms,
  withoutTerms,
  wordsTaken,
} from '../../../shared/pdf/redact';
import {
  type ReadBlock,
  type ReadWord,
  wordsOf,
} from '../../../shared/pdf/text';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import {
  type Engine,
  type EngineDocument,
  loadEngine,
  openPdf,
} from './engine';
import { openWhole } from './room';
import { CHANGED } from './source';
import { type Size, sizeOf, verifySaved } from './verify';
import {
  isOutOfMemory,
  stopIfCancelled,
  tooBigInstead,
  writeChecked,
} from './write';
import { decodeWindows1252 } from '../../../shared/text/windows1252';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;
type PdfPage = InstanceType<Engine['PDFPage']>;
type PdfAnnotation = ReturnType<PdfPage['getAnnotations']>[number];

export { CHANGED, GONE, LOCKED, UNREADABLE } from './source';

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'redacted.pdf';

/** How deep the walk through one object's dictionaries and lists goes: far
 *  past any a real file has, and short of running out of stack. */
const MAX_DEPTH = 200;

// Reading a page.

/** What is read from one page: its words, and every character with its
 *  box, none left out. Places are on the page as it is seen. */
interface ReadPage {
  words: ReadWord[];
  chars: { c: string; box: Box }[];
}

/** The box around a character's outline, given as four corners, on the
 *  page as seen from its top left corner. */
function boxOf(quad: readonly number[], x0: number, y0: number): Box {
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return [left - x0, top - y0, Math.max(...xs) - left, Math.max(...ys) - top];
}

/**
 * Reads a page as it is shown, with its notes and form fields drawn on it,
 * so text that only an annotation draws is read too.
 */
function readPage(page: PdfPage): ReadPage {
  const [x0, y0] = page.getBounds();
  const blocks: ReadBlock[] = [];
  const chars: ReadPage['chars'] = [];
  const list = page.toDisplayList(true);
  try {
    const text = list.toStructuredText('preserve-whitespace');
    try {
      let block: ReadBlock | null = null;
      let line: ReadBlock[number] | null = null;
      text.walk({
        beginTextBlock: () => {
          block = [];
          blocks.push(block);
        },
        beginLine: () => {
          line = [];
          block?.push(line);
        },
        onChar: (c, _origin, _font, _size, quad) => {
          const one = { c, box: boxOf(quad, x0, y0) };
          chars.push(one);
          line?.push(one);
        },
        endLine: () => {
          line = null;
        },
        endTextBlock: () => {
          block = null;
        },
      });
    } finally {
      text.destroy();
    }
  } finally {
    list.destroy();
  }
  return { words: wordsOf(blocks), chars };
}

/** The text of `words`, each apart, as the words looked for are counted
 *  in it. */
const textOf = (words: readonly { text: string }[]) =>
  words.map((word) => word.text).join(' ');

// Places on a page.

/** A box on the page as seen, as the engine places it on the page. */
const engineRect = (box: Box, x0: number, y0: number) =>
  [x0 + box[0], y0 + box[1], x0 + box[0] + box[2], y0 + box[1] + box[3]] as [
    number,
    number,
    number,
    number,
  ];

/** The engine's rectangle as a box on the page as seen. */
const seenBox = (rect: readonly number[], x0: number, y0: number): Box => [
  rect[0] - x0,
  rect[1] - y0,
  rect[2] - rect[0],
  rect[3] - rect[1],
];

/** Page `index` of a PDF, which has it. */
const pageAt = (pdf: PdfDocument, index: number) =>
  pdf.loadPage(index) as PdfPage;

/** Each page's size as seen, in order. */
function pageSizes(pdf: PdfDocument, signal: AbortSignal): Size[] {
  const sizes: Size[] = [];
  const count = pdf.countPages();
  for (let index = 0; index < count; index++) {
    if (index % 100 === 0) stopIfCancelled(signal);
    const page = pageAt(pdf, index);
    try {
      sizes.push(sizeOf(page.getBounds()));
    } finally {
      page.destroy();
    }
  }
  return sizes;
}

/** The number an annotation's object has in the file, or null. */
function numberOf(annotation: PdfAnnotation): number | null {
  const object = annotation.getObject();
  return object.isIndirect() ? object.asIndirect() : null;
}

/**
 * Removes every note, link and form field over `areas`, and the pop-up a
 * removed note opens. Each would otherwise be drawn over the black box, or
 * keep what was under it in words of its own.
 */
function removeAnnotationsOver(page: PdfPage, areas: readonly Box[]) {
  const [x0, y0] = page.getBounds();
  const annotations = page.getAnnotations();
  const byNumber = new Map<number, PdfAnnotation>();
  for (const annotation of annotations) {
    const number = numberOf(annotation);
    if (number !== null) byNumber.set(number, annotation);
  }
  const removed = new Set<PdfAnnotation>();
  for (const annotation of [...annotations, ...page.getWidgets()]) {
    // A pop-up only shows its note's words; it goes with its note.
    if (annotation.getType() === 'Popup') continue;
    if (!underAny([seenBox(annotation.getBounds(), x0, y0)], areas)) continue;
    removed.add(annotation);
    const popup = annotation.getObject().get('Popup');
    if (popup.isIndirect()) {
      const opens = byNumber.get(popup.asIndirect());
      if (opens) removed.add(opens);
    }
  }
  for (const annotation of removed) page.deleteAnnotation(annotation);
  for (const link of page.getLinks()) {
    if (underAny([seenBox(link.getBounds(), x0, y0)], areas)) {
      page.deleteLink(link);
    }
  }
}

/** Blanks out everything under `areas` on a page, for good. */
function redactAreas(page: PdfPage, areas: readonly Box[], engine: Engine) {
  if (areas.length === 0) return;
  const [x0, y0] = page.getBounds();
  for (const area of areas) {
    page.createAnnotation('Redact').setRect(engineRect(area, x0, y0));
  }
  page.applyRedactions(
    true,
    // Only the pixels under a box, so the rest of a scan is kept.
    engine.PDFPage.REDACT_IMAGE_PIXELS,
    // Only lines and shapes wholly under a box: one that only passes
    // under it, as a table's ruling does, is covered by the box.
    engine.PDFPage.REDACT_LINE_ART_REMOVE_IF_COVERED,
    engine.PDFPage.REDACT_TEXT_REMOVE,
  );
}

/**
 * Takes the words `pattern` finds out of what a page's drawing gives in
 * place of its letters: redacting the letters leaves those words in it.
 */
function cleanSpoken(page: PdfPage, pattern: RegExp) {
  const contents = page.getObject().get('Contents');
  const streams: PdfObject[] = [];
  if (contents.isArray()) contents.forEach((part) => streams.push(part));
  else streams.push(contents);
  for (const stream of streams) {
    if (!stream.isStream()) continue;
    const bytes = streamBytes(stream);
    if (!bytes) continue;
    const clean = withoutSpokenTerms(binaryOf(bytes), pattern);
    if (clean !== null) stream.writeStream(bytesOfBinary(clean));
  }
}

// Text off the pages.

/** How much of a large stream is read as text at a time, so a big attached
 *  file never becomes several strings as big as itself. */
const CHUNK = 4 * 1024 * 1024;
/** How far each piece reaches into the next, so a word across the line
 *  between two is still read whole: the longest word, four bytes a
 *  letter. */
const OVERLAP = (MAX_TERM + 2) * 4;

/** Bytes as text, one character a byte, and back: exactly, as the
 *  decoder named "latin1" is not. */
function binaryOf(bytes: Uint8Array): string {
  let text = '';
  for (let i = 0; i < bytes.length; i += 8_192) {
    text += String.fromCharCode(...bytes.subarray(i, i + 8_192));
  }
  return text;
}
const bytesOfBinary = (text: string) =>
  Uint8Array.from(text, (c) => c.charCodeAt(0));

/** Every piece of text some bytes might hold, as each common way of
 *  writing text would read them. */
function readingsOf(bytes: Uint8Array): string[] {
  return [
    binaryOf(bytes),
    decodeWindows1252(bytes),
    new TextDecoder('utf-8').decode(bytes),
    new TextDecoder('utf-16be').decode(bytes),
    new TextDecoder('utf-16be').decode(bytes.subarray(1)),
    new TextDecoder('utf-16le').decode(bytes),
  ];
}

/** Whether `pattern` finds a word in any reading of `bytes`, read a piece
 *  at a time. */
function bytesHold(bytes: Uint8Array, pattern: RegExp): boolean {
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const piece = bytes.subarray(start, start + CHUNK + OVERLAP);
    if (readingsOf(piece).some((text) => hasTerm(text, pattern))) return true;
  }
  return false;
}

/** A stream's bytes, decompressed; null if the engine can't read them. */
function streamBytes(object: PdfObject): Uint8Array | null {
  try {
    const buffer = object.readStream();
    try {
      return buffer.asUint8Array().slice();
    } finally {
      buffer.destroy();
    }
  } catch (error) {
    if (isOutOfMemory(error)) throw error;
    return null;
  }
}

/** Every object in the file by its number, and its trailer. */
function* everyObject(pdf: PdfDocument): Generator<PdfObject> {
  yield pdf.getTrailer();
  const count = pdf.countObjects();
  for (let number = 1; number < count; number++) {
    yield pdf.newIndirect(number);
  }
}

/** What a walk through a file's text does with each piece. */
type OnText = (text: string) => string | null;

/**
 * Walks `object` and every dictionary and list directly in it, giving each
 * piece of text to `onText`, and putting back what it gives if that isn't
 * null. Objects it names by number are walked on their own, so none is
 * walked twice. A dictionary's `/Metadata` stream that `dropMetadata` says
 * holds a word is taken out of it.
 */
function walkText(
  pdf: PdfDocument,
  object: PdfObject,
  onText: OnText,
  dropMetadata: (stream: PdfObject) => boolean,
  depth = 0,
) {
  if (depth > MAX_DEPTH) return;
  const changes: [key: string | number, value: PdfObject | null][] = [];
  object.forEach((value, key) => {
    if (key === 'Encrypt') return;
    if (value.isIndirect()) {
      if (key === 'Metadata' && value.isStream() && dropMetadata(value)) {
        changes.push([key, null]);
      }
      return;
    }
    if (value.isString()) {
      const changed = onText(value.asString());
      if (changed !== null) changes.push([key, pdf.newString(changed)]);
    } else if (value.isArray() || value.isDictionary()) {
      walkText(pdf, value, onText, dropMetadata, depth + 1);
    }
  });
  for (const [key, value] of changes) {
    if (value === null) object.delete(key);
    else object.put(key, value);
  }
}

/** Walks the text of every object in the file. */
function walkFile(
  pdf: PdfDocument,
  onText: OnText,
  dropMetadata: (stream: PdfObject) => boolean,
  signal: AbortSignal,
) {
  // The lock's own dictionary holds keys, not words, and is written anew
  // with the file.
  const lock = pdf.getTrailer().get('Encrypt');
  const lockNumber = lock.isIndirect() ? lock.asIndirect() : null;
  let seen = 0;
  for (const object of everyObject(pdf)) {
    if (++seen % 1_000 === 0) stopIfCancelled(signal);
    if (object.isIndirect() && object.asIndirect() === lockNumber) continue;
    let resolved: PdfObject;
    try {
      resolved = object.isIndirect() ? object.resolve() : object;
    } catch {
      continue;
    }
    if (resolved.isString()) {
      const changed = onText(resolved.asString());
      if (changed !== null) object.writeObject(pdf.newString(changed));
    } else if (resolved.isArray() || resolved.isDictionary()) {
      walkText(pdf, resolved, onText, dropMetadata);
    }
  }
}

/**
 * Takes every word `pattern` finds out of the file's text off its pages,
 * and removes the links and attached files that held one. Gives how many
 * attached files were removed.
 */
function cleanFile(
  pdf: PdfDocument,
  pattern: RegExp,
  signal: AbortSignal,
): number {
  const count = pdf.countPages();
  for (let index = 0; index < count; index++) {
    if (index % 50 === 0) stopIfCancelled(signal);
    const page = pageAt(pdf, index);
    try {
      cleanPage(page, pattern);
    } finally {
      page.destroy();
    }
  }
  let attachments = 0;
  for (const [name, spec] of Object.entries(pdf.getEmbeddedFiles())) {
    const contents = pdf.getEmbeddedFileContents(spec);
    let held = hasTerm(name, pattern);
    if (!held && contents) {
      try {
        held = bytesHold(contents.asUint8Array(), pattern);
      } finally {
        contents.destroy();
      }
    } else {
      contents?.destroy();
    }
    if (held) {
      pdf.deleteEmbeddedFile(name);
      attachments += 1;
    }
  }
  walkFile(
    pdf,
    (text) => {
      const changed = withoutTerms(text, pattern);
      return changed === text ? null : changed;
    },
    (stream) => {
      const bytes = streamBytes(stream);
      return bytes === null || bytesHold(bytes, pattern);
    },
    signal,
  );
  return attachments;
}

/**
 * Takes the words out of a page's links, notes and fields, through the
 * engine, so what each draws is drawn again without them.
 */
function cleanPage(page: PdfPage, pattern: RegExp) {
  for (const link of page.getLinks()) {
    if (hasTerm(link.getURI(), pattern)) page.deleteLink(link);
  }
  for (const annotation of page.getAnnotations()) {
    const contents = annotation.getContents();
    if (!hasTerm(contents, pattern)) continue;
    annotation.setContents(withoutTerms(contents, pattern));
    annotation.update();
  }
  for (const widget of page.getWidgets()) {
    const value = widget.getValue();
    if (!hasTerm(value, pattern)) continue;
    const clean = withoutTerms(value, pattern);
    const kind = widget.getFieldType();
    if (kind === 'text') widget.setTextValue(clean);
    else if (kind === 'combobox' || kind === 'listbox') {
      try {
        widget.setChoiceValue(clean);
      } catch {
        // A value the field can't take; its text is cleaned with the
        // rest of the file's.
      }
    }
    widget.update();
  }
}

// The check.

/** What the new file is checked for. */
interface Expected {
  /** Each page's marks, by its place. */
  marks: Map<number, Box[]>;
  /** How many of each word looked for each page may still show: those
   *  that weren't marked. */
  kept: Map<string, number>[];
  /** The words looked for; null if none. */
  pattern: RegExp | null;
  /** The words looked for that no page shows any more. */
  gone: RegExp | null;
  password: string;
}

/** Stops with the words for a file that wasn't redacted as it should be. */
function notRedacted(): never {
  throw new WorkFailure(NOT_REDACTED);
}

/**
 * Opens the written file afresh and reads it through: no character is left
 * under a mark, no page shows a word looked for more often than it was
 * left on it, no piece of text in the file holds one, and no stream holds a
 * word that no page shows any more.
 */
export async function checkRedacted(
  file: string,
  expected: Expected,
  signal: AbortSignal,
): Promise<void> {
  const document = await openPdf(await readFile(file));
  try {
    const pdf = document.asPDF();
    if (!pdf) notRedacted();
    if (
      pdf.needsPassword() &&
      pdf.authenticatePassword(expected.password) === 0
    ) {
      notRedacted();
    }
    const count = pdf.countPages();
    if (count !== expected.kept.length) notRedacted();
    for (let index = 0; index < count; index++) {
      if (index % 20 === 0) stopIfCancelled(signal);
      const page = pageAt(pdf, index);
      try {
        const read = readPage(page);
        const marks = expected.marks.get(index) ?? [];
        if (read.chars.some((one) => marks.some((m) => overlaps(one.box, m)))) {
          notRedacted();
        }
        if (expected.pattern) {
          const shown = countTerms(textOf(read.words), expected.pattern);
          const kept = expected.kept[index];
          for (const [key, times] of shown) {
            if (times > (kept.get(key) ?? 0)) notRedacted();
          }
        }
      } finally {
        page.destroy();
      }
    }
    const { pattern, gone } = expected;
    if (!pattern) return;
    walkFile(
      pdf,
      (text) => (hasTerm(text, pattern) ? notRedacted() : null),
      () => false,
      signal,
    );
    checkStreams(pdf, pattern, gone, signal);
  } finally {
    document.destroy();
  }
}

/**
 * Reads every stream in the file, decompressed, for the words looked for:
 * details and attached files for all of them, and every other stream but
 * pictures and fonts for those no page shows any more. A page's drawing
 * names its fonts and steps in short words of its own, so a word still
 * shown on a page is only looked for where nothing is drawn.
 */
function checkStreams(
  pdf: PdfDocument,
  pattern: RegExp,
  gone: RegExp | null,
  signal: AbortSignal,
) {
  const fontFiles = new Set<number>();
  for (const object of everyObject(pdf)) {
    const resolved = object.isIndirect() ? object.resolve() : object;
    if (!resolved.isDictionary()) continue;
    if (resolved.get('Type').toString() !== '/FontDescriptor') continue;
    for (const key of ['FontFile', 'FontFile2', 'FontFile3']) {
      const font = resolved.get(key);
      if (font.isIndirect()) fontFiles.add(font.asIndirect());
    }
  }
  let seen = 0;
  for (const object of everyObject(pdf)) {
    if (++seen % 100 === 0) stopIfCancelled(signal);
    if (!object.isIndirect() || !object.isStream()) continue;
    if (fontFiles.has(object.asIndirect())) continue;
    const dictionary = object.resolve();
    const type = dictionary.get('Type').toString();
    const subtype = dictionary.get('Subtype').toString();
    if (subtype === '/Image') continue;
    const always = type === '/Metadata' || type === '/EmbeddedFile';
    const lookFor = always ? pattern : gone;
    if (!lookFor) continue;
    const bytes = streamBytes(object);
    if (bytes && bytesHold(bytes, lookFor)) notRedacted();
  }
}

// The job.

/** Marks by the page they are on. */
function marksByPage(marks: readonly RedactMark[]): Map<number, Box[]> {
  const byPage = new Map<number, Box[]>();
  for (const mark of marks) {
    const list = byPage.get(mark.page) ?? [];
    list.push(mark.box);
    byPage.set(mark.page, list);
  }
  return byPage;
}

export const runRedact: JobWork<'redact'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  try {
    stopIfCancelled(signal);
    const engine = await loadEngine();
    const pdf = await openWhole(job.input, password);
    const file = path.join(dir, RESULT);
    let attachments = 0;
    try {
      const count = pdf.countPages();
      if (job.marks.some((mark) => mark.page >= count)) {
        throw new WorkFailure(CHANGED);
      }
      const sizes = pageSizes(pdf, signal);
      const marks = marksByPage(job.marks);

      // What each marked page takes with it: the words under its marks,
      // whole, and the words left beside them.
      const areas = new Map<number, Box[]>();
      const left = new Map<number, ReadWord[]>();
      const texts: string[] = [];
      for (const [index, boxes] of marks) {
        stopIfCancelled(signal);
        const page = pageAt(pdf, index);
        try {
          const { words, chars } = readPage(page);
          const taken = wordsTaken(words, boxes);
          texts.push(...taken.texts);
          // Every character a mark touches goes whole too, the spaces
          // between words with them: the engine leaves one only a sliver
          // of a box drawn by hand covers, and no character may be left
          // under a mark.
          const touched = chars
            .filter((one) => underAny([one.box], boxes))
            .map((one) => one.box);
          areas.set(index, [
            ...boxes,
            ...taken.words.map((i) => words[i].box),
            ...touched,
          ]);
          const goes = new Set(taken.words);
          left.set(
            index,
            words.filter((_, i) => !goes.has(i)),
          );
        } finally {
          page.destroy();
        }
      }
      const terms = termsOf(texts);
      const pattern = termPattern(terms);
      progress(15);

      // How often each word is shown on each page and isn't marked: what
      // the new file may still show.
      const kept: Map<string, number>[] = [];
      const shownAnywhere = new Map<string, number>();
      for (let index = 0; index < count; index++) {
        if (!pattern) {
          kept.push(new Map());
          continue;
        }
        if (index % 20 === 0) stopIfCancelled(signal);
        let words = left.get(index);
        if (!words) {
          const page = pageAt(pdf, index);
          try {
            words = readPage(page).words;
          } finally {
            page.destroy();
          }
        }
        const counted = countTerms(textOf(words), pattern);
        for (const [key, times] of counted) {
          shownAnywhere.set(key, (shownAnywhere.get(key) ?? 0) + times);
        }
        kept.push(counted);
      }
      progress(35);

      let done = 0;
      for (const [index, boxes] of areas) {
        stopIfCancelled(signal);
        const page = pageAt(pdf, index);
        try {
          removeAnnotationsOver(page, boxes);
          redactAreas(page, boxes, engine);
          if (pattern) cleanSpoken(page, pattern);
        } finally {
          page.destroy();
        }
        done += 1;
        progress(35 + Math.round((done / areas.size) * 30));
      }
      if (pattern) attachments = cleanFile(pdf, pattern, signal);
      progress(75);

      const gone = termPattern(
        terms.filter((term) => !shownAnywhere.get(keyOf(term))),
      );
      await writeChecked(
        pdf,
        file,
        async (written) => {
          await verifySaved(written, { sizes, password });
          await checkRedacted(
            written,
            { marks, kept, pattern, gone, password },
            signal,
          );
        },
        signal,
      );
    } finally {
      pdf.destroy();
    }
    progress(100);
    return { files: [file], note: redactNote(attachments) };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
