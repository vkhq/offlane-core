// SPDX-License-Identifier: GPL-3.0-or-later
// What Transcribe says when its engine can't do what was asked: the
// person's words for each of the engine's reasons, never its own message,
// which is for logs. Pure, so tests read it as the handler does.
import { languageLabel } from '../../../shared/helper/reasons';
import type {
  HelperErrorCode,
  LanguageStatus,
} from '../../../shared/helper/protocol';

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
