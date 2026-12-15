// SPDX-License-Identifier: GPL-3.0-or-later
// Makes a PDF of a file Offlane reads with nothing to download: Markdown
// and HTML by way of the printer (print.ts), books, comics and other
// documents by the PDF engine itself. For the tools that make PDFs of
// documents: each writes the PDF into the job's own folder, which the
// caller makes and clears, and says what the person should know about it.
//
// A Markdown or HTML page is first written, with the files it uses from
// beside it, into a folder of its own inside the job's, by a PDF job worker
// (worker/toPage.ts), then printed from there. A book is made into a PDF by
// a job worker alone (worker/fromBook.ts). Either way the file is anyone's,
// so it is read in a worker of its own, never in the core.
//
// No Electron import: the jobs, the printer and the paper are passed in,
// and tests pass fakes.
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type BookFormat, convertKindOf } from '../../shared/pdf/convert';
import { MAX_SAVE_BYTES } from '../../shared/pdf/desk';
import { type PdfJob, isJobPath } from '../../shared/pdf/jobs';
import { cleanName } from '../../shared/pdf/names';
import { appProcesses } from '../appProcesses';
import { CANCELLED, PdfError, type PdfJobResult } from './messages';
import { type PdfJobRunner, pdfJobs } from './pool';
import { type PagePrinter, type Paper, isPaper, pagePrinter } from './print';

/** A PDF made of a file, and what the person should know about it: what
 *  was left out or done without. */
export type ConvertedPdf = { file: string; notes: string[] };

export type ConvertOptions = {
  /** The job's own folder, which the caller made and clears: the PDF is
   *  written here, as is everything on the way to it. */
  dir: string;
  /** Aborted when the job is cancelled. */
  signal: AbortSignal;
  /** How far along it is, from 0 to 100. */
  onProgress?: (percent: number) => void;
  /** The paper the person chose for words that flow (a page, a book's
   *  text); the Mac's own when none was. A comic's pages keep their own
   *  size whatever is chosen. */
  paper?: Paper;
};

/** What making a PDF needs from outside. */
export type ConvertDeps = {
  jobs: () => PdfJobRunner;
  printer: () => Pick<PagePrinter, 'print'>;
  /** The paper a book's words are laid out on, as pages are printed. */
  paper: () => Promise<Paper>;
};

/** The app's own: its PDF workers, its printer and the Mac's paper. */
export const appConvertDeps = (): ConvertDeps => ({
  jobs: pdfJobs,
  printer: pagePrinter,
  paper: () => appProcesses()?.print?.paper() ?? Promise.resolve('A4'),
});

/** Said of a file of a kind that can't be made into a PDF here. */
export const CANT_CONVERT = 'Offlane can’t make a PDF of this kind of file.';
/** Said when the printed PDF is bigger than a PDF tool saves. */
export const PRINTED_TOO_BIG =
  'This would make a PDF over 300 MB, more than Offlane can save in one go.';
/** Said when the PDF couldn't be written in the job's folder. */
const NO_ROOM = 'There isn’t enough free space to save it.';
const NOT_WRITTEN = 'The PDF couldn’t be saved. Try again.';
/** Said when a worker's answer doesn't fit what it was asked. */
const CONFUSED = 'Something went wrong while making the PDF.';

/** The notes a worker sent, one to a line. */
const notesOf = (result: PdfJobResult) =>
  (result.note ?? '')
    .split('\n')
    .map((note) => note.trim())
    .filter((note) => note.length > 0);

/** The one file a job made, or a failure if it made any other number. */
function onlyFile(result: PdfJobResult): string {
  if (result.files.length !== 1) throw new PdfError(CONFUSED);
  return result.files[0];
}

/** Checks a call's paths, and that it isn't cancelled already. */
function checkCall(input: string, { dir, signal }: ConvertOptions) {
  if (!isJobPath(input) || !isJobPath(dir)) throw new PdfError(CANT_CONVERT);
  if (signal.aborted) throw new PdfError(CANCELLED);
}

/** Whether `error` says the disk is full. */
const full = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC';

/**
 * Writes a Markdown or HTML page into a folder of its own in the job's,
 * prints it, and writes the PDF into the job's folder as `input`'s name.
 * The page's folder goes however it ends.
 */
