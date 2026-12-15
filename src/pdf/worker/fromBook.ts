// SPDX-License-Identifier: GPL-3.0-or-later
// Makes a PDF of a book, comic or other document the engine opens: EPUB,
// MOBI, FictionBook, comic book archives, and XPS where the engine has it.
// Words that flow are laid out on the paper asked for; pages that are
// fixed, as a comic's pictures are, keep their own size. Each page is
// drawn into the new PDF as the engine sees it.
//
// A copy-protected book is refused before the engine sees it (bookLocks.ts).
// A page that can't be read is left out and the person told; so are the
// pictures and fonts the engine had to do without, from what it warned of.
// What is written is reopened and checked before it is given its name, as
// every PDF a job makes is (write.ts, verify.ts).
//
// No Electron import, so tests load it under plain Node.
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import path from 'node:path';

import { MAX_SAVE_BYTES } from '../../../shared/pdf/desk';
import { cleanName } from '../../../shared/pdf/names';
import { PAPER_SIZES } from '../../../shared/pdf/sheets';
import { MAX_PDF_BYTES, MAX_PDF_PAGES } from '../../../shared/pdf/types';
import { CANCELLED, type PdfJobResult } from '../messages';
import { BOOK_UNREADABLE, PROTECTED, checkUnprotected } from './bookLocks';
import { type JobWork, WorkFailure } from './context';
import {
  type EngineDocument,
  type StreamSource,
  clearEngineWarnings,
  engineWarnings,
  loadEngine,
  openBookStream,
} from './engine';
import { type Size, sizeOf, verifySaved } from './verify';
import { isOutOfMemory, stopIfCancelled, writeBytesChecked } from './write';

/** Said when the file isn't where it was. */
export const BOOK_GONE = 'The file was moved or deleted. Choose it again.';
/** Said of a file bigger than any PDF tool reads. */
export const BOOK_TOO_BIG =
  'This file is too big for Offlane to make into a PDF.';
/** Said of a file that is a PDF already, whatever its name. */
export const ALREADY_PDF = 'This file is already a PDF.';
/** Said of a document with nothing in it to make pages of. */
export const NO_PAGES = 'This file has no pages to make into a PDF.';
/** Said of a document that would make more pages than a PDF tool saves. */
export const TOO_MANY_PAGES =
  'This would make a PDF of over 20,000 pages, more than Offlane can save in one go.';
/** Said of a document that would make a PDF bigger than a PDF tool
 *  saves, or that the engine runs out of room for. */
export const PDF_TOO_BIG =
  'This would make a PDF over 300 MB, more than Offlane can save in one go.';
/** Said of an XPS document where the engine has no way to open one. */
export const NO_XPS = 'Offlane can’t make PDFs of XPS documents yet.';

/** Told when the engine used other fonts in place of some it couldn't. */
export const FONTS_REPLACED =
  'Some of its fonts couldn’t be used, so others were used in their place.';
/** Told when the engine couldn't show some of its pictures. */
export const PICTURES_LEFT_OUT =
  'Some of its pictures couldn’t be read, so they were left out.';
/** Told of `count` pages that couldn't be read and were left out. */
export const pagesLeftOut = (count: number) =>
  count === 1
    ? '1 page couldn’t be read, so it was left out.'
    : `${count.toLocaleString('en-GB')} pages couldn’t be read, so they were left out.`;

/** The size of the type a book's words are laid out in, in points, where
 *  the book doesn't say. */
const EM = 11;

/** How the new PDF is written: streams compressed, and objects that are the
 *  same kept once. */
const WRITE_OPTIONS = 'compress,garbage=deduplicate';

/** What the engine warns of when it does without a font, and a picture. */
const FONT_WARNING = /\bfont/i;
const PICTURE_WARNING =
  /\bcannot load image\b|\bimage\b.*\b(?:cannot|failed)\b/i;

/** The notes for the person from what the engine warned of, and the pages
 *  left out. */
export function bookNotes(warnings: readonly string[], skipped: number) {
  const notes: string[] = [];
  if (warnings.some((warning) => FONT_WARNING.test(warning))) {
    notes.push(FONTS_REPLACED);
  }
  if (warnings.some((warning) => PICTURE_WARNING.test(warning))) {
    notes.push(PICTURES_LEFT_OUT);
  }
  if (skipped > 0) notes.push(pagesLeftOut(skipped));
  return notes;
}

/** Whether `error` should end the job as it is: it was cancelled, or is
 *  already in words for the person. */
const passOn = (error: unknown) =>
  error instanceof WorkFailure ||
  (error instanceof Error && error.message === CANCELLED);

/** Words for a book that couldn't be opened. Only the kind of failure is
 *  looked at: the error's own words can name the path. */
function openFailure(error: unknown, xps: boolean): unknown {
  if (passOn(error)) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') {
    return new WorkFailure(BOOK_GONE);
  }
  if (isOutOfMemory(error)) return new WorkFailure(PDF_TOO_BIG);
  // The engine's words for a kind of file it has no way to open.
  const message = error instanceof Error ? error.message : '';
  if (xps && /cannot find document handler/i.test(message)) {
    return new WorkFailure(NO_XPS);
  }
  return new WorkFailure(BOOK_UNREADABLE);
}

