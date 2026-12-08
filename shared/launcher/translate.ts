// SPDX-License-Identifier: GPL-3.0-or-later
// Translate in the launcher: a view that translates what is typed, a
// moment after the typing stops. Here are its rules only: which language
// is asked for, what swapping does, how a saved pair is named and kept,
// what is said when it can't be done, and the wait itself. The service
// does the work and a face draws the rows. No Electron, Node or React
// imports, so main, the launcher's pages and the unit tests all load it.
import type { HelperErrorCode } from '../helper/protocol';
import { languageLabel, orderChoices } from '../helper/reasons';

/** The command that opens the view. */
export const TRANSLATE_COMMAND = {
  id: 'command:translate',
  title: 'Translate',
  keywords: ['translation', 'language', 'languages', 'dictionary'],
} as const;

/** How long after the last key a translation is asked for. */
export const TRANSLATE_WAIT_MS = 250;

/** The most text the view takes, in characters: a few paragraphs. */
export const MAX_TRANSLATE_TEXT = 5000;

/** The most of a translation a row's side pane is handed. */
export const MAX_TRANSLATION_SHOWN = 20_000;

/** The most pairs that can be saved as commands. */
export const MAX_TRANSLATE_PAIRS = 50;

/** The view's one row: the translation, or why there is none. */
export const TRANSLATION_ID = 'translation:result';

/** The filter's label, and the title of the list the source is chosen
 *  from. */
export const TO_LABEL = 'To';
export const FROM_TITLE = 'Translate From';

/** What the source is called while it is still to be found. */
export const DETECT_LANGUAGE = 'Detect Language';

/** A language code as engines give them: "fr", "zh-Hant", "en-GB". */
const LANGUAGE = /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/;

export const isTranslateLanguage = (value: unknown): value is string =>
  typeof value === 'string' && LANGUAGE.test(value);

/** A code's language, without region or script: "en-GB" → "en". */
const base = (code: string) => code.split('-')[0].toLowerCase();

/** Whether two codes are one language, whatever the region. */
export const sameTongue = (a: string, b: string) => base(a) === base(b);

// ---- Rows of the list a source is chosen from

const FROM_START = 'translation:from:';

/** What a row of that list stands for: a language, or detecting it. */
export const AUTO_SOURCE = 'auto';

export const sourceRowId = (language: string | null) =>
  FROM_START + (language ?? AUTO_SOURCE);

/** The language a row's id names (null to detect it); undefined for an
 *  id that isn't one of these rows. */
export function sourceRowOf(itemId: string): string | null | undefined {
  if (!itemId.startsWith(FROM_START)) return undefined;
  const written = itemId.slice(FROM_START.length);
  if (written === AUTO_SOURCE) return null;
  return isTranslateLanguage(written) ? written : undefined;
}

// ---- Saved pairs

/** Two languages saved as a command: "English to German". */
export interface TranslatePair {
  from: string;
  to: string;
}

const PAIR_START = 'translate-pair:';

/** A pair's item id, which names its languages and nothing else, so it is
 *  found again by the same id on any day. */
export const pairItemId = ({ from, to }: TranslatePair) =>
  `${PAIR_START}${from}:${to}`;

/** The pair an item id names; null for any other id. */
export function pairOf(itemId: string): TranslatePair | null {
  if (!itemId.startsWith(PAIR_START)) return null;
  const parts = itemId.slice(PAIR_START.length).split(':');
  if (parts.length !== 2) return null;
  const [from, to] = parts;
  return isPair({ from, to }) ? { from, to } : null;
}

const isPair = (pair: { from: unknown; to: unknown }): pair is TranslatePair =>
  isTranslateLanguage(pair.from) &&
  isTranslateLanguage(pair.to) &&
  !sameTongue(pair.from, pair.to);

/** A pair's name: "English to German". */
export const pairTitle = ({ from, to }: TranslatePair) =>
  `${languageLabel(from)} to ${languageLabel(to)}`;

