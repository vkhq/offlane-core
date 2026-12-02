// SPDX-License-Identifier: GPL-3.0-or-later
// What Summarize says when it can't do what was asked, or left something
// out: the person's words for each of the engine's reasons, never its own
// message, which is for logs. Pure, so tests read it as the handler does.
import type { HelperErrorCode } from '../../../shared/helper/protocol';

/** What a document with no words in it is told. */
export const NO_WORDS = 'There are no words in this document to summarize.';

/** What is said when the model declined every part of the document. */
export const DECLINED =
  'The model declined to summarize this document. Nothing was saved.';

/** What is said when a part stays too long for the model even cut down. */
export const TOO_LONG =
  'This document has a passage too long for the model to read. Split it into smaller documents first.';

/** Said under a summary missing parts the model declined:
 *  "1 part of 14 couldn’t be summarized." */
export function declinedNote(declined: number, parts: number): string | null {
  if (declined <= 0) return null;
  const noun = declined === 1 ? 'part' : 'parts';
  return `${declined} ${noun} of ${parts} couldn’t be summarized.`;
}

/** What to say when the engine stopped with `code`. */
export function summarizeProblem(code: HelperErrorCode): string {
  switch (code) {
    case 'not-enabled':
      return 'Summarize uses Apple Intelligence, which is turned off.';
    case 'not-eligible':
      return 'Summarize needs a Mac with Apple silicon.';
    case 'model-not-ready':
      return 'Apple Intelligence is still getting ready on this Mac. Try again in a few minutes.';
    case 'unsupported-os':
      return 'Summarize needs macOS 26 or later.';
    case 'refused-by-model':
      return DECLINED;
    case 'too-long':
      return TOO_LONG;
    case 'cancelled':
      return 'Cancelled.';
    default:
      return 'This document couldn’t be summarized. Try again, or choose another engine under Engine.';
  }
}
