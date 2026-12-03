// SPDX-License-Identifier: GPL-3.0-or-later
// Why a tool can't run on this Mac, in words, from what the Mac can do and
// what the tool needs; and the languages its options may offer. Main works
// these out and gives the page only the words, the action and the lists,
// never the raw capabilities. No Electron, Node or React imports.

import type { Capabilities } from './protocol';

/** What a tool may need of macOS, as its manifest's `needs` lists it. */
export type HelperNeed =
  | 'text'
  | 'subject'
  | 'speech'
  | 'translation'
  | 'model';

export const HELPER_NEEDS: readonly HelperNeed[] = [
  'text',
  'subject',
  'speech',
  'translation',
  'model',
];

export const isHelperNeed = (value: unknown): value is HelperNeed =>
  HELPER_NEEDS.includes(value as HelperNeed);

/** The first macOS that can do each: the words "needs macOS 26" use it. */
export const FIRST_MACOS: Record<HelperNeed, string> = {
  text: '12',
  subject: '14',
  speech: '26',
  translation: '26.4',
  model: '26',
};

/** What main knows of this Mac: still asking, couldn't find out, or known. */
export type MacState =
  | { status: 'checking' }
  | { status: 'unknown' }
  | { status: 'known'; capabilities: Capabilities };

/** What a reason's one button does. Settings are opened by main from a
 *  fixed list, never from anything the page sends. */
export type ReasonAction =
  | 'software-update'
  | 'intelligence-settings'
  | 'translation-settings'
  | 'try-again'
  | 'download-language';

/** The actions that open a pane of System Settings. */
export const SETTINGS_ACTIONS = [
  'software-update',
  'intelligence-settings',
  'translation-settings',
] as const satisfies readonly ReasonAction[];

export type SettingsAction = (typeof SETTINGS_ACTIONS)[number];

export const isSettingsAction = (value: unknown): value is SettingsAction =>
  SETTINGS_ACTIONS.includes(value as SettingsAction);

/** Each action's button title. */
export const ACTION_TITLES: Record<ReasonAction, string> = {
  'software-update': 'Software Update',
  'intelligence-settings': 'Open Apple Intelligence Settings',
  'translation-settings': 'Open Settings',
  'try-again': 'Try Again',
  'download-language': 'Download',
};

export type ReasonCode =
  | 'checking'
  | 'unknown'
  | 'macos-too-old'
  | 'not-enabled'
  | 'not-eligible'
  | 'model-not-ready'
  | 'unavailable'
  | 'language-missing'
  | 'language-unsupported'
  | 'translation-language-missing'
  /** macOS's engine can't read a file the tool was given. */
  | 'unreadable-file'
  /** A downloaded engine needs more memory than this Mac has. */
  | 'not-enough-memory';

/** Why a tool can't run now, in words, and the one thing to do about it. */
export type Reason = {
  code: ReasonCode;
  words: string;
  action: ReasonAction | null;
};

/** The words while the Mac is being asked. */
export const CHECKING = 'Checking what this Mac can do…';

/** A version's numbers ("15.5" → [15, 5]), or null if it isn't one. */
function versionParts(version: string): number[] | null {
  if (!/^\d{1,4}(\.\d{1,4}){0,3}$/.test(version)) return null;
  return version.split('.').map(Number);
}

/** Whether `version` is older than `than`; null if either isn't one. */
export function olderThan(version: string, than: string): boolean | null {
  const [a, b] = [versionParts(version), versionParts(than)];
  if (!a || !b) return null;
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const [x, y] = [a[i] ?? 0, b[i] ?? 0];
    if (x !== y) return x < y;
  }
  return false;
}

const tooOld = (name: string, need: HelperNeed, macos: string): Reason => ({
  code: 'macos-too-old',
  words: `${name} needs macOS ${FIRST_MACOS[need]} or later. This Mac has macOS ${macos}.`,
  action: 'software-update',
});

