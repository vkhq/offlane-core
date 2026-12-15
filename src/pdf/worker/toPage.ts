// SPDX-License-Identifier: GPL-3.0-or-later
// Writes a page for the printer (../print.ts) to make a PDF of: a Markdown
// file as a page of HTML in Offlane's own style, or an HTML page as it is.
// Either goes into the job's folder with the files it uses from beside it
// (linked.ts), as the printer loads nothing from anywhere else. A Markdown
// page brings only its pictures.
//
// Done in the job's worker, not in main, as the file is anyone's: reading a
// page of hundreds of megabytes takes a while, and so never holds up
// anything else, and is stopped with its job.
//
// No Electron import, so tests load it under plain Node.
import { constants } from 'node:fs';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { MAX_SAVE_BYTES } from '../../../shared/pdf/desk';
import { cleanName } from '../../../shared/pdf/names';
import { decodeDocument } from '../../../shared/text/detect';
import { CANCELLED, type PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type Brought, type LinkKind, bringLinked } from './linked';
import { markdownPage } from './markdown';
import { stopIfCancelled } from './write';

/** Said when the file isn't where it was. */
export const PAGE_GONE = 'The file was moved or deleted. Choose it again.';
/** Said of a file that can't be read. */
export const PAGE_NOT_ALLOWED = 'Offlane isn’t allowed to read this file.';
/** Said of a page bigger than a PDF tool saves. */
export const PAGE_TOO_BIG =
  'This file is over 300 MB, more than Offlane can make into a PDF in one go.';
/** Said when the page couldn't be written in the job's folder. */
export const PAGE_NO_ROOM = 'There isn’t enough free space to make the PDF.';
export const PAGE_NOT_WRITTEN =
  'The page couldn’t be made ready to print. Try again.';
/** Said of a Markdown file that isn't text. */
export const NOT_TEXT = 'This file doesn’t hold text Offlane can read.';

/** Told when pictures on the web were left out. */
export const WEB_PICTURES = 'Pictures from the web were left out.';
/** Told when styles, fonts or other parts on the web were left out. */
export const WEB_PARTS =
  'Styles, fonts and other parts from the web were left out, so it may look different.';
/** Told when a Markdown file's pictures weren't beside it, or weren't
 *  pictures. */
export const PICTURES_NOT_FOUND =
  'Some pictures weren’t found beside the file, or weren’t pictures, so they were left out.';
/** Told when files an HTML page uses weren't beside it, or weren't of the
 *  type their use needs. */
export const FILES_NOT_FOUND =
  'Some files the page uses weren’t found beside it, or weren’t of a type it can use there, so they were left out.';

/** The kinds a Markdown page brings. */
const PICTURES_ONLY: ReadonlySet<LinkKind> = new Set(['picture']);

/** Words for a file that couldn't be read. Only the kind of failure is
 *  looked at: the error's own words name the path. */
function readFailure(error: unknown): unknown {
  if (error instanceof WorkFailure) return error;
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'EACCES' || code === 'EPERM') {
    return new WorkFailure(PAGE_NOT_ALLOWED);
  }
  return new WorkFailure(PAGE_GONE);
}

/**
 * The bytes of the file at `input`, read through one descriptor, so what
 * is read is what was opened. Never through a link, and never waiting on
 * something that only looks like a file.
 */
export async function readSource(input: string): Promise<Buffer> {
  let handle;
  try {
    handle = await open(
      input,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    throw readFailure(error);
  }
  try {
    const facts = await handle.stat();
    if (!facts.isFile()) throw new WorkFailure(PAGE_GONE);
    if (facts.size > MAX_SAVE_BYTES) throw new WorkFailure(PAGE_TOO_BIG);
    const bytes = Buffer.alloc(facts.size);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        filled,
        bytes.length - filled,
        filled,
      );
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return bytes.subarray(0, filled);
  } catch (error) {
    throw readFailure(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** The notes for what was left out of a page. */
export function pageNotes(brought: Brought, markdown: boolean): string[] {
  const notes: string[] = [];
  if (brought.remote.has('picture')) notes.push(WEB_PICTURES);
  if ([...brought.remote].some((kind) => kind !== 'picture')) {
    notes.push(WEB_PARTS);
  }
  if (brought.missing.size > 0) {
    notes.push(markdown ? PICTURES_NOT_FOUND : FILES_NOT_FOUND);
  }
  return notes;
}

/** A job's result for the page written at `page`, with its notes. */
function result(page: string, notes: string[]): PdfJobResult {
  return {
    files: [page],
    ...(notes.length > 0 && { note: notes.join('\n') }),
  };
}

/** Whether `error` should end the job as it is. */
const passOn = (error: unknown) =>
  error instanceof WorkFailure ||
  (error instanceof Error && error.message === CANCELLED);

/** Words for a page that couldn't be written in the job's folder. */
function writeFailure(error: unknown): unknown {
  if (passOn(error)) return error;
  const code = (error as { code?: unknown } | null)?.code;
  return new WorkFailure(code === 'ENOSPC' ? PAGE_NO_ROOM : PAGE_NOT_WRITTEN);
}

export const runPageFromMarkdown: JobWork<'page-from-markdown'> = async (
  job,
  { dir, signal, progress },
) => {
  stopIfCancelled(signal);
  const bytes = await readSource(job.input);
  const decoded = decodeDocument(bytes);
  if (!decoded) throw new WorkFailure(NOT_TEXT);
  stopIfCancelled(signal);
  const stem = path.basename(job.input, path.extname(job.input));
  const html = markdownPage(decoded.text, stem);
  progress(40);
  const name = `${cleanName(stem, 'Page')}.html`;
  const page = path.join(dir, name);
  const size = Buffer.byteLength(html);
  if (size > MAX_SAVE_BYTES) throw new WorkFailure(PAGE_TOO_BIG);
  try {
    await writeFile(page, html, { flag: 'wx', mode: 0o600 });
    const brought = await bringLinked(html, job.input, {
      root: path.dirname(job.input),
      into: dir,
      page,
      only: PICTURES_ONLY,
      room: MAX_SAVE_BYTES - size,
      signal,
    });
    progress(100);
    return result(page, pageNotes(brought, true));
  } catch (error) {
    throw writeFailure(error);
  }
};

export const runPageFromHtml: JobWork<'page-from-html'> = async (
  job,
  { dir, signal, progress },
) => {
  stopIfCancelled(signal);
  const bytes = await readSource(job.input);
  stopIfCancelled(signal);
  // The page keeps its own name, so what it names of itself is found; the
  // printer prints only a page named as one.
  const own = path.basename(job.input);
  const page = path.join(dir, /\.html?$/i.test(own) ? own : `${own}.html`);
  // The names a page uses are read as its text says, or else byte by byte,
  // which keeps every name written in plain letters.
  const text = decodeDocument(bytes)?.text ?? bytes.toString('latin1');
  progress(20);
  try {
    await writeFile(page, bytes, { flag: 'wx', mode: 0o600 });
    const brought = await bringLinked(text, job.input, {
      root: path.dirname(job.input),
      into: dir,
      page,
      room: MAX_SAVE_BYTES - bytes.length,
      signal,
    });
    progress(100);
    return result(page, pageNotes(brought, false));
  } catch (error) {
    throw writeFailure(error);
  }
};
