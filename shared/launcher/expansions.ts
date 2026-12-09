// SPDX-License-Identifier: GPL-3.0-or-later
// Typed Expansions: a snippet's keyword, typed in any app, replaced by the
// snippet. What is decided here, as pure functions: the settings, the
// triggers the input monitor watches for, which match is which snippet and
// how its letters follow the keyword's, which apps it is off in, how many
// presses of ⌫ take back what was typed, and what the expansion puts on
// the clipboard. Also the order a screen carries an expansion out in, so
// that the clipboard is always put back. No Electron, Node or React imports.
import {
  type ExpansionTrigger,
  INPUT_LIMITS,
  isWordChar,
} from '../input/rules';
import type { Effect, ExpansionContent, ExpansionKey } from './effects';
import type { FormField, FormValues } from './views';
import {
  changeCase,
  type LetterCase,
  renderMarks,
  type SnippetFormat,
} from './richText';
import { cursorBack } from './snippets';

// ---- Settings

/** When a keyword is expanded: once a space, tab or return follows it,
 *  once a space does, or as its last character is typed. */
export const EXPANSION_WHEN = ['delimiter', 'space', 'now'] as const;
export type ExpansionWhen = (typeof EXPANSION_WHEN)[number];

/** How a keyword's letters must be typed: as saved; as saved, all small,
 *  with a capital first, or all capitals; or any of those, the expansion's
 *  letters then following the keyword's. */
export const EXPANSION_CASES = ['adapt', 'any', 'exact'] as const;
export type ExpansionCase = (typeof EXPANSION_CASES)[number];

/** Apps whose typing is a command line: expanding there could run
 *  something, so it is off in them unless turned on. By bundle id. */
export const TERMINAL_APPS: readonly string[] = [
  'com.apple.Terminal',
  'com.googlecode.iterm2',
  'net.kovidgoyal.kitty',
  'org.alacritty',
  'com.github.wez.wezterm',
  'com.mitchellh.ghostty',
];

/** The most apps it can be turned off in by name, so that with the
 *  terminals they fit the input monitor's limit. */
export const MAX_OFF_IN = INPUT_LIMITS.apps - TERMINAL_APPS.length;

export interface ExpansionSettings {
  when: ExpansionWhen;
  letters: ExpansionCase;
  /** Apps it is off in, by bundle id. */
  offIn: string[];
  /** Whether it works in the terminal apps too. */
  inTerminals: boolean;
}

/** Its settings, as the Tweaks pane shows them. */
export const EXPANSION_OPTIONS: FormField[] = [
  {
    id: 'when',
    label: 'Expand',
    kind: 'dropdown',
    value: 'delimiter',
    options: [
      { value: 'delimiter', label: 'After a space, tab or return' },
      { value: 'space', label: 'After a space' },
      { value: 'now', label: 'As soon as it’s typed' },
    ],
  },
  {
    id: 'letters',
    label: 'Capitals',
    kind: 'dropdown',
    value: 'adapt',
    options: [
      { value: 'adapt', label: 'Follow the keyword’s capitals' },
      { value: 'any', label: 'Keep the snippet’s own' },
      { value: 'exact', label: 'Type the keyword exactly' },
    ],
  },
  {
    id: 'offIn',
    label: 'Off In',
    kind: 'tags',
    value: '',
    placeholder: 'com.apple.Notes',
  },
  {
    id: 'inTerminals',
    label: 'Expand in Terminal apps',
    kind: 'checkbox',
    value: false,
  },
];

const BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/;

export const isBundleId = (value: string): boolean => BUNDLE_ID.test(value);

/** Settings from the tweak's values, which were checked against the
 *  fields above; anything unknown falls back to how it starts. */
export function readExpansionSettings(values: FormValues): ExpansionSettings {
  const when = EXPANSION_WHEN.includes(values.when as ExpansionWhen)
    ? (values.when as ExpansionWhen)
    : 'delimiter';
  const letters = EXPANSION_CASES.includes(values.letters as ExpansionCase)
    ? (values.letters as ExpansionCase)
    : 'adapt';
  const offIn = [
    ...new Set(
      String(values.offIn ?? '')
        .split(',')
        .map((app) => app.trim())
        .filter(isBundleId),
    ),
  ].slice(0, MAX_OFF_IN);
  return { when, letters, offIn, inTerminals: values.inTerminals === true };
}

/** Why the settings can't be had, or null: for the pane, as they change. */
export function expansionSettingsProblem(values: FormValues): string | null {
  const given = String(values.offIn ?? '')
    .split(',')
    .map((app) => app.trim())
    .filter(Boolean);
  if (given.some((app) => !isBundleId(app))) {
    return 'Name each app by its bundle id, such as com.apple.Notes.';
  }
  if (new Set(given).size > MAX_OFF_IN) {
    return `It can be off in ${MAX_OFF_IN} apps at most.`;
  }
  return null;
}

