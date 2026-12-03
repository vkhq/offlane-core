// SPDX-License-Identifier: GPL-3.0-or-later
// What Transcribe, and Burn In Subtitles when it hears its subtitles, say
// when the speech engine can't do what was asked: the person's words for
// each of the engine's reasons, never its own message, which is for logs.
// Pure, so tests read it as the handlers do.
import type { HelperErrorCode, LanguageStatus } from '../helper/protocol';
import { languageLabel } from '../helper/reasons';

/** Why speech in `language` can't be transcribed yet, from what the engine
 *  says of it; null once it is on this Mac. */
export function languageProblem(
  language: string,
  status: LanguageStatus,
): string | null {
  const name = languageLabel(language);
  switch (status) {
    case 'installed':
      return null;
    case 'downloadable':
      return `${name} speech isn’t on this Mac yet. Download it from Apple (about 200 MB). Nothing of yours is sent.`;
    default:
      return `${name} speech can’t be transcribed on this Mac.`;
  }
}

/** What to say when the engine stopped with `code` while transcribing
 *  speech in `language`. */
export function transcribeProblem(
  code: HelperErrorCode,
  language: string,
): string {
  switch (code) {
    case 'language-missing':
      return languageProblem(language, 'downloadable')!;
    case 'language-unsupported':
      return languageProblem(language, 'unsupported')!;
    case 'unreadable':
      return 'macOS couldn’t read the sound in this file.';
    case 'too-long':
      return 'This recording is too long to transcribe in one go. Trim it into parts first.';
    case 'unsupported-os':
    case 'not-enabled':
    case 'not-eligible':
    case 'model-not-ready':
      return 'macOS’s speech recognition isn’t available on this Mac. Choose another engine under Engine.';
    case 'cancelled':
      return 'Cancelled.';
    default:
      return 'macOS couldn’t transcribe this file. Try again, or choose another engine under Engine.';
  }
}

/** What a file with no sound in it is told. */
export const NO_SOUND = 'This file has no sound to transcribe.';

/** What a file in which no words were heard is told. */
export const NO_SPEECH = 'No speech was heard in this file.';

/** The longest sound transcribed in one go, in seconds. Longer would pass
 *  the longest a request to the engine may take on a slow Mac, and its
 *  sound alone would fill gigabytes of disk while it is heard. */
export const MAX_SPEECH_SECONDS = 8 * 60 * 60;

/** A length as hours and minutes, or minutes: "10 hours 5 minutes". */
function hoursOf(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  const count = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;
  if (h === 0) return count(m, 'minute');
  return m === 0
    ? count(h, 'hour')
    : `${count(h, 'hour')} ${count(m, 'minute')}`;
}

/** Why sound `seconds` long can't be transcribed in one go, in words; null
 *  when it can, or its length isn't known. */
export function speechTooLong(seconds: number | null): string | null {
  if (seconds === null || !(seconds > MAX_SPEECH_SECONDS)) return null;
  return `This file’s sound is ${hoursOf(seconds)} long. Up to ${hoursOf(MAX_SPEECH_SECONDS)} is transcribed at a time: trim it into parts first.`;
}