async function printed(
  input: string,
  kind: 'page-from-markdown' | 'page-from-html',
  options: ConvertOptions,
  deps: ConvertDeps,
): Promise<ConvertedPdf> {
  checkCall(input, options);
  const { dir, signal, onProgress } = options;
  let folder: string;
  try {
    folder = await mkdtemp(path.join(dir, 'page-'));
  } catch (error) {
    throw new PdfError(full(error) ? NO_ROOM : NOT_WRITTEN);
  }
  try {
    // Asked for first, so where there is no printer nothing is written.
    const printer = deps.printer();
    const job: PdfJob = { kind, input };
    const result = await deps.jobs().run(job, {
      dir: folder,
      signal,
      onProgress: (percent) => onProgress?.(percent * 0.3),
    });
    const page = onlyFile(result);
    if (path.dirname(page) !== folder) throw new PdfError(CONFUSED);
    onProgress?.(30);
    const pdf = await printer.print({
      folder,
      file: page,
      signal,
      ...(isPaper(options.paper) && { paper: options.paper }),
    });
    if (signal.aborted) throw new PdfError(CANCELLED);
    if (pdf.length > MAX_SAVE_BYTES) throw new PdfError(PRINTED_TOO_BIG);
    const stem = path.basename(input, path.extname(input));
    const file = path.join(dir, `${cleanName(stem, 'Document')}.pdf`);
    try {
      await writeFile(file, pdf, { flag: 'wx', mode: 0o600 });
    } catch (error) {
      throw new PdfError(full(error) ? NO_ROOM : NOT_WRITTEN);
    }
    onProgress?.(100);
    return { file, notes: notesOf(result) };
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * A PDF of the Markdown file `input`, in Offlane's own print style, with
 * the pictures it shows from beside it.
 */
export function markdownToPdf(
  input: string,
  options: ConvertOptions,
  deps: ConvertDeps = appConvertDeps(),
): Promise<ConvertedPdf> {
  return printed(input, 'page-from-markdown', options, deps);
}

/**
 * A PDF of the HTML page `input`, as a browser prints it, with the files it
 * uses from beside it. No script runs and nothing is loaded from the web;
 * the notes say when anything was left out.
 */
export function htmlToPdf(
  input: string,
  options: ConvertOptions,
  deps: ConvertDeps = appConvertDeps(),
): Promise<ConvertedPdf> {
  return printed(input, 'page-from-html', options, deps);
}

/**
 * A PDF of the book, comic or other document `input`, of `format`, with
 * its words laid out on the paper chosen, or else the Mac's. A
 * copy-protected book is refused.
 */
export async function bookToPdf(
  input: string,
  format: BookFormat,
  options: ConvertOptions,
  deps: ConvertDeps = appConvertDeps(),
): Promise<ConvertedPdf> {
  checkCall(input, options);
  const paper = isPaper(options.paper)
    ? options.paper
    : await Promise.resolve()
        .then(() => deps.paper())
        .catch((): Paper => 'A4');
  const job: PdfJob = {
    kind: 'from-book',
    input,
    format,
    paper: paper === 'Letter' ? 'letter' : 'a4',
  };
  const result = await deps.jobs().run(job, {
    dir: options.dir,
    signal: options.signal,
    ...(options.onProgress && { onProgress: options.onProgress }),
  });
  const file = onlyFile(result);
  if (path.dirname(file) !== options.dir) throw new PdfError(CONFUSED);
  return { file, notes: notesOf(result) };
}

/**
 * A PDF of `input`, made as its kind is: Markdown, HTML, or a book the
 * engine opens. Refuses any other kind, in words for the person.
 */
export function convertToPdf(
  input: string,
  options: ConvertOptions,
  deps: ConvertDeps = appConvertDeps(),
): Promise<ConvertedPdf> {
  const kind = convertKindOf(path.basename(String(input)));
  switch (kind?.kind) {
    case 'markdown':
      return markdownToPdf(input, options, deps);
    case 'html':
      return htmlToPdf(input, options, deps);
    case 'book':
      return bookToPdf(input, kind.format, options, deps);
    default:
      return Promise.reject(new PdfError(CANT_CONVERT));
  }
}