/** What the launcher keeps for Translate: the language last translated
 *  into, and the pairs saved. Never what was translated. */
export interface TranslateKept {
  to?: string;
  pairs: TranslatePair[];
}

/** What was kept, as read from a file, which is untrusted: each pair once,
 *  both of its languages codes, and no more than there may be. */
export function readTranslateKept(read: unknown): TranslateKept {
  const kept: TranslateKept = { pairs: [] };
  if (!read || typeof read !== 'object') return kept;
  const { to, pairs } = read as { to?: unknown; pairs?: unknown };
  if (isTranslateLanguage(to)) kept.to = to;
  if (!Array.isArray(pairs)) return kept;
  const seen = new Set<string>();
  for (const entry of pairs as unknown[]) {
    if (kept.pairs.length >= MAX_TRANSLATE_PAIRS) break;
    if (!entry || typeof entry !== 'object') continue;
    const { from, to: into } = entry as { from?: unknown; to?: unknown };
    const pair = { from, to: into };
    if (!isPair(pair)) continue;
    const id = pairItemId(pair);
    if (seen.has(id)) continue;
    seen.add(id);
    kept.pairs.push({ from: pair.from, to: pair.to });
  }
  return kept;
}

// ---- The languages of a view

/** What a view translates: the text, and between which languages. */
export interface TranslateState {
  text: string;
  /** The source the person chose; null while it is detected. */
  picked: string | null;
  /** The source found for the text translated last, while none is chosen. */
  detected: string | null;
  to: string;
}

/**
 * The source a translation is asked for with: the one the person chose,
 * and then nothing is detected however the text changes; else null, which
 * has the engine detect it.
 */
export const sourceToAsk = (state: Pick<TranslateState, 'picked'>) =>
  state.picked;

/** The state once an engine has said which language the text was in:
 *  kept only while the person has chosen none. */
export function afterAnswer(
  state: TranslateState,
  from: string,
): TranslateState {
  return state.picked === null ? { ...state, detected: from } : state;
}

/** The source as it stands: chosen, else as found last. */
export const sourceOf = (state: TranslateState) =>
  state.picked ?? state.detected;

/**
 * The state with its languages swapped, the translation becoming the text
 * to translate back. The source is then a chosen one: both languages are
 * known. Null while the source isn't known, as there is nothing to swap.
 */
export function swapLanguages(
  state: TranslateState,
  translation: string,
): TranslateState | null {
  const from = sourceOf(state);
  if (!from || sameTongue(from, state.to)) return null;
  return {
    text: translation.slice(0, MAX_TRANSLATE_TEXT),
    picked: state.to,
    detected: null,
    to: from,
  };
}

/**
 * The source assumed for text too short to tell (a word or two): the
 * first of `candidates` (the one found last, then the person's own
 * languages) that an engine translates and that isn't the language asked
 * for. Null if there is none.
 */
export function assumedSource(
  to: string,
  candidates: readonly (string | null | undefined)[],
  languages: readonly string[],
): string | null {
  for (const candidate of candidates) {
    if (!candidate || sameTongue(candidate, to)) continue;
    const found =
      languages.find((code) => code === candidate) ??
      languages.find((code) => sameTongue(code, candidate));
    if (found && !sameTongue(found, to)) return found;
  }
  return null;
}

/** The language a view translates into at first: the one used last while
 *  it is still offered, else the person's own first. */
export function firstTarget(
  languages: readonly string[],
  preferred: readonly string[],
  remembered?: string,
): string | null {
  if (remembered && languages.includes(remembered)) return remembered;
  return orderChoices(languages, preferred)[0] ?? null;
}

/** The languages as a picker lists them: the person's own first. */
export const languageOptions = (
  languages: readonly string[],
  preferred: readonly string[],
): { value: string; label: string }[] =>
  orderChoices(languages, preferred).map((code) => ({
    value: code,
    label: languageLabel(code),
  }));

