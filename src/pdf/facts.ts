// What a PDF tool's handler needs to know of its input before it runs a job
// on it: how many pages it has, and the labels they show, so what a person
// typed ("2-5, last", "iv") can be read as the pages they mean. The reader
// opens the file under an id of its own, says what it found, and lets it go
// again, so the job itself is given whole page numbers, as it is always.
//
// The launcher asks the same of the PDFs it holds, to say how many pages
// each has, or that one is locked, before anything is run on it. Extract
// Text asks for the words on every page, to use a PDF's own text where it
// has some.
//
// No Electron import, so tests drive it with a reader over a fake worker.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { isJobPath } from '../../shared/pdf/jobs';
import { isScan, type PageFacts } from '../../shared/text/pdfText';
import type { PageText } from '../../shared/pdf/text';
import type { PdfId, PdfOpened } from '../../shared/pdf/types';
import { CANCELLED, PdfError } from './messages';
import { LONGEST_ASK_MS, pdfReader } from './reader';

/** How many pages a PDF has, and each one's label. */
export interface PdfPages {
  count: number;
  labels: string[];
}

/** Said when the file can't be read as a PDF. */
export const PAGES_UNREADABLE =
  'Offlane couldn’t read this PDF. It may be damaged, or not a PDF.';
/** Said when the file is locked and no password was given. */
export const PAGES_LOCKED =
  'This PDF is locked. Type its password, then try again.';
/** Said when the password given doesn't open the file. */
export const PAGES_WRONG_PASSWORD =
  'That password didn’t open this PDF. Type it again.';
/** Said when the file isn't where it was. */
export const PAGES_GONE = 'The PDF was moved or deleted. Choose it again.';
/** Said when the file is too big to open. */
export const PAGES_TOO_BIG = 'This PDF is too big for Offlane to open.';
/** Said when a PDF asks not to have its text copied. */
export const PAGES_COPY_LIMITED =
  'This PDF doesn’t allow its text to be copied. If it’s yours, Remove Password can take that limit off.';
/** Said when the reader has too much open already. */
export const PAGES_BUSY =
  'Offlane has too many PDFs open. Close some, then try again.';

const FAILED_WORDS: Record<
  Extract<PdfOpened, { state: 'failed' }>['reason'],
  string
> = {
  'not-pdf': PAGES_UNREADABLE,
  damaged: PAGES_UNREADABLE,
  'too-big': PAGES_TOO_BIG,
  gone: PAGES_GONE,
  busy: PAGES_BUSY,
};

/**
 * The pages of the PDF at `input`, opened with `password` if it is locked.
 * Fails in words for the person: never the engine's, nor anything that
 * names the file's folder.
 */
export async function pdfPages(
  input: string,
  password: string,
  signal?: AbortSignal,
): Promise<PdfPages> {
  const file = path.resolve(input);
  if (!isJobPath(file)) throw new PdfError(PAGES_UNREADABLE);
  const reader = pdfReader();
  const doc: PdfId = randomBytes(18).toString('base64url');
  const options = { priority: 1 as const, signal };
  try {
    const { pages } = (await opened(reader, doc, file, password, options)).info;
    return { count: pages.length, labels: pages.map((page) => page.label) };
  } finally {
    // Let go of it whatever happened; a reader that stopped holds nothing.
    reader.ask({ do: 'close', doc }).catch(() => {});
  }
}

/** One page's words, with its size in points as it is seen. */
export interface PdfPageText {
  width: number;
  height: number;
  text: PageText;
}

/**
 * The words on the pages of the PDF at `input`, opened with `password` if
 * it is locked, read in turn after what is on a PDF screen. Each page is
 * handed to `take` as it is read, with how many there are, so none need be
 * kept: reading stops when `take` says it has enough. Fails in words for
 * the person, as `pdfPages` does, and refuses a PDF that asks not to have
 * its text copied. Gives how many pages the PDF has.
 */
