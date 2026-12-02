// SPDX-License-Identifier: GPL-3.0-or-later
// What Translate says when it can't do what was asked: the person's words
// for each of the engine's reasons, never its own message, which is for
// logs. Pure, so tests read it as the handler does.
import { languageLabel } from '../../../shared/helper/reasons';
import type {
  HelperErrorCode,
  LanguageStatus,
} from '../../../shared/helper/protocol';

/** Where macOS adds the languages it translates between. */
const SETTINGS =
  'System Settings › General › Language & Region › Translation Languages';

/** The first part of a language code, which says the language whatever
 *  the region or script: "fr" of "fr-CA". */
export const baseLanguage = (code: string) => code.split('-')[0].toLowerCase();

/** Why text can't be translated from `from` to `to` yet, from what the
 *  engine says of the pair; null once both are on this Mac. */
export function pairProblem(
  from: string,
  to: string,
  status: LanguageStatus,
): string | null {
  switch (status) {
    case 'installed':
      return null;
    case 'downloadable':
      return `Add ${languageLabel(from)} and ${languageLabel(to)} in ${SETTINGS}.`;
    default:
      return `This Mac can’t translate from ${languageLabel(from)} to ${languageLabel(to)}.`;
  }
}

/** What to say when the engine stopped with `code` while translating into
 *  `to`, from `from` (null while it was still to be detected). */
export function translateProblem(
  code: HelperErrorCode,
  from: string | null,
  to: string,
): string {
  switch (code) {
    case 'language-missing':
      return from
        ? pairProblem(from, to, 'downloadable')!
        : `Add this document’s language and ${languageLabel(to)} in ${SETTINGS}, or choose its language under From.`;
    case 'language-unsupported':
      return from
        ? pairProblem(from, to, 'unsupported')!
        : `This Mac can’t translate this document’s language to ${languageLabel(to)}, or couldn’t tell what it is. Choose it under From.`;
    case 'too-long':
      return 'This document is too long to translate in one go. Split it into parts first.';
    case 'unsupported-os':
    case 'not-enabled':
    case 'not-eligible':
    case 'model-not-ready':
      return 'macOS’s translation isn’t available on this Mac. Choose another engine under Engine.';
    case 'cancelled':
      return 'Cancelled.';
    default:
      return 'macOS couldn’t translate this document. Try again, or choose another engine under Engine.';
  }
}

/** What is said when From and To are one language. */
export const sameLanguage = (to: string) =>
  `From and To are both ${languageLabel(to)}. Choose another language under To.`;

/** What is said when the document turns out to be in the language it was
 *  to be translated into. */
export const alreadyIn = (to: string) =>
  `This document is already in ${languageLabel(to)}.`;

/** What a document with no words in it is told. */
export const NO_WORDS = 'There are no words in this document to translate.';

/** Said under a translation of a document whose layout can't be kept:
 *  Word, RTF, HTML, OpenDocument and PDF files come out as plain text. */
export const LAYOUT_NOTE = 'Saved as text: the document’s layout isn’t kept.';

/** The button's words: "Translate to French". */
export const translateAction = (to: string) =>
  to ? `Translate to ${languageLabel(to)}` : 'Translate';
