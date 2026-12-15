// SPDX-License-Identifier: GPL-3.0-or-later
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  LIMITS_STAYED,
  MAX_DOCUMENT_CHARS,
  NOT_OWNER,
  PAGES_COPY_LIMITED,
  OFFICE_CONVERT,
  type HandlerContext,
  capText,
  cleanName,
  cutNote,
  defineHandler,
  epubDocument,
  htmlDocument,
  isPdfToOfficeFormat,
  joinPages,
  layoutText,
  pagesToRecognize,
  pdfFound,
  pdfJobs,
  pdfLines,
  pdfPassword,
  pdfText,
  pdfToOffice,
  pdfToPdfa,
  plainFileError,
  runSheets,
  workFolderPrefix,
  writeOutput,
} from '../../backend';
import type { OptionValues } from '../../options';
import {
  FORMATS,
  type PdfFormat,
  TEXT_FORMATS,
  isPdfFormat,
  options,
} from './options';

/** Said of a document made from a PDF: its words flow again. */
export const PAGE_BREAKS = 'Pages may break in other places than in the PDF.';

/** Said of a spreadsheet made from a PDF. */
export const TABLES_NEED_LINES =
  'Only tables with lines drawn around their cells come out as tables.';

/** Said of a document made of the PDF's text alone. */
export const TEXT_ONLY =
  'Only the PDF’s text was kept: pictures, and where things sat on its pages, were left out.';

/** Said when the converter doesn't say the PDF/A level it made. */
export const PDFA_UNKNOWN =
  'The copy doesn’t say which PDF/A level it meets, so check it before you rely on it.';

/** The PDF/A level copies are made at: the one most archives ask for. */
const PDFA_LEVEL = '2b';

/** What an archival copy is called: "Lease-pdfa.pdf". */
export const PDFA_SUFFIX = '-pdfa';

/** Said when the Format isn't one it makes. */
export const UNKNOWN_FORMAT = 'Offlane can’t make PDFs into that format.';

/** Said of a file that isn't a PDF. */
export const NOT_PDF = 'Convert PDF takes only PDFs.';

/** Said when the PDF worker gives back something other than one copy. */
const CONFUSED = 'Something went wrong while converting this PDF.';

/** Said of a PDF whose pages are all pictures with no text. */
export const scannedWords = (name: string) =>
  `${name} is a scan: its pages are pictures with no text, so converting it would give pictures and no words. Make a searchable copy with Extract Text’s Searchable PDF first, then convert that.`;

/** Said of a PDF with some pages that are pictures with no text. */
export function someScanned(count: number, textOnly: boolean): string {
  const one = count === 1;
  const which = one ? '1 page is a picture' : `${count} pages are pictures`;
  const went = textOnly
    ? one
      ? 'it was left out'
      : 'they were left out'
    : one
      ? 'it came out as a picture'
      : 'they came out as pictures';
  return `${which} with no text, so ${went}. Extract Text’s Searchable PDF can give ${one ? 'it' : 'them'} text first.`;
}

/** Said of a PDF with no text and no pictures of any. */
export const noText = (name: string) => `No text was found in ${name}.`;

/** Said when a CSV would hold nothing. */
export const noTable = (name: string) =>
  `No table was found in ${name}, so no CSV was made. ${TABLES_NEED_LINES}`;

/** How a format is made: by the Office document converter, as an
 *  archival copy, as a spreadsheet then as CSV, or from the text alone. */
type Way = 'office' | 'pdfa' | 'csv' | 'text';

const wayOf = (format: PdfFormat): Way =>
  format === 'PDF/A'
    ? 'pdfa'
    : format === 'CSV'
      ? 'csv'
      : TEXT_FORMATS.includes(format)
        ? 'text'
        : 'office';

/** The formats whose words flow onto pages, which may break elsewhere. */
const FLOWING: readonly PdfFormat[] = ['Word', 'RTF', 'OpenDocument Text'];

/** The spreadsheets, whose tables come out only where they have lines. */
const SHEETS: readonly PdfFormat[] = [
  'Excel',
  'CSV',
  'OpenDocument Spreadsheet',
];

/** How much of a run reading the PDF first takes, when the converter does
 *  the rest: the converter says nothing of how far it has got. */
const READING_SHARE = 20;

type Context = HandlerContext<OptionValues<typeof options>>;

/** What reading a PDF found: how many pages have text of their own, how
 *  many are pictures with none, and, if asked for, its text as Markdown. */
type Read = {
  withText: number;
  scanned: number;
  markdown: string;
  cut: boolean;
};

