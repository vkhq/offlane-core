// SPDX-License-Identifier: GPL-3.0-or-later
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
  countWords,
  cutNote,
  defineHandler,
  documentContent,
  epubDocument,
  htmlDocument,
  isLayerFormat,
  isPdfToOfficeFormat,
  joinLines,
  joinPages,
  type LayerPage,
  type LayerParagraph,
  type LayerPicture,
  layerDocument,
  layoutPages,
  pagesToRecognize,
  pdfFound,
  pdfJobs,
  pdfLines,
  pdfPassword,
  pdfText,
  pdfToOffice,
  pdfToPdfa,
  type PageLines,
  plainFileError,
  shareFound,
  runSheets,
  workFolderPrefix,
  writeOutput,
  writeParagraphs,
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

/** Said when the converter gave back a document with none of the PDF's
 *  text, and one was made of its text instead. */
export const FROM_TEXT_LAYER =
  'The Office document converter gave back no text, so this document was made of the PDF’s own text instead: each page’s text, then a picture of each scanned page.';

/** Said when some pages were searchable scans whose text the converter's
 *  document didn't keep, and the document was made of the text instead. */
export const FROM_SCANS =
  'Some pages were scans with a text layer, so the document was built from their text; their layout isn’t kept.';

/** Said when pictures of some pages couldn't be kept in such a document. */
export function picturesLeftOut(count: number): string {
  return count === 1
    ? 'The picture of 1 page couldn’t be kept, so only its text is there.'
    : `The pictures of ${count} pages couldn’t be kept, so only their text is there.`;
}

/** Said when a spreadsheet would hold nothing. */
export const noSheet = (name: string) =>
  `No table was found in ${name}, so no spreadsheet was made. ${TABLES_NEED_LINES}`;

/** Said when a presentation came back without the PDF's text. */
export const noSlideText = (name: string) =>
  `The Office document converter left out the text of ${name}, so no presentation was made. Convert it to Word or Markdown instead: both keep its text.`;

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

/** How pictures of pages are drawn for a document made of the PDF's text:
 *  clear enough to read on screen and in print, and not too big. */
const PAGE_DPI = 150;
const PAGE_QUALITY = 80;

/** The most the pictures of pages may come to in one such document: more
 *  are left out, and said. */
const MAX_PICTURE_BYTES = 256 * 1024 * 1024;

type Context = HandlerContext<OptionValues<typeof options>>;

/** A page as read, for a document made of the PDF's text: its size in
 *  points, its paragraphs, and whether it is mostly a picture. */
type LayerSource = Omit<LayerPage, 'picture'> & { pictured: boolean };

/** What reading a PDF found: how many pages have text of their own, how
 *  many are pictures with none, and, if asked for, its text as Markdown or
 *  as each page's paragraphs. */
type Read = {
  withText: number;
  scanned: number;
  markdown: string;
  layer: LayerSource[];
  /** The words of the pages that are searchable scans (pictures with
   *  their text over them, unseen), up to `MAX_SCAN_WORDS`. */
  scanWords: string[];
  /** How many times each word is on the other pages, which have text of
   *  their own: those words are in the converter's document for them. */
  otherWords: Map<string, number>;
  cut: boolean;
};

/** The most words of searchable scans kept to look for in what the
 *  converter made: a fair sample of any document. */
const MAX_SCAN_WORDS = 2_000;

/** The share of a searchable scan's words that must be in the converter's
 *  document for it to have kept their text. Its layout may part or join
 *  some words, so not all of them are asked for. */
const KEPT_SHARE = 0.6;

/** What of a PDF's text is kept as it is read: none, its Markdown, or each
 *  page's paragraphs. */
type Keep = 'none' | 'markdown' | 'layer';

/**
 * Reads every page of the PDF `input` with the core's PDF reader, which
 * says what the PDF tools say of a locked one, and of one that asks not to
 * have its text copied. As `keep` asks, its text is laid out as Markdown,
 * or as each page's paragraphs, once every page is read, up to what a
 * document may hold.
 */
