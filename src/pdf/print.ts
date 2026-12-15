// SPDX-License-Identifier: GPL-3.0-or-later
// Makes a PDF of a page of HTML, as a browser's Print does, for the tools
// that turn documents into PDFs: the document converter writes a page into
// the job's own folder, and this prints it.
//
// The page is the document's, so anyone's, and is treated as hostile. It is
// loaded in a hidden window of its own (../electron/print.ts) that runs no
// script and reaches no network: every request it makes is put to the
// guard made here, which lets through only files inside the job's folder,
// and pictures written into the page itself. Going anywhere else, opening a
// window, downloading and asking for a permission are always refused.
//
// One page is printed at a time; the rest wait their turn. A print is
// stopped when its job is cancelled or it takes too long, and its window
// is closed however it ends.
//
// No Electron import: the core passes in how a window is opened, and tests
// a fake.
import { execFile } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isJobPath } from '../../shared/pdf/jobs';
import { appProcesses } from '../appProcesses';
import { CANCELLED, PdfError } from './messages';
import { stopOnQuit } from './pool';

/** The paper a page is printed on: the Mac's, where it is one of these. */
export type Paper = 'A4' | 'Letter';

/** Whether `value` is a paper a page can be printed on. */
export const isPaper = (value: unknown): value is Paper =>
  value === 'A4' || value === 'Letter';

/** Something a page tries to do as it loads. */
export type PageAttempt =
  /** Fetch something: a picture, a style sheet, a font, a frame. */
  | { kind: 'load'; url: string }
  /** Go somewhere else in its own place, or in a frame's. */
  | { kind: 'navigate'; url: string }
  /** Open another window. */
  | { kind: 'window'; url: string }
  /** Save something to the disk. */
  | { kind: 'download'; url: string }
  /** Use the camera, the location or anything else that needs asking. */
  | { kind: 'permission'; name: string };

/** What a print window asks before it lets its page do anything. */
export interface PrintGuard {
  /** Whether the page may do `attempt`; anything not allowed is cancelled. */
  allows(attempt: PageAttempt): boolean;
}

/** A hidden window that prints one page. */
export interface PrintWindow {
  /** Loads the page at `file`, resolving once it has loaded. */
  load(file: string): Promise<void>;
  /** Prints what was loaded, as a PDF's bytes. */
  print(paper: Paper): Promise<Uint8Array>;
  /** Closes the window, whatever it is doing. Safe to call again. */
  close(): void;
}

/** Opens a print window whose page `guard` holds to. */
export type PrintWindows = (guard: PrintGuard) => PrintWindow;

/** A page to print: an HTML file inside the job's own folder. */
export type PrintJob = {
  folder: string;
  file: string;
  /** Aborted when the job is cancelled. */
  signal: AbortSignal;
  /** The paper the person chose; the Mac's own when none was. */
  paper?: Paper;
};

/** A timer, as `setTimer` gives it. */
type Timer = unknown;

export type PrinterDeps = {
  windows: PrintWindows;
  /** The paper to print on; A4 if this fails. */
  paper: () => Promise<Paper>;
  /** How long one print may take, in ms. */
  timeoutMs?: number;
  /** For tests with a fake clock. */
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

/** Said of a page that isn't an HTML file inside the job's folder. */
export const PRINT_REFUSED = 'Offlane can’t make a PDF of this file.';
/** Said of a page that couldn't be loaded or printed. */
export const PRINT_FAILED = 'This document couldn’t be made into a PDF.';
/** Said of a page that took longer than PRINT_TIMEOUT_MS. */
export const PRINT_TOO_LONG = 'This document took too long to make into a PDF.';
/** Said where there are no windows to print in: outside the app. */
const PRINT_UNAVAILABLE = 'Making a PDF of a document only works in the app.';

/** Two minutes: the longest one print may take, waiting aside. */
export const PRINT_TIMEOUT_MS = 2 * 60_000;

/** The longest address a page may ask for: a picture written into the
 *  page itself can be long, but not without end. */
const MAX_URL = 32 * 1024 * 1024;

/** The names a page to print may have. */
const PAGE_NAME = /\.(?:html?|xhtml)$/i;

/**
 * Whether `url` names a file inside `folder` (a real path), or carries its
 * own bytes: a `data:` picture or font written into the page reaches
 * nothing. Anything else, other folders on this Mac included, is refused,
 * as is anything that can't be read as one of these.
 */
export function mayLoad(url: string, folder: string): boolean {
  if (typeof url !== 'string' || url.length > MAX_URL) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === 'data:') return true;
  // A file on another machine, as file://server/share, is the network.
  if (parsed.protocol !== 'file:' || parsed.host !== '') return false;
  try {
    // Through any link, as the window would read it.
    const file = realpathSync(fileURLToPath(parsed));
    return file.startsWith(folder + path.sep) && statSync(file).isFile();
  } catch {
    return false;
  }
}