/**
 * Reads every page of the PDF `input` with the core's PDF reader, which
 * says what the PDF tools say of a locked one, and of one that asks not to
 * have its text copied. With `keepText`, its text is laid out as Markdown
 * as it is read, up to what a document may hold.
 */
async function readPdf(
  context: Context,
  input: string,
  password: string,
  keepText: boolean,
  share: number,
): Promise<Read> {
  const facts: { words: number; blank: boolean; scanned?: boolean }[] = [];
  const texts: string[] = [];
  let length = 0;
  await pdfText(
    input,
    password,
    context.signal,
    ({ width, height, text }, page, pages) => {
      facts.push({
        words: text.words.length,
        blank: text.blank,
        scanned: text.scanned,
      });
      // Every page is read for what it is, but text only up to what a
      // document holds.
      if (keepText && length <= MAX_DOCUMENT_CHARS) {
        const own = layoutText(pdfLines(text.words, width, height), {
          format: 'Markdown',
          keepLineBreaks: false,
        });
        texts.push(own);
        length += own.length;
      }
      context.progress(((page + 1) / pages) * share);
      return true;
    },
  );
  const capped = capText(joinPages(texts), MAX_DOCUMENT_CHARS);
  return {
    withText: facts.filter((page) => page.words > 0).length,
    // Pages with no words of their own that aren't blank: scans, or text
    // drawn as shapes, which the converter can only give as pictures.
    scanned: pagesToRecognize(facts).length,
    markdown: capped.text,
    cut: capped.cut || texts.length < facts.length,
  };
}

/**
 * The PDF the converter is to read, in `dir`: `input` itself, or, when it
 * is locked, a copy that opens without its password, made by the PDF
 * worker with the one given. The converter is never given a password.
 *
 * For a PDF that asks not to have its text copied (`limited`), the copy
 * is made whatever else it needs, and only the owner password lifts its
 * limits: given anything less, it is refused as the other formats refuse
 * it.
 */
async function openable(
  context: Context,
  input: string,
  password: string,
  dir: string,
  limited = false,
): Promise<string> {
  if (!password) return input;
  if (!limited) {
    const found = await pdfFound(input, context.signal);
    if (!found || !('locked' in found)) return input;
  }
  let made;
  try {
    made = await pdfJobs().run(
      { kind: 'unlock', input },
      {
        dir,
        signal: context.signal,
        secrets: { open: [password] },
      },
    );
  } catch (error) {
    // Not the owner password: the limits stay, so the PDF stays refused.
    if (limited && error instanceof Error && error.message === NOT_OWNER) {
      throw new Error(PAGES_COPY_LIMITED);
    }
    throw error;
  }
  // A locked PDF opened with its own password keeps its limits.
  if (limited && made.note?.includes(LIMITS_STAYED)) {
    throw new Error(PAGES_COPY_LIMITED);
  }
  const { files } = made;
  const [copy] = files;
  if (files.length !== 1 || path.dirname(copy) !== dir) {
    throw new Error(CONFUSED);
  }
  return copy;
}