/** What identifies a translation: the same text between the same
 *  languages needs no second asking. */
export const translationKey = ({ text, picked, to }: TranslateState) =>
  JSON.stringify([text.trim(), picked, to]);

// ---- Words

/** A row's title for a translation: its start, on one line. */
export function translationTitle(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** "French → English", under a row: the source as found, chosen or
 *  assumed, or that it is still to be detected. */
export function directionLine(state: TranslateState, assumed = false): string {
  const from = sourceOf(state);
  const source = !from
    ? DETECT_LANGUAGE
    : state.picked
      ? languageLabel(from)
      : `${languageLabel(from)} (${assumed ? 'Assumed' : 'Detected'})`;
  return `${source} → ${languageLabel(state.to)}`;
}

/** Said when no engine can translate now. */
export const TRANSLATE_NOT_READY =
  'Translation isn’t set up on this Mac yet. Open the Translate tool to set it up.';

/** Said of a selection too long to start with. */
export const SELECTION_TOO_LONG = `The selected text is too long to translate here: ${MAX_TRANSLATE_TEXT.toLocaleString('en-GB')} characters at most.`;

/** Said when the source can't be told and none can be assumed. */
export const CHOOSE_SOURCE =
  'The language couldn’t be told. Choose it with Translate From….';

/** Said when both languages are one. */
export const sameLanguages = (to: string) =>
  `From and To are both ${languageLabel(to)}. Choose another language.`;

/**
 * Why a translation couldn't be made, in the person's words, from the
 * engine's reason; null for one that was only let go of. `downloaded`
 * says whether the engine's languages are models downloaded in Offlane,
 * or macOS's own, added in System Settings.
 */
export function translateFailure(
  code: HelperErrorCode | null,
  from: string | null,
  to: string,
  downloaded: boolean,
): string | null {
  switch (code) {
    case 'cancelled':
      return null;
    case 'language-missing':
      if (!from) return CHOOSE_SOURCE;
      return downloaded
        ? `${languageLabel(from)} to ${languageLabel(to)} isn’t downloaded yet. Add it in the Translate tool, under To.`
        : `Add ${languageLabel(from)} and ${languageLabel(to)} in System Settings › General › Language & Region › Translation Languages.`;
    case 'language-unsupported':
      return from
        ? `${languageLabel(from)} can’t be translated to ${languageLabel(to)} on this Mac.`
        : CHOOSE_SOURCE;
    case 'too-long':
      return 'That is too long to translate in one go.';
    case 'unsupported-os':
    case 'not-enabled':
    case 'not-eligible':
    case 'model-not-ready':
    case 'unreadable':
      return TRANSLATE_NOT_READY;
    default:
      return 'That couldn’t be translated. Try again.';
  }
}

// ---- The wait

export interface WaitTimers {
  set: (fn: () => void, ms: number) => unknown;
  clear: (timer: unknown) => void;
}

const realTimers: WaitTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * Calls a function once typing has stopped for a while: each call starts
 * the wait again, so only the last of a run of keys is acted on.
 */
export class Debounce {
  private waiting: unknown = null;

  constructor(
    private readonly fn: () => void,
    private readonly ms: number = TRANSLATE_WAIT_MS,
    private readonly timers: WaitTimers = realTimers,
  ) {}

  /** Starts the wait, or starts it again. */
  call(): void {
    this.cancel();
    this.waiting = this.timers.set(() => {
      this.waiting = null;
      this.fn();
    }, this.ms);
  }

  /** Whether a call is still to come. */
  pending(): boolean {
    return this.waiting !== null;
  }

  /** Calls it now, if a call was still to come. */
  flush(): void {
    if (this.waiting === null) return;
    this.cancel();
    this.fn();
  }

  /** Drops the call still to come. */
  cancel(): void {
    if (this.waiting === null) return;
    this.timers.clear(this.waiting);
    this.waiting = null;
  }
}
