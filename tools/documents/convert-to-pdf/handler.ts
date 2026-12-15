// SPDX-License-Identifier: GPL-3.0-or-later
import path from 'node:path';

import {
  CANT_CONVERT,
  OFFICE_CONVERT,
  convertKindOf,
  convertToPdf,
  defineHandler,
  isOfficeToPdfExtension,
  isPaper,
  officeToPdf,
  toolkitsForFiles,
  writeOutput,
} from '../../backend';
import manifest from './manifest';
import { options } from './options';

/** Told of a document, a presentation or a text made by an Office app:
 *  the converter lays it out again, with its own fonts where it hasn't the
 *  file's. */
export const LAID_OUT_AGAIN =
  'Any fonts the converter doesn’t have are swapped for similar ones, so the page count may differ.';

/** Told of a spreadsheet: it is put on pages as it would be printed. */
export const SHEETS_ON_PAGES =
  'Each sheet was put on pages as it would print, so a wide one may be split across pages.';

/** The Office files laid out again, so told LAID_OUT_AGAIN. */
const LAID_OUT = new Set([
  'docx',
  'dotx',
  'doc',
  'rtf',
  'odt',
  'pptx',
  'ppt',
  'odp',
]);

/** The spreadsheets, so told SHEETS_ON_PAGES. */
const SHEETS = new Set(['xlsx', 'xls', 'ods', 'csv']);

/** What the person is told of an Office file made into a PDF, if
 *  anything: plain text keeps its words as they are. */
const officeNote = (extension: string) =>
  LAID_OUT.has(extension)
    ? LAID_OUT_AGAIN
    : SHEETS.has(extension)
      ? SHEETS_ON_PAGES
      : null;

/**
 * Makes a PDF of each document, named after it. Markdown and HTML pages
 * are printed, and books and comics laid out by the PDF engine, with
 * nothing to download; Word, Excel, PowerPoint, OpenDocument, RTF, plain
 * text and CSV go to the Office document converter, in the Documents
 * toolkit. What the person should know of the PDF (fonts replaced,
 * pictures left out, a page count that may differ) is said in its note.
 */
export default defineHandler({
  options,
  // The converter is needed only for the files it makes into PDFs: a run
  // of Markdown, HTML or books never asks for the toolkit.
  programs: (_values, inputs) =>
    toolkitsForFiles(manifest.requiresFor, inputs).includes('documents')
      ? [{ toolkit: 'documents', name: OFFICE_CONVERT }]
      : [],
  async run(context) {
    const { input, signal } = context;
    const name = path.basename(input);
    const extension = path.extname(name).slice(1).toLowerCase();
    const paper = isPaper(context.values.paper)
      ? context.values.paper
      : undefined;
    let notes: string[] = [];
    context.progress(null);
    await writeOutput(context, '', 'pdf', async (dir) => {
      if (convertKindOf(name)) {
        const made = await convertToPdf(path.resolve(input), {
          dir,
          signal,
          onProgress: context.progress,
          ...(paper && { paper }),
        });
        notes = made.notes;
        return { file: made.file, ext: 'pdf' };
      }
      if (!isOfficeToPdfExtension(extension)) throw new Error(CANT_CONVERT);
      // A name of the converter's own, beside nothing else: the queue
      // names the result after the document.
      const file = path.join(dir, 'converted.pdf');
      await officeToPdf(path.resolve(input), file, { signal });
      const note = officeNote(extension);
      notes = note ? [note] : [];
      return { file, ext: 'pdf' };
    });
    if (notes.length > 0) context.note(notes.join(' '));
  },
});
