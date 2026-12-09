// SPDX-License-Identifier: GPL-3.0-or-later
// Finder Keys' rules. While Finder is in front and no text is being edited
// in it, three keys do more than Finder gives them:
//
// - ⌘X then ⌘V moves files: ⌘X copies them instead, and the next ⌘V moves
//   them, as ⌥⌘V does. Copying something else, or another app coming to
//   the front in between, leaves ⌘V a plain paste.
// - F2 starts renaming the selected item, as Return does.
// - ⌘V with a picture on the clipboard and no files saves it as a PNG in
//   the folder Finder shows.
//
// The input monitor keeps the three keys from Finder alone; what each press
// becomes is one pure step (finderKeyStep), so the tweak only carries it
// out. Where it can't be told whether text is being edited (a name being
// changed, the search field), the key does what Finder has it do.
//
// No imports beyond types, so the core, the app's pages and the tests all
// load it.
import type { KeyRule, Modifier, RulesPart, SwallowRule } from '../input/rules';
import type { FormField, FormValues } from '../launcher/views';

/** Finder's bundle id: the only app these keys change in. */
export const FINDER_BUNDLE_ID = 'com.apple.finder';

/** Virtual key codes, the same whatever the keyboard layout. */
export const FINDER_KEY_CODES = {
  x: 7,
  c: 8,
  v: 9,
  f2: 120,
  return: 36,
} as const;

/** The ids of its rules. */
export const FINDER_RULES = {
  cut: 'cut',
  paste: 'paste',
  rename: 'rename',
  copy: 'copy',
} as const;
export type FinderKey = keyof typeof FINDER_RULES;

/** The settings: each of the three can be left as Finder has it. */
export const FINDER_KEYS_OPTIONS: FormField[] = [
  {
    id: 'cut',
    label: '⌘X then ⌘V moves files',
    kind: 'checkbox',
    value: true,
  },
  {
    id: 'rename',
    label: 'F2 renames',
    kind: 'checkbox',
    value: true,
  },
  {
    id: 'picture',
    label: '⌘V saves a copied picture as a file',
    kind: 'checkbox',
    value: true,
  },
];

export interface FinderKeysSettings {
  cut: boolean;
  rename: boolean;
  picture: boolean;
}

/** The settings, from the tweak's values: each on unless set off. */
export function readFinderKeys(values: FormValues): FinderKeysSettings {
  return {
    cut: values.cut !== false,
    rename: values.rename !== false,
    picture: values.picture !== false,
  };
}

const inFinder = { only: [FINDER_BUNDLE_ID] };

const swallow = (id: string, key: number, mods?: Modifier[]): SwallowRule => ({
  id,
  key,
  ...(mods && { mods }),
  apps: inFinder,
});

/**
 * Its rules: the keys it changes are kept from Finder, and only from it;
 * ⌘C there is only watched, since copying ends a cut. ⌘V is kept for
 * either of the two things it may do. Nothing at all when every one is off.
 */
export function finderKeysPart(settings: FinderKeysSettings): RulesPart {
  const swallowed: SwallowRule[] = [];
  const keys: KeyRule[] = [];
  if (settings.cut) {
    swallowed.push(swallow(FINDER_RULES.cut, FINDER_KEY_CODES.x, ['cmd']));
    keys.push({
      id: FINDER_RULES.copy,
      key: FINDER_KEY_CODES.c,
      mods: ['cmd'],
      apps: inFinder,
    });
  }
  if (settings.cut || settings.picture) {
    swallowed.push(swallow(FINDER_RULES.paste, FINDER_KEY_CODES.v, ['cmd']));
  }
  if (settings.rename) {
    // No modifier named, and modifiers must match exactly, so ⌘F2 and the
    // rest go through; fn, which macOS sets itself, isn't counted.
    swallowed.push(swallow(FINDER_RULES.rename, FINDER_KEY_CODES.f2));
  }
  return {
    ...(swallowed.length > 0 && { swallow: swallowed }),
    ...(keys.length > 0 && { keys }),
  };
}

/** Which key a match is for, by its rule's id; null for any other. */
export function finderKeyOf(ruleId: string): FinderKey | null {
  for (const [key, id] of Object.entries(FINDER_RULES)) {
    if (id === ruleId) return key as FinderKey;
  }
  return null;
}

/** The focused element in Finder, as Accessibility names it. */
export interface FocusedRole {
  role: string;
  subrole: string;
}

/** Roles that take typed text: a name being changed, the search field, a
 *  path typed into Go to Folder, a comment or tags in Get Info. */
const TEXT_ROLES = new Set([
  'AXTextField',
  'AXTextArea',
  'AXComboBox',
  'AXSearchField',
]);
const TEXT_SUBROLES = new Set(['AXSearchField', 'AXSecureTextField']);

/**
 * Whether text is being edited, from the focused element: true for a field
 * that takes text, false for anything else (the files themselves), null
 * where it can't be told, which counts as editing: then the key does what
 * Finder has it do.
 */
export function editingText(focused: FocusedRole | null): boolean | null {
  if (!focused || typeof focused.role !== 'string') return null;
  if (TEXT_ROLES.has(focused.role)) return true;
  if (typeof focused.subrole === 'string' && TEXT_SUBROLES.has(focused.subrole))
    return true;
  return focused.role === '' ? null : false;
}

/** A key pressed in Finder in its place, as the native part presses it. */
export interface Stroke {
  key: number;
  mods: Modifier[];
}

