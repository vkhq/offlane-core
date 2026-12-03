// Any document a text tool is given, as text. Plain text, Markdown and
// subtitles are read as they are, in whatever encoding they were written;
// Word, RTF, HTML and OpenDocument files are turned into text by macOS's own
// converter, textutil; a PDF's words come from the PDF reader, page by page.
//
// However a document is read, at most two million characters are kept: a
// tool works on the text in memory, and a book's worth is plenty. The person
// is told when the rest was left out.
//
// The converter and the reader are passed in, so tests run with a fake
// converter and the reader's worker in their own process. No Electron
// import.
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { open, stat } from 'node:fs/promises';

import { isJobPath } from '../../shared/pdf/jobs';
import { joinWords } from '../../shared/pdf/text';
import { MAX_PDF_BYTES, type PdfId } from '../../shared/pdf/types';
import {
  type DocumentKind,
  MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_CHARS,
  capText,
  cutNote,
  decodeDocument,
  documentKindOf,
} from '../../shared/text/detect';
import { type PdfReader, pdfReader } from '../pdf/reader';
import { stopChild } from '../signal';

/** macOS's converter between document formats, on every Mac. */
export const TEXTUTIL = '/usr/bin/textutil';

/** The longest the converter may take over one document, in ms. */
export const CONVERT_TIMEOUT_MS = 2 * 60_000;

/** How soon the PDF reader answers a tool: after what a person is looking
 *  at on a PDF screen. */
const PDF_PRIORITY = 2;

/** A document that couldn't be read, in words for the person. */
export class DocumentError extends Error {}

export const NOT_READ = 'Offlane can’t read this kind of file as text.';
export const NOT_TEXT = 'This file doesn’t hold text Offlane can read.';
export const NO_CONVERTER =
  'This Mac can’t turn Word, RTF, HTML or OpenDocument files into text: macOS’s textutil is missing.';
export const NOT_CONVERTED =
  'macOS couldn’t turn this document into text. It may be damaged, or saved in a form it can’t read.';
export const CONVERT_TOO_LONG =
  'macOS took too long to turn this document into text.';
export const PDF_LOCKED =
  'This PDF has a password. Take it off with Remove Password, then try again.';
const GONE = 'This file isn’t there any more.';
const NOT_ALLOWED = 'Offlane isn’t allowed to read this file.';
const CANCELLED = 'Cancelled';

const pdfFailures = {
  'not-pdf': 'This file isn’t a PDF Offlane can read.',
  damaged: 'This PDF is damaged and can’t be read.',
  'too-big': 'This PDF is too large to read.',
  gone: GONE,
  busy: 'Offlane is busy reading other PDFs. Try again in a moment.',
} as const;

/** A document's text, as a tool works on it. */
export interface DocumentText {
  /** What kind of text it is: a PDF's and a converted document's are
   *  plain. */
  kind: 'plain' | 'markdown' | 'srt' | 'vtt';
  /** At most `MAX_DOCUMENT_CHARS` characters, with plain line breaks. */
  text: string;
  /** Said under the result: what was left out, and why; null if nothing. */
  note: string | null;
  /** A PDF's text, page by page from the first, as far as it was read; a
   *  page's blocks are paragraphs. Null for any other document. */
  pages: string[] | null;
  /** The pages, from 0, that are pictures of a page with no words to
   *  read, as a scan is. Their words are not in `text`. */
  scanned: number[];
}

/** What reading a document needs from outside. */
export interface ReadDeps {
  /** Where macOS's converter is; null where it isn't. */
  textutil: string | null;
  /** The PDF reader. */
  reader: () => Pick<PdfReader, 'ask'>;
}

/** The app's own: textutil where macOS has it, and the PDF reader. */
export const appReadDeps = (): ReadDeps => ({
  textutil: existsSync(TEXTUTIL) ? TEXTUTIL : null,
  reader: pdfReader,
});

export type ReadOptions = {
  /** Stops the reading: it then fails as "Cancelled". */
  signal?: AbortSignal;
  /** How far through it is, from 0 to 1; told only for a PDF. */
  progress?: (fraction: number) => void;
};

/**
 * The text of the document at `file`, which must be an absolute path to a
 * file that main chose. Throws a `DocumentError` in words for one that
 * can't be read: of a kind Offlane doesn't read, not text, a PDF with a
 * password, or a converted kind on a Mac without the converter.
 */
