// SPDX-License-Identifier: GPL-3.0-or-later
// When text recognition is tried once more by itself, for everything that
// reads text in pictures (Extract Text, captures, screenshots and the
// screen): when the recognizer, not the picture, was the trouble. macOS's
// can fail while it is still getting ready, as after an update or on a Mac
// short of memory, and a moment later read the same picture well. No
// Electron import, so unit tests can load it.
import { setTimeout as wait } from 'node:timers/promises';

import type {
  HelperRequests,
  HelperResults,
} from '../../shared/helper/protocol';
import {
  HELPER_TOO_LONG,
  HelperError,
  type HelperRunOptions,
} from '../helper/run';
import { runEngine } from './index';

/** How long is waited before the second try: long enough for a recognizer
 *  that was getting ready to have moved on. */
export const RECOGNIZE_AGAIN_MS = 1500;

/** What macOS's errors name when its recognizer couldn't be loaded or
 *  started: the parts of macOS that load and run its models, or the place
 *  Vision runs one in. None is named for a picture it can't read. */
const RECOGNIZER_AT_FAULT = /e5rt|com\.apple\.CoreML|inference context/i;

/**
 * Whether `error` says the recognizer wasn't ready, rather than that the
 * picture can't be read, the run was cancelled or the engine isn't there.
 * macOS's own words are in what the helper wrote to stderr; its message
 * says only that it failed. A failure that names nothing isn't one: the
 * picture may be why. Nor is a request that ran out of time, whatever was
 * written before: it has already waited for as long as a recognizer that is
 * getting ready is given, and the person would wait all of it again.
 */
export function recognizerNotReady(error: unknown): error is HelperError {
  if (!(error instanceof HelperError)) return false;
  if (error.code === 'model-not-ready') return true;
  return (
    error.code === 'failed' &&
    error.message !== HELPER_TOO_LONG &&
    RECOGNIZER_AT_FAULT.test(`${error.message}\n${error.stderr}`)
  );
}

/** Waits before the second try. Cancelling cuts it short, and rejects as a
 *  cancelled request does. */
export async function waitToRecognizeAgain(
  signal: AbortSignal | undefined,
): Promise<void> {
  try {
    await wait(RECOGNIZE_AGAIN_MS, undefined, { signal });
  } catch {
    // Only cancelling ends the wait early.
    throw new HelperError('cancelled', 'Cancelled.');
  }
}

/**
 * Has the text engine `choice` recognize the text in `input`'s pictures,
 * as runEngine does. When the recognizer wasn't ready, the same request is
 * made once more, by a helper of its own, after a short wait that
 * cancelling cuts short; `onAgain` is told the first failure before the
 * wait. A second failure is the caller's, as any other is.
 */
export async function recognizeText(
  choice: string,
  input: HelperRequests['recognize-text'],
  options: HelperRunOptions = {},
  onAgain?: (error: HelperError) => void | Promise<void>,
): Promise<HelperResults['recognize-text']> {
  const request = { command: 'recognize-text', input } as const;
  const { signal } = options;
  try {
    return await runEngine('text', choice, request, options);
  } catch (error) {
    if (signal?.aborted || !recognizerNotReady(error)) throw error;
    await onAgain?.(error);
  }
  await waitToRecognizeAgain(signal);
  return runEngine('text', choice, request, options);
}
