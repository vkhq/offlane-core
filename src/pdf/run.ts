// How a PDF tool's handler runs a job: in a worker process of its own (see
// pool.ts), writing in a temporary folder beside where its results go, with
// each result then moved into place under a name the queue gave it. One
// result goes in the output folder; several go together in a folder made
// for them ("Lease pages"), which the queue deletes if the job fails or is
// cancelled. The temporary folder is deleted however the job ends.
//
// No Electron import, so it can be driven by plain Node in tests.
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

import {
  type JobSecrets,
  type PdfJob,
  checkJob,
  isJobPath,
} from '../../shared/pdf/jobs';
import { cleanName, partNumber, uniqueNames } from '../../shared/pdf/names';
import { type PagePlan, parsePlan } from '../../shared/pdf/plan';
import { MAX_PLAN_BYTES } from '../../shared/tools';
import { placeFile, plainFileError, workFolderPrefix } from '../tools/output';
import type { HandlerContext } from '../tools/queue';
import { CANCELLED, PdfError } from './messages';
import { pdfJobs } from './pool';

/** Said of a plan that can't be read or doesn't fit the files given. */
export const PLAN_UNREADABLE =
  'The pages to save don’t match the files open. Open them again and try once more.';
/** Said of a plan with nothing in it. */
export const PLAN_EMPTY =
  'There are no pages to save. Choose some and try again.';
/** Said of a plan longer than a page may send. */
export const PLAN_TOO_BIG =
  'That’s more than Offlane can save in one go. Split it first.';
/** Said when a job is handed files it wasn't run on. */
const NOT_ITS_FILES = 'Offlane can’t work on this PDF.';
/** Said when a worker's answer doesn't fit the job it was given. */
const CONFUSED = 'Something went wrong while working on this PDF.';

/** How many times a result is renamed when its name is taken meanwhile. */
const PLACE_TRIES = 10;

/**
 * The page plan a tool's `plan()` option holds, checked against the job's
 * `files` inputs as parsePlan checks it. Throws words for the person if it
 * is empty, too long, not a plan, or names a file that isn't one of them.
 */
export function readPlan(text: unknown, files: number): PagePlan {
  if (typeof text !== 'string' || text.trim() === '') {
    throw new PdfError(PLAN_EMPTY);
  }
  if (
    text.length > MAX_PLAN_BYTES ||
    new TextEncoder().encode(text).length > MAX_PLAN_BYTES
  ) {
    throw new PdfError(PLAN_TOO_BIG);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new PdfError(PLAN_UNREADABLE);
  }
  const plan = parsePlan(raw, files);
  if (!plan) throw new PdfError(PLAN_UNREADABLE);
  return plan;
}

export type PdfRunOptions = {
  /** The passwords the job needs, which go beside it, never in it. */
  secrets?: JobSecrets;
  /** Added to the input's name for a single result the job doesn't name
   *  itself: "-compressed". None by default. */
  suffix?: string;
  /** Added to the input's name for the folder that holds several results:
   *  " pages" by default, for "Lease pages". */
  folder?: string;
  /** What a single result the job doesn't name itself is called, as the
   *  person typed it; the input's name with `suffix` when it is empty. */
  name?: string;
};

/** The input's name without its folder or extension, made safe. */
const stemOf = (input: string) =>
  cleanName(path.basename(input, path.extname(input)));

/** `job` with every file it reads passed through `change`. */
function withInputs(job: PdfJob, change: (input: string) => string): PdfJob {
  return 'inputs' in job
    ? { ...job, inputs: job.inputs.map(change) }
    : { ...job, input: change(job.input) };
}

/**
 * What each result is called, before the queue makes it unique on disk: a
 * pages job's from its plan's part names, as the person gave them; any
 * other's from `name` or the input's name, or, for several, from what the
 * worker called each. A name left empty after cleaning is the input's,
 * numbered when there are several.
 */
