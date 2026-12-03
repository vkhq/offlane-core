// What the PDF worker's work is given, and how it fails. Each kind of job
// and each kind of ask has a file of its own in this folder, which takes
// what is here and is listed once, in dispatch.ts.
//
// No Electron import.
import type { JobSecrets, PdfJob } from '../../../shared/pdf/jobs';
import type { PdfJobResult, ReaderAnswers, ReaderAsk } from '../messages';

/** What a job is given beside the job itself. */
export type JobContext = {
  /** The job's own folder: everything it makes goes here, and nowhere
   *  else. */
  dir: string;
  /** The passwords it needs. Never put in a file name, a note or an
   *  error. */
  secrets: JobSecrets;
  /** Aborts when the job is no longer wanted. */
  signal: AbortSignal;
  /** How far along it is, from 0 to 100. */
  progress: (percent: number) => void;
};

/** What an ask is given beside the ask itself. */
export type AskContext = {
  /** Aborts when the answer is no longer wanted. */
  signal: AbortSignal;
};

/** The work for one kind of job. */
export type JobWork<K extends PdfJob['kind']> = (
  job: Extract<PdfJob, { kind: K }>,
  context: JobContext,
) => Promise<PdfJobResult>;

/** The work for one kind of ask. */
export type AskWork<K extends ReaderAsk['do']> = (
  ask: Extract<ReaderAsk, { do: K }>,
  context: AskContext,
) => Promise<ReaderAnswers[K]>;

/**
 * A failure whose message is meant for the person: what happened, then
 * what to do. Any other error is told in general words, as an engine's own
 * text can name a path or quote the file.
 */
export class WorkFailure extends Error {
  override name = 'WorkFailure';
}

/** Said of work that isn't in this version of the app. */
export const NOT_BUILT = 'Offlane can’t do this with PDFs yet.';

/** Fails as work not in this version does. */
export function notBuilt(): never {
  throw new WorkFailure(NOT_BUILT);
}

/** Said when the work failed in a way that has no words of its own. */
export const FAILED = 'This PDF couldn’t be worked on.';

/** Words for a person about `error`, never saying any of `secrets`. */
export function failureWords(
  error: unknown,
  secrets: readonly string[] = [],
): string {
  if (!(error instanceof WorkFailure)) return FAILED;
  const words = error.message.trim().slice(0, 500);
  if (!words) return FAILED;
  return secrets.some((secret) => secret.length > 0 && words.includes(secret))
    ? FAILED
    : words;
}