/** Why `need` can't be met on a Mac with `capabilities`; null if it can. */
function needReason(
  name: string,
  need: HelperNeed,
  capabilities: Capabilities,
): Reason | null {
  const { macos } = capabilities;
  // Too old is said only when the Mac's version shows it; otherwise the
  // Mac is new enough and something else is missing.
  const old = olderThan(macos, FIRST_MACOS[need]) === true;
  if (need === 'model') {
    switch (capabilities.model.availability) {
      case 'available':
        return null;
      case 'not-enabled':
        return {
          code: 'not-enabled',
          words: `${name} uses Apple Intelligence, which is turned off.`,
          action: 'intelligence-settings',
        };
      case 'not-eligible':
        return {
          code: 'not-eligible',
          words: `${name} needs a Mac with Apple silicon.`,
          action: null,
        };
      case 'not-ready':
        return {
          code: 'model-not-ready',
          words:
            'Apple Intelligence is still getting ready on this Mac. Try again in a few minutes.',
          action: 'try-again',
        };
      default:
        return old ? tooOld(name, need, macos) : unavailable(name);
    }
  }
  const area = capabilities[need];
  // A language tool with no language to work in can't run either.
  const empty = 'languages' in area && area.languages.length === 0;
  if (area.available && !empty) return null;
  return old ? tooOld(name, need, macos) : unavailable(name);
}

const unavailable = (name: string): Reason => ({
  code: 'unavailable',
  words: `${name} can’t run on this Mac.`,
  action: null,
});

/**
 * Why the tool called `name`, which needs `needs`, can't run on this Mac;
 * null if it can, or needs nothing of macOS. While the Mac is being asked,
 * it says so; if it couldn't be asked, it offers to ask again.
 */
export function toolReason(
  name: string,
  needs: readonly HelperNeed[],
  state: MacState,
): Reason | null {
  if (needs.length === 0) return null;
  if (state.status === 'checking') {
    return { code: 'checking', words: CHECKING, action: null };
  }
  if (state.status === 'unknown') {
    return {
      code: 'unknown',
      words: `Offlane couldn’t find out whether this Mac can run ${name}.`,
      action: 'try-again',
    };
  }
  for (const need of needs) {
    const reason = needReason(name, need, state.capabilities);
    if (reason) return reason;
  }
  return null;
}

/** Whether two codes are the same, however their letters are cased. */
const sameCode = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Why speech in `language` can't be transcribed yet: not a language this
 * Mac knows, or not downloaded from Apple yet; null if it can.
 */
export function speechLanguageReason(
  language: string,
  speech: Pick<Capabilities['speech'], 'languages' | 'installed'>,
): Reason | null {
  const name = languageLabel(language);
  if (!speech.languages.some((one) => sameCode(one, language))) {
    return {
      code: 'language-unsupported',
      words: `${name} speech can’t be transcribed on this Mac.`,
      action: null,
    };
  }
  if (speech.installed.some((one) => sameCode(one, language))) return null;
  return {
    code: 'language-missing',
    words: `${name} speech isn’t on this Mac yet. Download it from Apple (about 200 MB). Nothing of yours is sent.`,
    action: 'download-language',
  };
}

/** What to do when a translation language isn't on this Mac: macOS adds
 *  them in its own settings, which the app only opens. */
export const translationLanguageReason = (language: string): Reason => ({
  code: 'translation-language-missing',
  words: `Add ${languageLabel(language)} in System Settings › General › Language & Region › Translation Languages.`,
  action: 'translation-settings',
});

// The languages options may offer.

/** Where a `macChoice` option's choices come from. */
export type MacChoiceSource =
  | 'text-languages'
  | 'speech-languages'
  | 'translation-languages';

export const MAC_CHOICE_SOURCES: readonly MacChoiceSource[] = [
  'text-languages',
  'speech-languages',
  'translation-languages',
];

/** Each source's list, as this Mac has it; none while it isn't known. */
export type MacChoices = Partial<Record<MacChoiceSource, readonly string[]>>;

/** The lists a Mac's capabilities give its options: none for an area it
 *  can't do, so nothing in it can be chosen. */