/** Whether a CSV holds nothing but separators and quotes. */
const emptyCsv = (text: string) => !/[^,"\s]/.test(text);

/**
 * Makes the PDF into CSV: an Excel workbook by the converter, in a folder
 * of the run's own beside where the results go, then a CSV of each sheet
 * by the spreadsheet worker, as Convert Spreadsheet makes them, named
 * after the PDF. CSV that would hold nothing is said, and not kept.
 */
async function toCsv(
  context: Context,
  input: string,
  password: string,
  name: string,
): Promise<void> {
  // The work goes beside the results. The name asked for only says where
  // that is.
  const probe = context.outputPath('', 'csv');
  context.unusedPath?.(probe);
  let work: string;
  try {
    work = await mkdtemp(path.join(path.dirname(probe), workFolderPrefix));
  } catch (error) {
    throw plainFileError(error);
  }
  try {
    const source = await openable(context, input, password, work);
    // Named after the PDF, as the spreadsheet's results are named after it.
    const stem = cleanName(path.basename(name, path.extname(name)), 'Table');
    const book = path.join(work, `${stem}.xlsx`);
    await pdfToOffice(source, book, 'xlsx', { signal: context.signal });
    const placed = await runSheets(
      // What the spreadsheet worker says of a workbook (values only, no
      // macros) isn't so of a PDF, so it isn't kept.
      { ...context, input: book, note: () => {} },
      'CSV',
    );
    const texts = await Promise.all(
      placed.map((file) => readFile(file, 'utf8')),
    );
    // The run fails, so the queue takes away what it placed.
    if (texts.every(emptyCsv)) throw new Error(noTable(name));
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Makes a PDF into another format. Word, Excel, PowerPoint, OpenDocument
 * and RTF are made by the Office document converter in the Documents
 * toolkit, as are archival PDF/A copies and, through Excel, CSV. Markdown,
 * HTML and EPUB, which the converter doesn't make, are made of the PDF's
 * own text, as Extract Text reads it.
 *
 * The PDF is read first with the core's PDF reader: a locked one is said
 * as the PDF tools say it, and one whose pages are pictures with no text
 * (a scan) is refused, with Extract Text's searchable copy offered, as
 * converting it would give pictures and no words. What the person should
 * know of the result (pages that may break elsewhere, tables that need
 * lines, what was left out) is said in its note.
 */
export default defineHandler({
  options,
  // The converter's program, held while it runs; a run of the text alone
  // needs none.
  programs: ({ format }) =>
    isPdfFormat(format) && wayOf(format) !== 'text'
      ? [{ toolkit: 'documents', name: OFFICE_CONVERT }]
      : [],
  async run(context) {
    const { values, signal } = context;
    const format = values.format;
    if (!isPdfFormat(format)) throw new Error(UNKNOWN_FORMAT);
    const input = path.resolve(context.input);
    const name = path.basename(input);
    if (path.extname(name).toLowerCase() !== '.pdf') {
      throw new Error(NOT_PDF);
    }
    const way = wayOf(format);
    const ext = FORMATS[format];
    // The ticket is taken once: the same password opens the file to read
    // it and to unlock a copy for the converter.
    const password = values.password ? pdfPassword(values.password) : '';
    const notes: string[] = [];
    let limited = false;
    context.progress(null);

    if (way === 'pdfa') {
      // An archival copy keeps every page as it is: a scan is as good as
      // any other. Only whether it opens is asked, and, as for every
      // format, whether it allows its text to be copied: one that doesn't
      // is refused unless a password was given, which must then be its
      // owner's (see openable).
      try {
        await pdfText(input, password, signal, () => false);
      } catch (error) {
        const copyLimited =
          error instanceof Error && error.message === PAGES_COPY_LIMITED;
        if (!copyLimited || !password) throw error;
        limited = true;
      }
    } else {
      const read = await readPdf(
        context,
        input,
        password,
        way === 'text',
        way === 'text' ? 90 : READING_SHARE,
      );
      if (signal.aborted) return;
      if (read.withText === 0) {
        throw new Error(read.scanned > 0 ? scannedWords(name) : noText(name));
      }
      if (way === 'text') notes.push(TEXT_ONLY);
      // A CSV holds only text, as the text formats do: a page with none
      // can't come out in it as a picture.
      if (read.scanned > 0)
        notes.push(someScanned(read.scanned, way === 'text' || way === 'csv'));
      if (FLOWING.includes(format)) notes.push(PAGE_BREAKS);
      if (SHEETS.includes(format)) notes.push(TABLES_NEED_LINES);
      if (way === 'text' && read.cut) notes.push(cutNote(MAX_DOCUMENT_CHARS));

      if (way === 'text') {
        const stem = path.basename(name, path.extname(name));
        const made =
          format === 'Markdown'
            ? read.markdown
            : format === 'HTML'
              ? htmlDocument(read.markdown, stem)
              : epubDocument(read.markdown, stem, new Date());
        await writeOutput(context, '', ext, async (dir) => {
          const file = path.join(dir, `converted.${ext}`);
          // A new file only: never one that is there.
          await writeFile(file, made, { flag: 'wx' });
          return { file, ext };
        });
        context.note(notes.join(' '));
        return;
      }
    }

    if (signal.aborted) return;
    // From here the converter works, and says nothing of how far it is.
    context.progress(null);
    if (way === 'csv') {
      await toCsv(context, input, password, name);
    } else {
      await writeOutput(
        context,
        way === 'pdfa' ? PDFA_SUFFIX : '',
        ext,
        async (dir) => {
          const source = await openable(context, input, password, dir, limited);
          // A name of the converter's own, beside nothing else: the queue
          // names the result after the PDF.
          const file = path.join(dir, `converted.${ext}`);
          if (way === 'pdfa') {
            const { level } = await pdfToPdfa(source, file, PDFA_LEVEL, {
              signal,
            });
            notes.push(level ? `Saved as PDF/A-${level}.` : PDFA_UNKNOWN);
          } else {
            if (!isPdfToOfficeFormat(ext)) throw new Error(UNKNOWN_FORMAT);
            await pdfToOffice(source, file, ext, { signal });
          }
          return { file, ext };
        },
      );
    }
    if (notes.length > 0) context.note(notes.join(' '));
  },
});
