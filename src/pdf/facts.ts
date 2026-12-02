// What a PDF tool's handler needs to know of its input before it runs a job
// on it: how many pages it has, and the labels they show, so what a person
// typed ("2-5, last", "iv") can be read as the pages they mean. The reader
// opens the file under an id of its own, says what it found, and lets it go
// again, so the job itself is given whole page numbers, as it is always.
//
// The launcher asks the same of the PDFs it holds, to say how many pages
// each has, or that one is locked, before anything is run on it.
//
// No Electron import, so tests drive it with a reader over a fake worker.
import { randomBytes } from 'node:crypto';
import path from 'node:path';

import { isJobPath } from '../../shared/pdf/jobs';
import type { PdfId, PdfOpened } from '../../shared/pdf/types';
import { PdfError } from './messages';
import { pdfReader } from './reader';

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
    let opened = await reader.ask({ do: 'open', doc, path: file }, options);
    if (opened.state === 'locked') {
      if (!password) throw new PdfError(PAGES_LOCKED);
      opened = await reader.ask(
        { do: 'unlock', doc, path: file, password },
        options,
      );
      if (opened.state === 'locked') {
        throw new PdfError(PAGES_WRONG_PASSWORD);
      }
    }
    if (opened.state === 'failed') {
      throw new PdfError(FAILED_WORDS[opened.reason] ?? PAGES_UNREADABLE);
    }
    const { pages } = opened.info;
    return { count: pages.length, labels: pages.map((page) => page.label) };
  } finally {
    // Let go of it whatever happened; a reader that stopped holds nothing.
    reader.ask({ do: 'close', doc }).catch(() => {});
  }
}

/**
 * What the launcher is told of the PDF at `input`: its pages, or that it
 * needs its password; null when it can't be opened as a PDF, or `signal`
 * aborts first. Asked after what is on a PDF screen, and let go of again
 * whatever happens.
 */
export async function pdfFound(
  input: string,
  signal: AbortSignal,
): Promise<{ pages: number } | { locked: true } | null> {
  const file = path.resolve(input);
  if (!isJobPath(file)) return null;
  const reader = pdfReader();
  const doc: PdfId = randomBytes(18).toString('base64url');
  try {
    const opened = await reader.ask(
      { do: 'open', doc, path: file },
      { priority: 2, signal },
    );
    if (opened.state === 'locked') return { locked: true };
    if (opened.state === 'failed') return null;
    return { pages: opened.info.pages.length };
  } catch {
    // The reader stopped, or it was no longer wanted: nothing is known.
    return null;
  } finally {
    reader.ask({ do: 'close', doc }).catch(() => {});
  }
}