export async function pdfText(
  input: string,
  password: string,
  signal: AbortSignal,
  take: (page: PdfPageText, index: number, count: number) => boolean,
): Promise<number> {
  const file = path.resolve(input);
  if (!isJobPath(file)) throw new PdfError(PAGES_UNREADABLE);
  const reader = pdfReader();
  const doc: PdfId = randomBytes(18).toString('base64url');
  // A job reading in the background may wait longer than a screen: on a
  // busy Mac a page's text can take more than a screen's ten seconds.
  const options = { priority: 2 as const, signal, timeoutMs: LONGEST_ASK_MS };
  try {
    const { info } = await opened(reader, doc, file, password, options);
    // The file's limits say what it holds back: copying, when set.
    if (info.limits.copy) throw new PdfError(PAGES_COPY_LIMITED);
    const count = info.pages.length;
    for (const [page, { width, height }] of info.pages.entries()) {
      if (signal.aborted) throw new PdfError(CANCELLED);
      const text = await reader.ask({ do: 'text', doc, page }, options);
      if (!take({ width, height, text }, page, count)) break;
    }
    return count;
  } finally {
    // Let go of it whatever happened; a reader that stopped holds nothing.
    reader.ask({ do: 'close', doc }).catch(() => {});
  }
}

/** Opens `file` as `doc`, with `password` if it is locked: its facts, or
 *  words for the person on why it can't be opened. */
async function opened(
  reader: ReturnType<typeof pdfReader>,
  doc: PdfId,
  file: string,
  password: string,
  options: { priority: 1 | 2; signal?: AbortSignal; timeoutMs?: number },
): Promise<Extract<PdfOpened, { state: 'ready' }>> {
  let answer = await reader.ask({ do: 'open', doc, path: file }, options);
  if (answer.state === 'locked') {
    if (!password) throw new PdfError(PAGES_LOCKED);
    answer = await reader.ask(
      { do: 'unlock', doc, path: file, password },
      options,
    );
    if (answer.state === 'locked') throw new PdfError(PAGES_WRONG_PASSWORD);
  }
  if (answer.state === 'failed') {
    throw new PdfError(FAILED_WORDS[answer.reason] ?? PAGES_UNREADABLE);
  }
  return answer;
}

/** How long, from when it is asked, the launcher reads a PDF for whether
 *  it is a scan: well within the time it looks at a file, so its pages are
 *  still said of a long scan that can't be read through in time, and of
 *  one slow to open, as they were before scans were looked for. */
export const SCAN_LOOK_MS = 1000;

/**
 * What the launcher is told of the PDF at `input`: its pages, or that it
 * needs its password; null when it can't be opened as a PDF, or `signal`
 * aborts first. Asked after what is on a PDF screen, and let go of again
 * whatever happens.
 *
 * Whether it is a scan is said too, decided as Convert PDF decides it,
 * from each page's own words: reading stops at the first page with words,
 * so a PDF with text costs a page. Of a scan every page is read, until
 * SCAN_LOOK_MS after it was asked for; past that, or for a PDF that asks not to have its text
 * copied (which Convert PDF refuses for that), it isn't said.
 */
export async function pdfFound(
  input: string,
  signal: AbortSignal,
): Promise<{ pages: number; scanned?: boolean } | { locked: true } | null> {
  const file = path.resolve(input);
  if (!isJobPath(file)) return null;
  const reader = pdfReader();
  const doc: PdfId = randomBytes(18).toString('base64url');
  // Counted from now: what opening it takes isn't added to the time a
  // file is looked at.
  const scanBy = AbortSignal.any([signal, AbortSignal.timeout(SCAN_LOOK_MS)]);
  try {
    const opened = await reader.ask(
      { do: 'open', doc, path: file },
      { priority: 2, signal },
    );
    if (opened.state === 'locked') return { locked: true };
    if (opened.state === 'failed') return null;
    const pages = opened.info.pages.length;
    const scanned = opened.info.limits.copy
      ? null
      : await scanOf(reader, doc, pages, scanBy);
    return { pages, ...(scanned !== null && { scanned }) };
  } catch {
    // The reader stopped, or it was no longer wanted: nothing is known.
    return null;
  } finally {
    reader.ask({ do: 'close', doc }).catch(() => {});
  }
}

/** Whether the open PDF `doc` of `count` pages is a scan; null when that
 *  can't be told before `stop`, or reading a page fails. */
async function scanOf(
  reader: ReturnType<typeof pdfReader>,
  doc: PdfId,
  count: number,
  stop: AbortSignal,
): Promise<boolean | null> {
  const pages: PageFacts[] = [];
  try {
    for (let page = 0; page < count; page += 1) {
      if (stop.aborted) return null;
      const text = await reader.ask(
        { do: 'text', doc, page },
        { priority: 2, signal: stop },
      );
      // A page with words of its own: Convert PDF has text to work with.
      if (text.words.length > 0) return false;
      pages.push({ words: 0, blank: text.blank, scanned: text.scanned });
    }
  } catch {
    return null;
  }
  return isScan(pages);
}
