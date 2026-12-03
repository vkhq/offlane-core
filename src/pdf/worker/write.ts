// Writes a finished PDF into a job's folder. It is written first under a
// temporary name beside its own, then reopened and checked, and only once
// the check has passed is it given its name. A file that fails its check is
// deleted, so a job never leaves a broken PDF where the person would find
// it, and the PDF it was made from is never written to at all.
//
// No Electron import, so tests load it under plain Node.
import { randomBytes } from 'node:crypto';
import { rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { CANCELLED } from '../messages';
import { WorkFailure } from './context';
import type { EngineDocument } from './engine';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;

/**
 * How every PDF is written: objects that are the same are kept once, and
 * streams are compressed. Given as an object, never as a string, so nothing
 * in a value (a comma in a password) could ever be read as another option.
 */
export const SAVE_OPTIONS: Readonly<Record<string, string | boolean>> = {
  garbage: 'deduplicate',
  compress: true,
};

/** Said when the engine runs out of room for a file. */
export const TOO_BIG =
  'This would make a PDF too big for Offlane to save in one go. Split it into smaller parts first.';

/** Said when a file that was written fails its check. */
export const NOT_SAVED =
  'The new PDF didn’t pass its check, so it wasn’t kept. Try again.';

/**
 * Whether `error` means the engine, or Node beside it, ran out of memory.
 * The engine has a heap of at most 2 GB, and says so in a few ways: its own
 * words for a failed allocation, or WebAssembly stopping with "OOM".
 */
export function isOutOfMemory(error: unknown): boolean {
  if (error instanceof WorkFailure) return false;
  if (error instanceof RangeError) {
    return /allocat|memory|buffer/i.test(error.message);
  }
  const message =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : '';
  return /out of memory|\bOOM\b|malloc .*failed|cannot enlarge memory|allocation failed/i.test(
    message,
  );
}

/** `error`, or the words for a file too big to save if it means the engine
 *  ran out of memory. */
export function tooBigInstead(error: unknown): unknown {
  return isOutOfMemory(error) ? new WorkFailure(TOO_BIG) : error;
}

/** Stops the work if it is no longer wanted. */
export function stopIfCancelled(signal: AbortSignal | undefined) {
  if (signal?.aborted) throw new Error(CANCELLED);
}

/** A name for a file while it is being written: hidden, beside where it
 *  goes, and different every time. */
function temporaryName(target: string) {
  return path.join(
    path.dirname(target),
    `.${randomBytes(8).toString('hex')}.pdf-part`,
  );
}

/**
 * Writes `pdf` to `target`, a new file, by way of a temporary one that
 * `check` must accept first; a check that fails throws, and nothing is left
 * behind. `check` gets the temporary file's path, and throws to turn it
 * away.
 */
export async function writeChecked(
  pdf: PdfDocument,
  target: string,
  check: (file: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const temporary = temporaryName(target);
  try {
    const buffer = pdf.saveToBuffer({ ...SAVE_OPTIONS });
    try {
      // `wx`: the name is new, so a file already there is never written
      // over. The bytes are the engine's own, so they are written before
      // anything else can run in the engine and move them.
      await writeFile(temporary, buffer.asUint8Array(), { flag: 'wx' });
    } finally {
      buffer.destroy();
    }
    stopIfCancelled(signal);
    await check(temporary);
    stopIfCancelled(signal);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {
      // It may never have been made; there is nothing more to do.
    });
    throw tooBigInstead(error);
  }
}

/**
 * Writes `bytes`, a whole PDF already made, to `target` as `writeChecked`
 * writes one: by way of a temporary file that `check` must accept first,
 * leaving nothing behind if it doesn't. For work that has to see how big a
 * file is before choosing to keep it.
 */
export async function writeBytesChecked(
  bytes: Uint8Array,
  target: string,
  check: (file: string) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const temporary = temporaryName(target);
  try {
    await writeFile(temporary, bytes, { flag: 'wx' });
    stopIfCancelled(signal);
    await check(temporary);
    stopIfCancelled(signal);
    await rename(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {
      // It may never have been made; there is nothing more to do.
    });
    throw tooBigInstead(error);
  }
}