/** Each key as the person pressed it, and what they become. */
export const STROKES = {
  cut: { key: FINDER_KEY_CODES.x, mods: ['cmd'] },
  copy: { key: FINDER_KEY_CODES.c, mods: ['cmd'] },
  paste: { key: FINDER_KEY_CODES.v, mods: ['cmd'] },
  move: { key: FINDER_KEY_CODES.v, mods: ['opt', 'cmd'] },
  f2: { key: FINDER_KEY_CODES.f2, mods: [] },
  return: { key: FINDER_KEY_CODES.return, mods: [] },
} as const satisfies Record<string, Stroke>;

export type FinderState =
  | { phase: 'idle' }
  /**
   * Files were cut: ⌘C was pressed in place of ⌘X. `count` is the
   * clipboard's change count before it was, and `switches` how often an
   * app had come to the front; either null where it isn't known.
   */
  | { phase: 'cut'; count: number | null; switches: number | null };

export const FINDER_IDLE: FinderState = { phase: 'idle' };

/** The clipboard as a press finds it. */
export interface ClipboardNow {
  /** Its change count; null where it isn't known. */
  count: number | null;
  /** Whether Finder put files there. */
  files: boolean;
}

export type FinderEvent =
  /** One of its keys went down in Finder. `editing` is whether text is
   *  being edited there; `switches` how often an app has come to the
   *  front, null where it isn't known. */
  | {
      type: 'key';
      key: FinderKey;
      editing: boolean | null;
      clipboard: ClipboardNow;
      switches: number | null;
    }
  /** Secure Input began, or the tweak stops: a cut under way is forgotten. */
  | { type: 'cancel' };

export type FinderAction =
  /** Press this in Finder. */
  | { type: 'press'; stroke: Stroke }
  /** Save the clipboard's picture in the folder Finder shows; if there is
   *  none to save, or it can't be, press ⌘V as the person did. */
  | { type: 'save-picture' };

export interface FinderStep {
  state: FinderState;
  actions: FinderAction[];
}

const press = (stroke: Stroke): FinderAction => ({ type: 'press', stroke });

/**
 * Whether files cut can be moved now: nothing came to the front since, and
 * the clipboard changed since, as Finder's copy changes it, and holds
 * files. Where a count isn't known it can't be told, so they aren't moved:
 * a copy is never turned into a move on a guess.
 */
export function cutStands(
  cut: Extract<FinderState, { phase: 'cut' }>,
  clipboard: ClipboardNow,
  switches: number | null,
): boolean {
  if (cut.switches === null || switches === null) return false;
  if (switches !== cut.switches) return false;
  if (cut.count === null || clipboard.count === null) return false;
  // Unchanged: nothing was selected, so the files there are from before.
  if (clipboard.count === cut.count) return false;
  return clipboard.files;
}

/**
 * One step of Finder Keys: what a key pressed in Finder becomes. Only keys
 * whose rule is given come here, so a setting turned off is never asked.
 * `settings` says what ⌘V may do.
 */
export function finderKeyStep(
  state: FinderState,
  event: FinderEvent,
  settings: FinderKeysSettings,
): FinderStep {
  if (event.type === 'cancel') return { state: FINDER_IDLE, actions: [] };
  const { key, editing, clipboard, switches } = event;
  // Text being edited, or perhaps: the key is Finder's, as it was pressed.
  // A cut of files under way is kept, as cutting a name doesn't end it;
  // if the text cut changes the clipboard, that is seen at ⌘V.
  const typing = editing !== false;
  switch (key) {
    case 'copy':
      // Only watched: Finder copies as it always does, and a cut ends.
      return { state: FINDER_IDLE, actions: [] };
    case 'rename':
      return {
        state,
        actions: [press(typing ? STROKES.f2 : STROKES.return)],
      };
    case 'cut':
      if (typing) return { state, actions: [press(STROKES.cut)] };
      return {
        state: { phase: 'cut', count: clipboard.count, switches },
        actions: [press(STROKES.copy)],
      };
    case 'paste': {
      if (typing) return { state, actions: [press(STROKES.paste)] };
      if (
        settings.cut &&
        state.phase === 'cut' &&
        cutStands(state, clipboard, switches)
      ) {
        // Moved once; a second ⌘V copies from where they are now.
        return { state: FINDER_IDLE, actions: [press(STROKES.move)] };
      }
      if (settings.picture && !clipboard.files) {
        return { state: FINDER_IDLE, actions: [{ type: 'save-picture' }] };
      }
      return { state: FINDER_IDLE, actions: [press(STROKES.paste)] };
    }
  }
}

/** The most numbered names tried before giving up on a free one. */
export const NAME_TRIES = 1000;

/**
 * "Pasted Picture 2026-12-09 at 14.05.09.png", in local time; with a number
 * after it if that is taken, as Finder numbers copies. Null if every name
 * tried is taken. A name is checked without regard to case, as the Mac's
 * disks compare names.
 */
export function pastedPictureName(
  at: number,
  taken: (name: string) => boolean,
): string | null {
  const date = new Date(at);
  const two = (n: number) => String(n).padStart(2, '0');
  const stem = `Pasted Picture ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} at ${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}`;
  for (let n = 1; n <= NAME_TRIES; n += 1) {
    const name = n === 1 ? `${stem}.png` : `${stem} ${n}.png`;
    if (!taken(name)) return name;
  }
  return null;
}

/** Folder paths as Finder's script gives them: absolute, ending in "/",
 *  with no line breaks. Anything else isn't a folder to save in. */
export function readFolderPath(output: string): string | null {
  const folder = output.replace(/\n$/, '');
  if (!folder.startsWith('/') || !folder.endsWith('/')) return null;
  if (/[\n\r\0]/.test(folder)) return null;
  // No part of it may step out of where it says.
  if (folder.split('/').some((part) => part === '..' || part === '.')) {
    return null;
  }
  return folder;
}