/**
 * The book at `input`, opened through its descriptor once it is known not
 * to be protected, by the name `magic`. The engine closes the file when the
 * document is destroyed, which the caller must do.
 */
async function openBook(input: string, magic: string, xps: boolean) {
  let fd: number;
  try {
    // Never through a link: main gives the real path, so a link found there
    // now is something put in the file's place.
    fd = openSync(input, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    throw openFailure(error, xps);
  }
  let owned = true;
  const closeOnce = () => {
    if (!owned) return;
    owned = false;
    try {
      closeSync(fd);
    } catch {
      // Already closed.
    }
  };
  try {
    const facts = fstatSync(fd);
    if (!facts.isFile()) throw new WorkFailure(BOOK_GONE);
    if (facts.size > MAX_PDF_BYTES) throw new WorkFailure(BOOK_TOO_BIG);
    if (facts.size === 0) throw new WorkFailure(BOOK_UNREADABLE);
    await checkUnprotected(fd);
    const { size } = facts;
    const source: StreamSource = {
      fileSize: () => size,
      read: (memory, offset, length, position) => {
        if (!owned || position >= size) return 0;
        return readSync(fd, memory, offset, length, position);
      },
      close: closeOnce,
    };
    // From here the engine closes the descriptor, through `source`.
    return await openBookStream(source, magic);
  } catch (error) {
    closeOnce();
    throw openFailure(error, xps);
  }
}

export const runFromBook: JobWork<'from-book'> = async (
  job,
  { dir, signal, progress },
): Promise<PdfJobResult> => {
  stopIfCancelled(signal);
  const engine = await loadEngine();
  clearEngineWarnings();
  const xps = job.format === 'xps' || job.format === 'oxps';
  const document: EngineDocument = await openBook(
    job.input,
    `book.${job.format}`,
    xps,
  );
  const buffer = new engine.Buffer();
  let writer: InstanceType<typeof engine.DocumentWriter> | null = null;
  try {
    if (document.isPDF()) throw new WorkFailure(ALREADY_PDF);
    // A book's own password is a protection scheme's.
    if (document.needsPassword()) throw new WorkFailure(PROTECTED);
    const [width, height] = PAPER_SIZES[job.paper];
    // Pages that are fixed keep their size whatever this says.
    document.layout(width, height, EM);
    const count = document.countPages();
    if (count < 1) throw new WorkFailure(NO_PAGES);
    if (count > MAX_PDF_PAGES) throw new WorkFailure(TOO_MANY_PAGES);
    writer = new engine.DocumentWriter(buffer, 'pdf', WRITE_OPTIONS);
    const sizes: Size[] = [];
    let skipped = 0;
    for (let index = 0; index < count; index++) {
      stopIfCancelled(signal);
      // Each page is drawn into a list of its own first, so one the engine
      // can't read is left out before anything of it is written.
      let bounds;
      let list;
      try {
        const page = document.loadPage(index);
        try {
          bounds = page.getBounds();
          list = page.toDisplayList();
        } finally {
          page.destroy();
        }
      } catch (error) {
        if (isOutOfMemory(error)) throw error;
        skipped += 1;
        continue;
      }
      try {
        const size = sizeOf(bounds);
        if (!(size[0] > 0 && size[1] > 0)) {
          skipped += 1;
          continue;
        }
        const device = writer.beginPage(bounds);
        list.run(device, engine.Matrix.identity);
        writer.endPage();
        sizes.push(size);
      } finally {
        list.destroy();
      }
      progress(((index + 1) / count) * 90);
    }
    if (sizes.length === 0) throw new WorkFailure(BOOK_UNREADABLE);
    writer.close();
    stopIfCancelled(signal);
    if (buffer.getLength() > MAX_SAVE_BYTES) {
      throw new WorkFailure(PDF_TOO_BIG);
    }
    // Copied out of the engine, so its own copy can go before the new PDF
    // is opened again to be checked.
    const bytes = Buffer.from(buffer.asUint8Array());
    buffer.destroy();
    const stem = path.basename(job.input, path.extname(job.input));
    const target = path.join(dir, `${cleanName(stem, 'Book')}.pdf`);
    await writeBytesChecked(
      bytes,
      target,
      (file) => verifySaved(file, { sizes, password: '' }),
      signal,
    );
    progress(100);
    const notes = bookNotes(engineWarnings(), skipped);
    return {
      files: [target],
      ...(notes.length > 0 && { note: notes.join('\n') }),
    };
  } catch (error) {
    if (passOn(error)) throw error;
    if (isOutOfMemory(error)) throw new WorkFailure(PDF_TOO_BIG);
    throw new WorkFailure(BOOK_UNREADABLE);
  } finally {
    writer?.destroy();
    buffer.destroy();
    document.destroy();
  }
};