export async function readDocument(
  file: string,
  { signal, progress }: ReadOptions = {},
  deps: ReadDeps = appReadDeps(),
): Promise<DocumentText> {
  if (!isJobPath(file)) throw new DocumentError(NOT_READ);
  const kind = documentKindOf(file);
  if (!kind) throw new DocumentError(NOT_READ);
  if (signal?.aborted) throw new Error(CANCELLED);
  switch (kind) {
    case 'pdf':
      return readPdf(file, deps, signal, progress);
    case 'rich':
      return readConverted(file, deps, signal);
    default:
      return readDirect(file, kind, signal);
  }
}

/** Words for an error from the file system, as the person can act on. */
function fileError(error: unknown): Error {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') return new DocumentError(GONE);
  if (code === 'EACCES' || code === 'EPERM') {
    return new DocumentError(NOT_ALLOWED);
  }
  if (code === 'EISDIR') return new DocumentError(NOT_READ);
  return error instanceof Error ? error : new Error(String(error));
}

/** The text of `decoded` bytes kept to the limit, with its note. */
function kept(
  text: string,
  kind: DocumentText['kind'],
  longer: boolean,
): DocumentText {
  const capped = capText(text, MAX_DOCUMENT_CHARS);
  const cut = capped.cut || longer;
  return {
    kind,
    text: capped.text,
    note: cut ? cutNote(MAX_DOCUMENT_CHARS) : null,
    pages: null,
    scanned: [],
  };
}

/** A text, Markdown or subtitle file, read as it is: at most enough bytes
 *  for the most characters kept. */
async function readDirect(
  file: string,
  kind: Exclude<DocumentKind, 'pdf' | 'rich'>,
  signal: AbortSignal | undefined,
): Promise<DocumentText> {
  let bytes: Uint8Array;
  let longer: boolean;
  try {
    // Opened once, and what is read is what was opened: a file swapped
    // after the check is not the one read. Without waiting, so a pipe
    // named like a document is turned away rather than waited on.
    const handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stats = await handle.stat();
      if (!stats.isFile()) throw new DocumentError(NOT_READ);
      const size = Math.min(stats.size, MAX_DOCUMENT_BYTES);
      const buffer = Buffer.alloc(size);
      let filled = 0;
      while (filled < size) {
        const { bytesRead } = await handle.read(
          buffer,
          filled,
          size - filled,
          filled,
        );
        if (bytesRead === 0) break;
        filled += bytesRead;
      }
      bytes = buffer.subarray(0, filled);
      longer = stats.size > filled;
    } finally {
      await handle.close().catch(() => {});
    }
  } catch (error) {
    throw fileError(error);
  }
  if (signal?.aborted) throw new Error(CANCELLED);
  const decoded = decodeDocument(bytes, longer);
  if (!decoded) throw new DocumentError(NOT_TEXT);
  return kept(decoded.text, kind, longer);
}

/** What a converted document's text loses: the mark textutil puts where a
 *  picture was, and the separators between lines and paragraphs it may
 *  keep from the document. */
const convertedText = (text: string) =>
  text
    .replace(/\uFFFC/g, '')
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(/\f/g, '\n\n');

/** A Word, RTF, HTML or OpenDocument file, turned into text by textutil. */
async function readConverted(
  file: string,
  deps: ReadDeps,
  signal: AbortSignal | undefined,
): Promise<DocumentText> {
  if (!deps.textutil) throw new DocumentError(NO_CONVERTER);
  try {
    if (!(await stat(file)).isFile()) throw new DocumentError(NOT_READ);
  } catch (error) {
    throw fileError(error);
  }
  // Plain text out, in UTF-8, and nothing a page links to is fetched: an
  // HTML file read here never reaches the network.
  const { bytes, cut } = await convert(
    deps.textutil,
    ['-convert', 'txt', '-encoding', 'UTF-8', '-noload', '-stdout', file],
    signal,
  );
  const decoded = decodeDocument(bytes, cut);
  if (!decoded) throw new DocumentError(NOT_CONVERTED);
  return kept(convertedText(decoded.text), 'plain', cut);
}

/**
 * Runs the converter, keeping at most `MAX_DOCUMENT_BYTES` of what it
 * writes: past that it is stopped, and what was kept is said to be cut.
 */