/** The guard for a page from `folder` (a real path): it may only load. */
export function pageGuard(folder: string): PrintGuard {
  return {
    allows: (attempt) =>
      attempt.kind === 'load' && mayLoad(attempt.url, folder),
  };
}

/**
 * Where a job's page really is: its folder and file through any link,
 * the file a page's name inside the folder. Throws PRINT_REFUSED for
 * anything else, without saying what was given.
 */
async function placeOf(
  job: PrintJob,
): Promise<{ folder: string; file: string }> {
  if (!isJobPath(job.folder) || !isJobPath(job.file)) {
    throw new PdfError(PRINT_REFUSED);
  }
  try {
    const folder = await realpath(job.folder);
    const file = await realpath(job.file);
    if (
      (await stat(folder)).isDirectory() &&
      file.startsWith(folder + path.sep) &&
      PAGE_NAME.test(file) &&
      (await stat(file)).isFile()
    ) {
      return { folder, file };
    }
  } catch {
    // Not there, or not to be read: refused as below.
  }
  throw new PdfError(PRINT_REFUSED);
}

/** Whether `bytes` are a PDF's, as far as its first line says. */
const isPdf = (bytes: Uint8Array) =>
  bytes.length > 5 &&
  new TextDecoder().decode(bytes.subarray(0, 5)) === '%PDF-';

type Task = {
  job: PrintJob;
  resolve: (pdf: Buffer) => void;
  reject: (error: Error) => void;
  /** Takes its listener off the job's signal. */
  release: () => void;
  window: PrintWindow | null;
  deadline: Timer | null;
};

/** Prints pages to PDF, one at a time. */
export class PagePrinter {
  private waiting: Task[] = [];
  private running: Task | null = null;

  constructor(private deps: PrinterDeps) {}

  private setTimer(run: () => void, ms: number): Timer {
    return this.deps.setTimer
      ? this.deps.setTimer(run, ms)
      : setTimeout(run, ms);
  }