async function readPdf(
  context: Context,
  input: string,
  password: string,
  keep: Keep,
  share: number,
): Promise<Read> {
  const facts: { words: number; blank: boolean; scanned?: boolean }[] = [];
  // Each page's lines, kept until every page is read: a heading is found
  // the same way on every page, by the sizes of headings on all of them.
  const pageLines: (PageLines & {
    size: [number, number];
    scanned: boolean;
  })[] = [];
  let kept = 0;
  let layerCut = false;
  const scanWords: string[] = [];
  const otherWords = new Map<string, number>();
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
      // A page that is a picture with words is a searchable scan: its
      // words are the ones a converter may leave out.
      if (text.scanned && keep !== 'markdown') {
        for (const word of text.words) {
          if (scanWords.length >= MAX_SCAN_WORDS) break;
          scanWords.push(word.text);
        }
      } else if (keep !== 'markdown') {
        // The other pages' words are counted, so a scan that shares them
        // isn't taken as kept for words that are there for these pages.
        for (const word of text.words) countWords(otherWords, word.text);
      }
      // Every page is read for what it is, but text only up to what a
      // document holds. For a document of pages, every page is kept, for
      // its picture, past the text's end too.
      const room = length <= MAX_DOCUMENT_CHARS;
      if (keep !== 'none' && (room || keep === 'layer')) {
        const lines = room ? pdfLines(text.words, width, height) : [];
        for (const line of lines) length += line.text.length;
        if (room) kept += 1;
        else if (text.words.length > 0) layerCut = true;
        pageLines.push({
          lines,
          height,
          size: [width, height],
          scanned: Boolean(text.scanned),
        });
      }
      context.progress(((page + 1) / pages) * share);
      return true;
    },
  );
  const laid = keep === 'none' ? [] : layoutPages(pageLines);
  // A searchable scan's text was laid over its picture a line at a time,
  // and its spacing seldom shows where a paragraph ends, so joining its
  // lines can run a page into one paragraph: its lines are kept as the
  // scan has them, a blank line between blocks.
  const texts =
    keep === 'markdown'
      ? laid.map((paragraphs, at) =>
          writeParagraphs(paragraphs, {
            format: 'Markdown',
            keepLineBreaks: pageLines[at].scanned,
          }),
        )
      : [];
  // In a document of pages, a searchable scan's lines are kept, as in
  // Markdown; a heading's are joined, as one line.
  const layer: LayerSource[] =
    keep === 'layer'
      ? laid.map((paragraphs, at) => ({
          size: pageLines[at].size,
          paragraphs: paragraphs.map(({ lines, heading }): LayerParagraph => ({
            text:
              pageLines[at].scanned && !heading
                ? lines.join('\n')
                : joinLines(lines),
            heading,
          })),
          pictured: pageLines[at].scanned,
        }))
      : [];
  const capped = capText(joinPages(texts), MAX_DOCUMENT_CHARS);
  return {
    withText: facts.filter((page) => page.words > 0).length,
    // Pages with no words of their own that aren't blank: scans, or text
    // drawn as shapes, which the converter can only give as pictures.
    scanned: pagesToRecognize(facts).length,
    markdown: capped.text,
    layer,
    scanWords,
    otherWords,
    cut: keep === 'layer' ? layerCut : capped.cut || kept < facts.length,
  };
}

/**
 * Pictures of `pages` (from 0) of the PDF `source`, as they are seen, in
 * a folder of their own in `dir`, read and then deleted; by page. Pages
 * that can't be drawn, or past what a document may hold, are left out.
 * Cancelling throws; any other failure leaves every picture out, as the
 * text is what was asked for.
 */
