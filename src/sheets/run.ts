// SPDX-License-Identifier: GPL-3.0-or-later
// How Convert Spreadsheet's handler runs one file: in a spreadsheet worker
// started for it alone (worker.ts), writing in a temporary folder beside
// where its results go, with each result moved into place under a name the
// queue gives. A workbook is one result, named after the file; text made of
// a workbook of several sheets is a file for each sheet, named after it, in
// a folder named after the workbook, as PDF to Images does with pages. The
// temporary folder is deleted however the job ends.
//
// No Electron import: the core gives how a worker is started (see
// ../appProcesses.ts), and tests a runner of their own.
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import { brand } from '../../shared/brand';
import { cleanName, uniqueNames } from '../../shared/pdf/names';
import {
  SHEET_FORMATS,
  SHEET_WORDS,
  type SheetFormat,
  sheetExtensionOf,
} from '../../shared/sheets/formats';
import { appProcesses } from '../appProcesses';
import { placeFile, plainFileError, workFolderPrefix } from '../tools/output';
import type { HandlerContext } from '../tools/queue';
import { type SheetJob, type SheetResult, checkFromWorker } from './messages';

/** A started worker, as Electron's UtilityProcess is. */
export type WorkerHandle = {
  postMessage: (message: unknown) => void;
  kill: () => boolean | void;
  on: ((event: 'message', listener: (message: unknown) => void) => unknown) &
    ((event: 'exit', listener: (code: number) => void) => unknown);
};

/** Runs conversions: a worker for each, or in tests anything that does the
 *  same. */
export type SheetRunner = {
  run: (
    job: SheetJob,
    options: { signal: AbortSignal },
  ) => Promise<SheetResult>;
};

const CANCELLED = 'Cancelled';
/** Said when the worker ends in the middle of a job. */
export const CRASHED =
  'This spreadsheet couldn’t be converted. It may be damaged, or too large for this Mac’s memory.';
export const CONFUSED =
  'Something went wrong while converting this spreadsheet.';
export const TOO_LONG = 'This spreadsheet took too long to convert.';

/** The worker's file, built beside the core's own bundle. */
export const SHEET_WORKER_FILE = 'sheet-worker.cjs';

/** How long one conversion may take, in ms. */
const TIMEOUT_MS = 5 * 60_000;

/** How long a job that was stopped waits for its worker to end before it
 *  gives its answer anyway: a worker that won't end must not keep the job
 *  open for ever. */
export const EXIT_WAIT_MS = 10_000;

/** The memory a worker may take, in MB: room for the largest sheet it
 *  opens, and no more, so a file that would take all of it is stopped. */
export const SHEET_HEAP_MB = 4096;

/** How often a result is given another name when one is taken meanwhile. */
const PLACE_TRIES = 10;

/**
 * Starts a worker for each job and ends it once the job has its answer, is
 * cancelled or takes too long. What the worker says is checked against the
 * job it was given; a worker that ends without answering fails its job. A
 * job stopped before its worker was done is answered only once the worker
 * has ended, as it may still be writing in the job's folder, which the
 * caller removes on that answer.
 */
export class SheetProcesses implements SheetRunner {
  private nextId = 1;

  constructor(
    private deps: {
      fork: () => WorkerHandle;
      timeoutMs?: number;
      /** How long a stopped job waits for its worker to end, in ms. */
      exitWaitMs?: number;
    },
  ) {}

  run(job: SheetJob, { signal }: { signal: AbortSignal }) {
    return new Promise<SheetResult>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error(CANCELLED));
        return;
      }
      const id = `sheet-${this.nextId++}`;
      let worker: WorkerHandle | null = null;
      let settled = false;
      let exited = false;
      /** Gives the answer held for the worker's end, once it has ended. */
      let onExit: (() => void) | null = null;
      const end = (outcome: SheetResult | Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        signal.removeEventListener('abort', cancel);
        const answer = () =>
          outcome instanceof Error ? reject(outcome) : resolve(outcome);
        if (!worker || exited) return answer();
        try {
          worker.kill();
        } catch {
          // Already gone; its exit, or the wait, still answers.
        }
        if (!(outcome instanceof Error)) return answer();
        const wait = setTimeout(() => {
          onExit = null;
          answer();
        }, this.deps.exitWaitMs ?? EXIT_WAIT_MS);
        onExit = () => {
          clearTimeout(wait);
          onExit = null;
          answer();
        };
      };
      const cancel = () => end(new Error(CANCELLED));
      const deadline = setTimeout(
        () => end(new Error(TOO_LONG)),
        this.deps.timeoutMs ?? TIMEOUT_MS,
      );
      signal.addEventListener('abort', cancel, { once: true });
      try {
        worker = this.deps.fork();
      } catch {
        end(new Error(CONFUSED));
        return;
      }
      worker.on('message', (raw) => {
        const message = checkFromWorker(raw, id, job.dir);
        if (!message) return end(new Error(CONFUSED));
        end(
          message.type === 'done' ? message.result : new Error(message.message),
        );
      });
      worker.on('exit', () => {
        exited = true;
        if (onExit) onExit();
        else end(new Error(CRASHED));
      });
      worker.postMessage({ type: 'run', id, job });
    });
  }
}