/** The delimiters a keyword waits for, as the input monitor takes them;
 *  null to expand at once. */
export function delimitersOf(when: ExpansionWhen): string | null {
  if (when === 'now') return null;
  return when === 'space' ? ' ' : ' \t\r';
}

/** Every app it is off in, the terminals with them unless it works there. */
export function offInApps(settings: ExpansionSettings): string[] {
  return [
    ...new Set([
      ...settings.offIn,
      ...(settings.inTerminals ? [] : TERMINAL_APPS),
    ]),
  ];
}

/** Whether a keyword typed in this app is expanded. An app that can't be
 *  told isn't refused: the input monitor said where it was typed. */
export function expandsIn(app: string, settings: ExpansionSettings): boolean {
  return !offInApps(settings).includes(app);
}

// ---- Triggers

/** A snippet with a keyword, as the triggers are made from it. */
export interface KeywordEntry {
  /** The snippet's random id. */
  id: string;
  keyword: string;
}

/** How a keyword was typed: as saved, all small, with a capital first, or
 *  all capitals. */
type Variant = 'k' | 'l' | 'c' | 'u';

const SNIPPET_ID = /^[0-9a-f]{32}$/;

/** The forms of a keyword that are watched for, each once, as saved
 *  first: a form that is the same as one before it is left out. */
function variants(
  keyword: string,
  letters: ExpansionCase,
): { variant: Variant; text: string }[] {
  const forms: { variant: Variant; text: string }[] = [
    { variant: 'k', text: keyword },
  ];
  if (letters !== 'exact') {
    const lower = keyword.toLocaleLowerCase();
    forms.push(
      { variant: 'l', text: lower },
      { variant: 'c', text: changeCase(lower, 'capital').text },
      { variant: 'u', text: keyword.toLocaleUpperCase() },
    );
  }
  const seen = new Set<string>();
  return forms.filter(({ text }) => {
    if (seen.has(text)) return false;
    seen.add(text);
    return true;
  });
}

/** Whether a keyword can be watched for: short enough, and with nothing in
 *  it that can't be typed into a word. */