function convert(
  program: string,
  args: string[],
  signal: AbortSignal | undefined,
): Promise<{ bytes: Uint8Array; cut: boolean }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let cut = false;
    let timedOut = false;
    let settled = false;
    const child = spawn(program, args, {
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    // Its output is let go of too: a process it started may hold it open
    // after it has gone, and the reading would wait on that.
    const stop = () => {
      stopChild(child, 'SIGTERM');
      child.stdout.destroy();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, CONVERT_TIMEOUT_MS);
    signal?.addEventListener('abort', stop, { once: true });
    // Cancelled while it was being started: no abort is told after this.
    if (signal?.aborted) stop();
    const finish = (outcome: Error | { bytes: Uint8Array; cut: boolean }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (outcome instanceof Error) reject(outcome);
      else resolve(outcome);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      if (cut) return;
      const room = MAX_DOCUMENT_BYTES - size;
      if (chunk.length > room) {
        chunks.push(chunk.subarray(0, room));
        size += room;
        cut = true;
        stop();
        return;
      }
      chunks.push(chunk);
      size += chunk.length;
    });
    child.on('error', () => finish(new DocumentError(NO_CONVERTER)));
    child.on('close', (code) => {
      if (signal?.aborted) finish(new Error(CANCELLED));
      else if (timedOut) finish(new DocumentError(CONVERT_TOO_LONG));
      else if (!cut && code !== 0) finish(new DocumentError(NOT_CONVERTED));
      else finish({ bytes: Buffer.concat(chunks), cut });
    });
  });
}

/** A new id for a PDF opened in the reader for one reading. */
const readingId = (): PdfId => `text_${randomBytes(18).toString('base64url')}`;

/**
 * A PDF's words, page by page, through the reader. A page that is a
 * picture with no words, as a scan is, is listed in `scanned` and said in
 * the note; reading stops at the most characters kept.
 */
async function readPdf(
  file: string,
  deps: ReadDeps,
  signal: AbortSignal | undefined,
  progress: ((fraction: number) => void) | undefined,
): Promise<DocumentText> {
  try {
    const stats = await stat(file);
    if (!stats.isFile()) throw new DocumentError(NOT_READ);
    if (stats.size > MAX_PDF_BYTES) {
      throw new DocumentError(pdfFailures['too-big']);
    }
  } catch (error) {
    throw fileError(error);
  }
  const reader = deps.reader();
  const doc = readingId();
  const options = { priority: PDF_PRIORITY, signal } as const;
  try {
    const opened = await reader.ask({ do: 'open', doc, path: file }, options);
    if (opened.state === 'locked') throw new DocumentError(PDF_LOCKED);
    if (opened.state === 'failed') {
      throw new DocumentError(pdfFailures[opened.reason]);
    }
    const count = opened.info.pages.length;
    const pages: string[] = [];
    const scanned: number[] = [];
    let length = 0;
    let stopped = false;
    for (let page = 0; page < count; page += 1) {
      if (signal?.aborted) throw new Error(CANCELLED);
      const read = await reader.ask({ do: 'text', doc, page }, options);
      // Each block of words on the page is a paragraph of its own.
      const text = joinWords(read.words).replace(/\n/g, '\n\n');
      if (text.trim() === '' && read.scanned) scanned.push(page);
      pages.push(text);
      length += text.length + 2;
      progress?.((page + 1) / count);
      // Enough for the most kept: the pages after it are never asked for.
      if (length > MAX_DOCUMENT_CHARS && page + 1 < count) {
        stopped = true;
        break;
      }
    }
    const joined = pages.filter((text) => text.trim() !== '').join('\n\n');
    const capped = capText(joined, MAX_DOCUMENT_CHARS);
    const notes: string[] = [];
    if (scanned.length > 0) notes.push(scannedNote(scanned.length, count));
    if (stopped || capped.cut) notes.push(cutNote(MAX_DOCUMENT_CHARS));
    return {
      kind: 'plain',
      text: capped.text,
      note: notes.length > 0 ? notes.join(' ') : null,
      pages,
      scanned,
    };
  } catch (error) {
    throw signal?.aborted ? new Error(CANCELLED) : error;
  } finally {
    // Let go of it in the reader, whatever happened; it may never have
    // opened, which the reader takes in its stride.
    reader.ask({ do: 'close', doc }).catch(() => {});
  }
}

/** Said when pages of a PDF are pictures with no words to read. */
export function scannedNote(scanned: number, pages: number): string {
  if (scanned === pages) {
    return pages === 1
      ? 'This PDF’s page is a picture, with no words to read.'
      : 'This PDF’s pages are pictures, with no words to read.';
  }
  return scanned === 1
    ? '1 page is a picture, with no words to read; it was left out.'
    : `${scanned} pages are pictures, with no words to read; they were left out.`;
}