export function resultNames(
  job: PdfJob,
  files: readonly string[],
  input: string,
  suffix = '',
  name = '',
): string[] {
  const stem = stemOf(input);
  const count = files.length;
  const fallback = (index: number) =>
    count === 1
      ? cleanName(name, cleanName(`${stem}${suffix}`, stem))
      : `${stem} ${partNumber(index + 1, count)}`;
  const names = files.map((file, index) => {
    if (job.kind === 'pages') {
      return cleanName(job.plan.parts[index]?.name ?? '', fallback(index));
    }
    if (count === 1) return fallback(index);
    return cleanName(path.basename(file, path.extname(file)), fallback(index));
  });
  // Unique among themselves, as a Mac's disk tells names apart.
  return uniqueNames(names);
}

/**
 * Runs `job` for a tool's handler and saves what it made, returning where
 * each result went. The job may only read the files the handler was given
 * (`context.inputs`); a pages job's results are named from its plan.
 * Progress comes from the worker; cancelling the job stops it.
 */
export async function runPdf(
  context: HandlerContext<unknown>,
  job: PdfJob,
  { secrets, suffix = '', folder = ' pages', name = '' }: PdfRunOptions = {},
): Promise<string[]> {
  const given = new Map(
    context.inputs.map((input) => [input, path.resolve(input)]),
  );
  let foreign = false;
  const own = withInputs(job, (input) => {
    const resolved = given.get(input);
    if (resolved === undefined || !isJobPath(resolved)) foreign = true;
    return resolved ?? input;
  });
  const checked = checkJob(own);
  if (foreign || !checked) throw new PdfError(NOT_ITS_FILES);
  if (context.signal.aborted) throw new PdfError(CANCELLED);

  // The work goes beside the results, on the same disk, so moving each
  // into place is quick. The name asked for only says where that is.
  const probe = context.outputPath(suffix, 'pdf');
  context.unusedPath?.(probe);
  let work: string;
  try {
    work = await mkdtemp(path.join(path.dirname(probe), workFolderPrefix));
  } catch (error) {
    throw plainFileError(error);
  }
  try {
    let result;
    try {
      result = await pdfJobs().run(checked, {
        dir: path.resolve(work),
        signal: context.signal,
        onProgress: context.progress,
        ...(secrets && { secrets }),
      });
    } catch (error) {
      throw full(error) ? plainFileError({ code: 'ENOSPC' }) : error;
    }
    if (context.signal.aborted) throw new PdfError(CANCELLED);
    const { files } = result;
    // A pages job makes one file for each part of its plan, in order.
    if (
      checked.kind === 'pages' &&
      files.length !== checked.plan.parts.length
    ) {
      throw new PdfError(CONFUSED);
    }
    if (files.some((file) => path.dirname(file) !== path.resolve(work))) {
      throw new PdfError(CONFUSED);
    }
    if (result.note) context.note(result.note);
    if (files.length === 0) return [];

    const names = resultNames(checked, files, context.input, suffix, name);
    const into =
      files.length > 1 && context.outputFolder
        ? context.outputFolder(cleanName(`${stemOf(context.input)}${folder}`))
        : undefined;
    const placed: string[] = [];
    for (const [index, file] of files.entries()) {
      const ext = path.extname(file).slice(1).toLowerCase();
      placed.push(await place(context, file, names[index], ext, suffix, into));
      if (context.signal.aborted) throw new PdfError(CANCELLED);
    }
    return placed;
  } finally {
    await rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

/** Whether `error` says the disk is full, whoever said it. */
function full(error: unknown) {
  const message = error instanceof Error ? error.message : '';
  return (
    (error as NodeJS.ErrnoException | null)?.code === 'ENOSPC' ||
    /No space left on device/i.test(message)
  );
}

/**
 * Moves one result into place under a name the queue gives: `name` where
 * it can name results, else the input's with `suffix`. A name taken
 * meanwhile is given up for another, never written over.
 */
async function place(
  context: HandlerContext<unknown>,
  file: string,
  name: string,
  ext: string,
  suffix: string,
  folder: string | undefined,
): Promise<string> {
  const claim = () =>
    context.namedPath
      ? context.namedPath(name, ext, folder)
      : context.outputPath(suffix, ext);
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