export function canTrigger(keyword: string): boolean {
  const length = [...keyword].length;
  if (length === 0 || length > INPUT_LIMITS.triggerLength) return false;
  for (const char of keyword) {
    const c = char.codePointAt(0) ?? 0;
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

/**
 * The triggers for every snippet with a keyword, and the delimiter, as the
 * input monitor takes them. Each is off in the apps it should be. A keyword
 * that can't be watched for (too long) is left out and counted; past the
 * monitor's limit, a keyword's other forms go before any keyword does.
 */
export function expansionTriggers(
  entries: readonly KeywordEntry[],
  settings: ExpansionSettings,
): {
  triggers: ExpansionTrigger[];
  delimiter: string | null;
  leftOut: number;
} {
  const off = offInApps(settings);
  const apps = off.length > 0 ? { except: off } : undefined;
  const usable = entries.filter(
    (entry) => SNIPPET_ID.test(entry.id) && canTrigger(entry.keyword),
  );
  const forms = usable.map((entry) =>
    variants(entry.keyword, settings.letters).map(({ variant, text }) => ({
      id: `${entry.id}.${variant}`,
      text,
      ...(apps && { apps }),
    })),
  );
  // Every keyword as saved first, then the other forms while there's room.
  const room = INPUT_LIMITS.triggers;
  const triggers: ExpansionTrigger[] = forms
    .map((each) => each[0])
    .slice(0, room);
  for (const each of forms) {
    for (const trigger of each.slice(1)) {
      if (triggers.length >= room) break;
      triggers.push(trigger);
    }
  }
  return {
    triggers,
    delimiter: delimitersOf(settings.when),
    leftOut: entries.length - Math.min(usable.length, INPUT_LIMITS.triggers),
  };
}

/** Which snippet a trigger's id is, and how its keyword was typed. */
export function readTriggerId(
  id: string,
): { snippet: string; variant: Variant } | null {
  const match = /^([0-9a-f]{32})\.([klcu])$/.exec(id);
  return match ? { snippet: match[1], variant: match[2] as Variant } : null;
}

/** How the expansion's letters change for how its keyword was typed. */
export function lettersFor(variant: Variant, rule: ExpansionCase): LetterCase {
  if (rule !== 'adapt') return 'as-is';
  if (variant === 'u') return 'upper';
  return variant === 'c' ? 'capital' : 'as-is';
}

/** The keyword as it was typed, from the form that matched. */
export function typedForm(keyword: string, variant: Variant): string {
  switch (variant) {
    case 'k':
      return keyword;
    case 'l':
      return keyword.toLocaleLowerCase();
    case 'c':
      return changeCase(keyword.toLocaleLowerCase(), 'capital').text;
    case 'u':
      return keyword.toLocaleUpperCase();
  }
}

// ---- Replacing what was typed

/**
 * How many presses of ⌫ take back what was typed: one for each character
 * as a person sees it (an accented letter, or an emoji with its skin tone,
 * is one, however it is made), and one for the delimiter that ended it.
 */
export function eraseCount(typed: string, ended?: string): number {
  const segments = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  let count = 0;
  for (const _ of segments.segment(typed.normalize('NFC'))) count += 1;
  return count + (ended ? 1 : 0);
}

/** The key that types a delimiter again; null for one this can't type. */
export function keyFor(ended: string | undefined): ExpansionKey | null {
  if (ended === ' ') return 'space';
  if (ended === '\t') return 'tab';
  if (ended === '\r' || ended === '\n') return 'return';
  return null;
}

/** A snippet filled in for an expansion. */
export interface FilledSnippet {
  text: string;
  format: SnippetFormat;
  /** Where {cursor} was, if it was. */
  cursorOffset?: number;
}

/**
 * What expanding comes to: the effect a screen carries out. Null where the
 * delimiter that ended it is one that can't be typed again, so nothing is
 * taken back.
 */
export function expansionEffect(
  filled: FilledSnippet,
  typed: string,
  letters: LetterCase,
  ended?: string,
): Extract<Effect, { kind: 'expand' }> | null {
  if (ended !== undefined && (isWordChar(ended) || !keyFor(ended))) {
    return null;
  }
  let content: ExpansionContent;
  let offset: number | undefined;
  if (filled.format === 'markdown') {
    const rendered = renderMarks(filled.text, letters, filled.cursorOffset);
    content = { text: rendered.text, html: rendered.html, rtf: rendered.rtf };
    offset = rendered.cursorOffset;
  } else {
    const changed = changeCase(filled.text, letters, filled.cursorOffset);
    content = { text: changed.text };
    offset = changed.cursorOffset;
  }
  const retype = keyFor(ended);
  const back = cursorBack(content.text, offset);
  // Typed again after the expansion, the delimiter is one more to go back
  // over to reach the cursor's place.
  const cursor = back > 0 && retype ? back + 1 : back;
  return {
    kind: 'expand',
    erase: eraseCount(typed, ended),
    content,
    ...(retype && { retype }),
    ...(cursor > 0 && { cursorBack: cursor }),
  };
}

// ---- Carrying it out

/** What a screen needs to carry out an expansion. */
export interface ExpansionHands<Saved> {
  /** Whether keys can be pressed in the app in front now: Accessibility is
   *  allowed, and no password field has the keyboard. */
  ready(): boolean;
  /** Presses a key once in the app in front; whether it was pressed. */
  press(key: 'delete' | 'cmd+v' | 'left' | ExpansionKey): boolean;
  /** Everything on the clipboard now, to put back. */
  save(): Promise<Saved>;
  /** Puts the expansion on the clipboard, in place of what was there. */
  write(content: ExpansionContent): Promise<void>;
  /** Puts back what was saved. */
  restore(saved: Saved): Promise<void>;
  /** Waits a while, for the app to read the clipboard before it changes. */
  wait(ms: number): Promise<void>;
  log?: (message: string) => void;
}

/** How long an app is given to read what is pasted before the clipboard is
 *  put back. */
export const PASTE_SETTLE_MS = 200;

/**
 * Carries out an expansion in order: takes back what was typed, pastes the
 * expansion through the clipboard, and puts the clipboard back whatever
 * happened, before typing the delimiter again and moving the cursor back.
 * Whether it was pasted. Nothing is pressed if keys can't be.
 */
export async function carryOutExpansion<Saved>(
  effect: Extract<Effect, { kind: 'expand' }>,
  hands: ExpansionHands<Saved>,
): Promise<boolean> {
  const log = (message: string) => hands.log?.(`[expand] ${message}`);
  if (!hands.ready()) return false;
  let saved: { value: Saved } | null = null;
  // Put back only once something else may have gone on it.
  let written = false;
  let pasted = false;
  try {
    saved = { value: await hands.save() };
    for (let i = 0; i < effect.erase; i++) {
      if (!hands.press('delete')) return false;
    }
    written = true;
    await hands.write(effect.content);
    pasted = hands.press('cmd+v');
    if (pasted) await hands.wait(PASTE_SETTLE_MS);
  } catch (error) {
    log(`It couldn’t be pasted: ${describe(error)}`);
    pasted = false;
  } finally {
    if (saved && written) {
      try {
        await hands.restore(saved.value);
      } catch (error) {
        log(`The clipboard couldn’t be put back: ${describe(error)}`);
      }
    }
  }
  if (!pasted) return false;
  if (effect.retype) hands.press(effect.retype);
  for (let i = 0; i < (effect.cursorBack ?? 0); i++) {
    if (!hands.press('left')) break;
  }
  return true;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