export function macChoices(state: MacState): MacChoices {
  if (state.status !== 'known') return {};
  const { text, speech, translation } = state.capabilities;
  return {
    'text-languages': text.available ? text.languages : [],
    'speech-languages': speech.available ? speech.languages : [],
    'translation-languages': translation.available ? translation.languages : [],
  };
}

/** Names the language data of Chromium, and so of the app's pages, leaves
 *  out, for languages a downloaded engine lists (Whisper's). */
const UNNAMED: Readonly<Record<string, string>> = {
  ba: 'Bashkir',
  bo: 'Tibetan',
};

const names = new Intl.DisplayNames(['en-GB'], {
  type: 'language',
  style: 'short',
  languageDisplay: 'standard',
});

/** A language code as the app's words name it: "fr" → "French", "en-US" →
 *  "English (US)"; the code itself when it has no name. */
export function languageLabel(code: string): string {
  try {
    const name = names.of(code);
    return name && name !== code ? name : (UNNAMED[code] ?? code);
  } catch {
    return code;
  }
}

/** A code's language, without region or script: "en-GB" → "en". */
const base = (code: string) => code.split(/[-_]/)[0].toLowerCase();

/**
 * The choice a person most likely wants of `list`, from the languages they
 * read (`preferred`, the system's order): the first that is one of theirs
 * exactly, then the first in the same language, else the first in the
 * list; null for an empty list.
 */
export function firstChoice(
  list: readonly string[],
  preferred: readonly string[],
): string | null {
  for (const want of preferred) {
    const exact = list.find((code) => sameCode(code, want));
    if (exact) return exact;
  }
  for (const want of preferred) {
    const near = list.find((code) => base(code) === base(want));
    if (near) return near;
  }
  return list[0] ?? null;
}

/** `list` as a menu shows it: the person's own languages first (in their
 *  order), then the rest by name. */
export function orderChoices(
  list: readonly string[],
  preferred: readonly string[],
): string[] {
  const rank = (code: string) => {
    const at = preferred.findIndex((want) => base(want) === base(code));
    return at === -1 ? preferred.length : at;
  };
  return [...new Set(list)].sort(
    (a, b) =>
      rank(a) - rank(b) || languageLabel(a).localeCompare(languageLabel(b)),
  );
}

// What the page is given.

/** A tool, as main reasons about it. */
export type NeedingTool = {
  id: string;
  name: string;
  needs: readonly HelperNeed[];
};

/**
 * What a page is told of this Mac: whether it is known, the lists its
 * options offer, the speech languages already downloaded, and, by tool id,
 * why each tool that needs macOS can't run (none for those that can).
 */
export type MacView = {
  status: MacState['status'];
  choices: MacChoices;
  speechInstalled: readonly string[];
  reasons: Record<string, Reason>;
};

/** The view of `state` for the page, for `tools`. */
export function macView(state: MacState, tools: readonly NeedingTool[]) {
  const reasons: Record<string, Reason> = {};
  for (const tool of tools) {
    const reason = toolReason(tool.name, tool.needs, state);
    if (reason) reasons[tool.id] = reason;
  }
  return {
    status: state.status,
    choices: macChoices(state),
    speechInstalled:
      state.status === 'known' && state.capabilities.speech.available
        ? state.capabilities.speech.installed
        : [],
    reasons,
  } satisfies MacView;
}

export const MAC_IPC = {
  /** page → main: the MacView now. */
  view: 'mac:view',
  /** page → main: ask the Mac again (Try Again). */
  recheck: 'mac:recheck',
  /** page → main: open the pane of System Settings an action names. */
  openSettings: 'mac:open-settings',
  /** page → main: download a speech language from Apple (Download). */
  installSpeech: 'mac:install-speech',
  /** main → page: the MacView has changed. */
  changed: 'mac:changed',
} as const;

/** What the main window's preload exposes as `window.mac`. */
export interface MacApi {
  view(): Promise<MacView>;
  recheck(): Promise<void>;
  openSettings(action: SettingsAction): Promise<void>;
  /** Downloads speech in `language` from Apple, which the person asked
   *  for; resolves once it is on this Mac. */
  installSpeechLanguage(language: string): Promise<void>;
  onChanged(listener: (view: MacView) => void): () => void;
}