async function pagePictures(
  context: Context,
  source: string,
  pages: readonly LayerSource[],
  dir: string,
): Promise<Map<number, LayerPicture>> {
  const wanted = pages.flatMap((page, at) => (page.pictured ? [at] : []));
  const pictures = new Map<number, LayerPicture>();
  if (wanted.length === 0) return pictures;
  const folder = await mkdtemp(path.join(dir, 'pages-'));
  try {
    let files: string[];
    try {
      ({ files } = await pdfJobs().run(
        {
          kind: 'pictures',
          input: source,
          pages: wanted,
          format: 'jpeg',
          dpi: PAGE_DPI,
          quality: PAGE_QUALITY,
        },
        { dir: folder, signal: context.signal },
      ));
    } catch (error) {
      if (context.signal.aborted) throw error;
      return pictures;
    }
    let total = 0;
    for (const file of files) {
      // The worker names each after the page, from 1: "Lease-03.jpg".
      const number = /-(\d+)\.jpg$/.exec(path.basename(file))?.[1];
      const page = number ? Number(number) - 1 : -1;
      if (path.dirname(file) !== folder || !pages[page]?.pictured) continue;
      const data = await readFile(file);
      total += data.length;
      if (total > MAX_PICTURE_BYTES) break;
      const [width, height] = pages[page].size;
      const side = (points: number) =>
        Math.max(1, Math.ceil((points * PAGE_DPI) / 72 - 0.001));
      pictures.set(page, { data, pixels: [side(width), side(height)] });
    }
    return pictures;
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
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
    // Each page as read, for a document made of the PDF's text should the
    // converter leave its text out; kept only for the formats that can be.
    let layer: { pages: LayerSource[]; cut: boolean } | null = null;
    // The words of its searchable scans, to look for in what is made.
    let scanWords: string[] = [];
    let otherWords = new Map<string, number>();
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
        way === 'text' ? 'markdown' : isLayerFormat(ext) ? 'layer' : 'none',
        way === 'text' ? 90 : READING_SHARE,
      );
      if (isLayerFormat(ext)) layer = { pages: read.layer, cut: read.cut };
      scanWords = read.scanWords;
      otherWords = read.otherWords;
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
            // The PDF has text, so a document without any has lost it; and
            // one without most of its searchable scans' words has lost
            // theirs (a spreadsheet only keeps tables, so only whether it
            // has anything is asked of one). Such a document is made again
            // of the text, or, where it can't be, refused. One that can't
            // be looked in, or only in part, is left as the converter made
            // it.
            const held = await documentContent(file, ext);
            const empty = held !== null && held.whole && !/\S/.test(held.text);
            const lostScans =
              held !== null &&
              held.whole &&
              !SHEETS.includes(format) &&
              scanWords.length > 0 &&
              shareFound(scanWords, held.text, otherWords) < KEPT_SHARE;
            if (empty || lostScans) {
              if (!layer || !isLayerFormat(ext)) {
                throw new Error(
                  SHEETS.includes(format) ? noSheet(name) : noSlideText(name),
                );
              }
              await rm(file, { force: true });
              const pictures = await pagePictures(
                context,
                source,
                layer.pages,
                dir,
              );
              const pages: LayerPage[] = layer.pages.map((page, at) => ({
                size: page.size,
                paragraphs: page.paragraphs,
                picture: pictures.get(at) ?? null,
              }));
              const stem = path.basename(name, path.extname(name));
              await writeFile(
                file,
                layerDocument(ext, pages, stem, new Date()),
                // A new file only: never one that is there.
                { flag: 'wx' },
              );
              notes.unshift(
                scanWords.length > 0 ? FROM_SCANS : FROM_TEXT_LAYER,
              );
              const left =
                layer.pages.filter((page) => page.pictured).length -
                pictures.size;
              if (left > 0) notes.push(picturesLeftOut(left));
              if (layer.cut) notes.push(cutNote(MAX_DOCUMENT_CHARS));
            }
          }
          return { file, ext };
        },
      );
    }
    if (notes.length > 0) context.note(notes.join(' '));
  },
});