let runner: SheetRunner | null = null;

/** Puts in another runner (tests: one that works in-process, or a fake);
 *  null goes back to the app's own. */
export function setSheetRunner(next: SheetRunner | null) {
  runner = next;
}

/** The runner Convert Spreadsheet uses: one set in tests, or else, in the
 *  app, a worker for each job. */
export function sheetRunner(): SheetRunner {
  runner ??= appRunner();
  return runner;
}

function appRunner(): SheetRunner {
  const app = appProcesses();
  if (!app) throw new Error('Convert Spreadsheet only runs in the app.');
  const worker = path.join(__dirname, SHEET_WORKER_FILE);
  return new SheetProcesses({
    fork: () =>
      app.fork(worker, [], {
        serviceName: `${brand.productName} Spreadsheets`,
        execArgv: [`--max-old-space-size=${SHEET_HEAP_MB}`],
      }),
  });
}

/** The input's name without its folder or extension, made safe. */
const stemOf = (input: string) =>
  cleanName(path.basename(input, path.extname(input)), 'Spreadsheet');

/**
 * The names a run's results are given, before the queue makes them unique
 * on disk: each sheet's own, made safe, or "Sheet 2" for one with none
 * left; unique among themselves, as a Mac's disk tells names apart.
 */
export function sheetFileNames(sheets: readonly (string | null)[]): string[] {
  return uniqueNames(
    sheets.map((sheet, at) => cleanName(sheet ?? '', `Sheet ${at + 1}`)),
  );
}

/**
 * Converts the run's input to `format` for Convert Spreadsheet's handler,
 * and says what was kept in the job's note. Returns where each result
 * went.
 */
export async function runSheets(
  context: HandlerContext<unknown>,
  format: SheetFormat,
): Promise<string[]> {
  if (!sheetExtensionOf(context.input)) {
    throw new Error(SHEET_WORDS.notSheet);
  }
  const ext = SHEET_FORMATS[format];
  // The work goes beside the results, on the same disk, so moving each
  // into place is quick. The name asked for only says where that is.
  const probe = context.outputPath('', ext);
  context.unusedPath?.(probe);
  let work: string;
  try {
    work = await mkdtemp(path.join(path.dirname(probe), workFolderPrefix));
  } catch (error) {
    throw plainFileError(error);
  }
  try {
    context.progress(null);
    let result: SheetResult;
    try {
      result = await sheetRunner().run(
        {
          input: path.resolve(context.input),
          dir: path.resolve(work),
          to: format,
        },
        { signal: context.signal },
      );
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      throw code === 'ENOSPC' ? plainFileError(error) : error;
    }
    if (context.signal.aborted) throw new Error(CANCELLED);
    const { files } = result;
    if (files.some(({ file }) => path.dirname(file) !== path.resolve(work))) {
      throw new Error(CONFUSED);
    }
    if (result.note) context.note(result.note);
    const several = files.length > 1;
    const names = sheetFileNames(files.map(({ sheet }) => sheet));
    const into =
      several && context.outputFolder
        ? context.outputFolder(stemOf(context.input))
        : undefined;
    const placed: string[] = [];
    for (const [at, { file }] of files.entries()) {
      const claim = () =>
        several && context.namedPath
          ? context.namedPath(names[at], ext, into)
          : context.outputPath(several ? ` ${names[at]}` : '', ext);
      placed.push(await place(context, file, claim));
      if (context.signal.aborted) throw new Error(CANCELLED);
    }
    context.progress(100);
    return placed;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/** Moves one result into place under a name `claim` gets from the queue;
 *  a name taken meanwhile is given up for another, never written over. */
async function place(
  context: HandlerContext<unknown>,
  file: string,
  claim: () => string,
): Promise<string> {
  for (let tries = 0; ; tries++) {
    const target = claim();
    try {
      await placeFile(file, target);
      return target;
    } catch (error) {
      context.unusedPath?.(target);
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' || tries >= PLACE_TRIES) {
        throw plainFileError(error);
      }
    }
  }
}