  private clearTimer(timer: Timer | null) {
    if (timer === null) return;
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer as ReturnType<typeof setTimeout>);
  }

  /** How many prints wait their turn, for tests. */
  get queued() {
    return this.waiting.length;
  }

  /**
   * Prints `job.file` to a PDF, returning its bytes. Rejects with
   * "Cancelled" when the job's signal is aborted, and with words for the
   * person if the page can't be printed.
   */
  print(job: PrintJob): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      if (job.signal.aborted) {
        reject(new PdfError(CANCELLED));
        return;
      }
      const cancel = () => this.end(task, new PdfError(CANCELLED));
      const task: Task = {
        job,
        resolve,
        reject,
        release: () => job.signal.removeEventListener('abort', cancel),
        window: null,
        deadline: null,
      };
      job.signal.addEventListener('abort', cancel, { once: true });
      this.waiting.push(task);
      this.pump();
    });
  }

  /** Ends every print, each with "Cancelled": the core is stopping. */
  stop() {
    for (const task of this.waiting.slice()) {
      this.end(task, new PdfError(CANCELLED));
    }
    if (this.running) this.end(this.running, new PdfError(CANCELLED));
  }

  private pump() {
    if (this.running) return;
    const task = this.waiting.shift();
    if (!task) return;
    this.running = task;
    task.deadline = this.setTimer(
      () => this.end(task, new PdfError(PRINT_TOO_LONG)),
      this.deps.timeoutMs ?? PRINT_TIMEOUT_MS,
    );
    this.work(task).then(
      (pdf) => this.end(task, pdf),
      // What went wrong is said plainly: Electron's own words can hold the
      // file's path.
      (error: unknown) =>
        this.end(
          task,
          error instanceof PdfError ? error : new PdfError(PRINT_FAILED),
        ),
    );
  }

  /** Prints `task`'s page. Once the task has ended, by cancelling or its
   *  time running out, nothing more is started for it. */
  private async work(task: Task): Promise<Buffer> {
    const { folder, file } = await placeOf(task.job);
    const chosen = task.job.paper;
    const paper = isPaper(chosen)
      ? chosen
      : await this.deps.paper().catch((): Paper => 'A4');
    if (this.running !== task) throw new PdfError(CANCELLED);
    const window = this.deps.windows(pageGuard(folder));
    task.window = window;
    await window.load(file);
    if (this.running !== task) throw new PdfError(CANCELLED);
    const pdf = await window.print(paper);
    if (!isPdf(pdf)) throw new PdfError(PRINT_FAILED);
    return Buffer.from(pdf.buffer, pdf.byteOffset, pdf.byteLength);
  }

  /** A print's end, however it came: its window closed, its answer given
   *  and the next one started. A print already ended is left as it is. */
  private end(task: Task, outcome: Buffer | Error) {
    if (this.running === task) {
      this.running = null;
    } else {
      const waiting = this.waiting.indexOf(task);
      if (waiting === -1) return;
      this.waiting.splice(waiting, 1);
    }
    this.clearTimer(task.deadline);
    task.deadline = null;
    const { window } = task;
    task.window = null;
    try {
      window?.close();
    } catch {
      // Already gone.
    }
    task.release();
    if (outcome instanceof Error) task.reject(outcome);
    else task.resolve(outcome);
    this.pump();
  }
}

/** The regions that use Letter paper, as the Unicode locale data lists
 *  them; everywhere else uses A4. */
const LETTER_REGIONS = new Set([
  'BZ',
  'CA',
  'CL',
  'CO',
  'CR',
  'GT',
  'MX',
  'NI',
  'PA',
  'PH',
  'PR',
  'SV',
  'US',
  'VE',
]);

/**
 * The paper to print on: the Mac's default paper size where the person set
 * one of these (`paperId`, as macOS's print settings keep it: "iso-a4",
 * "na-letter"), or else the one used where `locale` says the Mac is.
 */
export function paperFor(paperId: string | null, locale: string): Paper {
  const id = (paperId ?? '').trim().toLowerCase();
  if (/(?:^|[-_ ])letter$/.test(id)) return 'Letter';
  if (/(?:^|[-_ ])a4$/.test(id)) return 'A4';
  // The region is the subtag of two letters after the language: "en-US",
  // "en_US", "zh-Hans-CN".
  const region = /^[a-z]{2,3}(?:[-_][a-z]{4})?[-_]([a-z]{2})(?![a-z])/i.exec(
    locale,
  )?.[1];
  return region && LETTER_REGIONS.has(region.toUpperCase()) ? 'Letter' : 'A4';
}

/** Where macOS keeps the default paper size the person chose. */
const DEFAULTS = '/usr/bin/defaults';
const PAPER_SETTING = ['read', 'org.cups.PrintingPrefs', 'DefaultPaperID'];

/** The Mac's paper: its print settings' default paper size, else its
 *  region's. */
export function macPaper(locale: string): Promise<Paper> {
  return new Promise((resolve) =>
    execFile(
      DEFAULTS,
      PAPER_SETTING,
      { timeout: 5000, maxBuffer: 4096 },
      // Unset, the setting can't be read, and the region says.
      (error, stdout) => resolve(paperFor(error ? null : stdout, locale)),
    ),
  );
}

let printer: PagePrinter | null = null;

/** Puts in another printer (tests: one over fake windows); null goes back
 *  to the app's own. */
export function setPagePrinter(next: PagePrinter | null) {
  printer = next;
}

/**
 * The printer the document tools use: one set in tests, or else, in the
 * app, one over the windows the core's composition gives, ended with the
 * core.
 */
export function pagePrinter(): PagePrinter {
  if (printer) return printer;
  const print = appProcesses()?.print;
  if (!print) throw new PdfError(PRINT_UNAVAILABLE);
  const made = new PagePrinter(print);
  stopOnQuit(() => made.stop());
  printer = made;
  return made;
}
