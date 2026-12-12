// SPDX-License-Identifier: GPL-3.0-or-later
// Settings › Keys and Names: every short name and hotkey there is, by kind,
// what is wrong with each (a shortcut of macOS's with the same keys, another
// item with the same), and hotkeys offered for what is used most and has
// none. Only the rules: what is kept, and holding the hotkeys, is main's.
// No Electron, Node or React imports, so main, the Settings page and the
// unit tests all load it.
import { actionOf } from './actionHotkeys';
import {
  aliasProblem,
  hotkeyProblem,
  MAX_HOTKEYS,
  sameAlias,
} from './bindings';
import { type FrecencyTable, valueAt } from './frecency';
import { DOUBLE_TAP_REFUSED, doubleTapOf } from './hotkey';
import { quicklinkIdOf } from './quicklinks';
import { scriptIdOf } from './scripts';
import { isSettingRowId } from './settingsPanes';
import { snippetIdOf } from './snippets';
import { type SystemHotkey, systemUse } from './systemHotkeys';
import { pairOf } from './translate';
import { windowSetOf } from '../windows/saved';

/** The kinds, in the order the page lists them. */
export const KEYS_KINDS = [
  'launcher',
  'tool',
  'action',
  'command',
  'app',
  'setting',
  'quicklink',
  'snippet',
  'script',
  'translate-pair',
  'window-layout',
  'gone',
] as const;

export type KeysKind = (typeof KEYS_KINDS)[number];

/** Each kind's heading. */
export const KEYS_KIND_TITLES: Record<KeysKind, string> = {
  launcher: 'Launcher',
  tool: 'Tools',
  action: 'Actions',
  command: 'Commands',
  app: 'Apps',
  setting: 'Settings',
  quicklink: 'Quicklinks',
  snippet: 'Snippets',
  script: 'Scripts',
  'translate-pair': 'Translations',
  'window-layout': 'Window Layouts',
  gone: 'No Longer There',
};

/** The launcher's own row: its hotkey, which shows and hides it. */
export const LAUNCHER_ROW_ID = 'launcher';

/** The kind of thing an item id names. Only by how it is written: whether
 *  it is still there is main's to say (`gone`). */
export function keysKindOf(itemId: string): KeysKind {
  if (itemId === LAUNCHER_ROW_ID) return 'launcher';
  if (itemId.startsWith('tool:')) return 'tool';
  if (actionOf(itemId)) return 'action';
  if (itemId.startsWith('command:')) return 'command';
  if (itemId.startsWith('app:')) return 'app';
  if (isSettingRowId(itemId)) return 'setting';
  if (quicklinkIdOf(itemId) !== null) return 'quicklink';
  if (snippetIdOf(itemId) !== null) return 'snippet';
  if (scriptIdOf(itemId) !== null) return 'script';
  if (pairOf(itemId) !== null) return 'translate-pair';
  if (windowSetOf(itemId) !== null) return 'window-layout';
  return 'gone';
}

/** Something wrong with a row's short name or its hotkey. */
export interface KeysProblem {
  on: 'alias' | 'hotkey';
  /** `system`: macOS has the keys for itself. `same`: another row has the
   *  same. `refused`: macOS didn't give the hotkey. `unusable`: it can't
   *  be had at all, as it was read. */
  why: 'system' | 'same' | 'refused' | 'unusable';
  /** One plain sentence, with no full stop. */
  text: string;
}

/** A row before its problems are worked out. */
export interface KeysEntry {
  itemId: string;
  kind: KeysKind;
  title: string;
  /** Its short name: an alias, or a snippet's keyword. */
  alias?: string;
  /** As accelerator text: "Control+Alt+G"; or a modifier tapped twice:
   *  "Alt+Alt". */
  hotkey?: string;
  /** Whether macOS gave it its hotkey; not said while none is held. */
  hotkeyOk?: boolean;
  /** Its item was hidden or disabled: neither works until it is back. */
  off?: boolean;
  /** A System Settings pane or option this Mac no longer has, as after a
   *  macOS update: kept, in case a later one brings it back, and listed
   *  nowhere else. The page says "Not in System Settings on this Mac". */
  missing?: boolean;
  /** What the page may change: a snippet has no hotkey, and the launcher
   *  no short name, nor may its hotkey be removed. */
  can: { alias: boolean; hotkey: boolean; remove: boolean };
}

/** One row of the page. */
export interface KeysRow extends KeysEntry {
  problems: KeysProblem[];
}

/** A hotkey offered for something used a lot that has none. */
export interface KeysSuggestion {
  itemId: string;
  title: string;
  hotkey: string;
}

/** One part of the page: its rows from `from` on, and where the next part
 *  starts, if there is more. */
export interface KeysPage {
  rows: KeysRow[];
  /** How many rows there are in all. */
  total: number;
  next?: number;
  /** Only with the first part. */
  suggestions?: KeysSuggestion[];
  /** Whether macOS's own shortcuts could be read: where they couldn't,
   *  no row is checked against them. */
  systemKnown: boolean;
}

/** The answer to a change asked of the page: how it stands now, and what
 *  was wrong with what was asked, if anything was. */
export interface KeysChanged {
  page: KeysPage;
  errors?: { alias?: string; hotkey?: string };
}

/** The most rows in one part: well inside what one answer may carry. */
export const KEYS_PAGE_ROWS = 200;

/** How many hotkeys are offered at most. */
export const MAX_SUGGESTIONS = 5;

/** As a row is named in another's problem. */
const named = (entry: KeysEntry) =>
  entry.kind === 'launcher' ? 'The launcher' : `“${entry.title}”`;

/** The entries in the page's order: by kind, then by name. */
export function orderKeys<T extends KeysEntry>(entries: readonly T[]): T[] {
  return [...entries].sort(
    (a, b) =>
      KEYS_KINDS.indexOf(a.kind) - KEYS_KINDS.indexOf(b.kind) ||
      a.title.localeCompare(b.title, 'en-GB') ||
      (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0),
  );
}

/**
 * Each entry with what is wrong with it.
 *
 * A hotkey: macOS has the same keys for a shortcut of its own that is
 * turned on, so it would never be heard; another row has it too; every app
 * uses it (only an item's: the launcher may take ⌘Space); or, with none of
 * those, macOS didn't give it, so another app has it.
 *
 * A short name: another row has the same, however it is capitalised, or it
 * can't be one at all (it searches one kind of thing).
 *
 * `system` is null where macOS's shortcuts couldn't be read.
 */
export function withProblems(
  entries: readonly KeysEntry[],
  system: readonly SystemHotkey[] | null,
): KeysRow[] {
  return entries.map((entry): KeysRow => {
    const problems: KeysProblem[] = [];
    const others = entries.filter((other) => other !== entry);
    if (entry.hotkey) {
      const { hotkey } = entry;
      const taken = system ? systemUse(system, hotkey) : null;
      if (taken) {
        problems.push({
          on: 'hotkey',
          why: 'system',
          text: `macOS uses it for ${taken.name}`,
        });
      }
      for (const other of others) {
        if (other.hotkey === hotkey) {
          problems.push({
            on: 'hotkey',
            why: 'same',
            text: `${named(other)} has it too`,
          });
        }
      }
      const unusable = entry.kind === 'launcher' ? null : hotkeyProblem(hotkey);
      if (unusable) {
        problems.push({ on: 'hotkey', why: 'unusable', text: unusable });
      }
      if (entry.hotkeyOk === false && problems.length === 0) {
        problems.push({
          on: 'hotkey',
          why: 'refused',
          // A double tap is heard by Offlane itself, which only Input
          // Monitoring allows; no other app can take it.
          text: doubleTapOf(hotkey)
            ? DOUBLE_TAP_REFUSED
            : 'Another app is using it, or macOS refused it',
        });
      }
    }
    if (entry.alias) {
      const { alias } = entry;
      for (const other of others) {
        if (sameAlias(other.alias, alias)) {
          problems.push({
            on: 'alias',
            why: 'same',
            text: `${named(other)} has it too`,
          });
        }
      }
      const unusable = aliasProblem(alias);
      if (unusable) {
        problems.push({ on: 'alias', why: 'unusable', text: unusable });
      }
    }
    return { ...entry, problems };
  });
}

/** A whole number of rows to start from, from what a page sent. */
export function checkFrom(from: unknown): number | null {
  if (from === undefined || from === null) return 0;
  return Number.isSafeInteger(from) && (from as number) >= 0
    ? (from as number)
    : null;
}

/** One part of the rows, from `from`. */
export function keysPart(
  rows: readonly KeysRow[],
  from: number,
  size = KEYS_PAGE_ROWS,
): Pick<KeysPage, 'rows' | 'total' | 'next'> {
  const part = rows.slice(from, from + size);
  const next = from + part.length;
  return {
    rows: part,
    total: rows.length,
    ...(next < rows.length && { next }),
  };
}

/**
 * The ids used most, as of `now`, that `fits` allows, most used first.
 * What fits is main's to say: something still there that may have a hotkey
 * and has none.
 */
export function mostUsed(
  frecency: FrecencyTable,
  now: number,
  fits: (itemId: string) => boolean,
  limit = MAX_SUGGESTIONS,
): string[] {
  return Object.entries(frecency)
    .map(([itemId, entry]) => ({ itemId, value: valueAt(entry, now) }))
    .filter(({ value }) => value > 0)
    .sort(
      (a, b) =>
        b.value - a.value ||
        (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0),
    )
    .map(({ itemId }) => itemId)
    .filter(fits)
    .slice(0, limit);
}

/** The keys tried for a name, in order: the first letter of each word,
 *  then its other letters and digits, then 1 to 9. Only what a US keyboard
 *  has as a key of its own, so the hotkey reads as the name does. */
function keysFor(title: string): string[] {
  const plain = title.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase();
  const words = plain.split(/[^A-Z0-9]+/).filter(Boolean);
  const keys = [
    ...words.map((word) => word[0]),
    ...words.join(''),
    ...'123456789',
  ];
  return [...new Set(keys)];
}

/** The modifiers tried, in order: ⌃⌥ first, which almost nothing uses. */
const SUGGESTED_MODIFIERS = ['Control+Alt', 'Control+Alt+Shift'] as const;

/**
 * A hotkey for each of `wanted` (most used first), from its name: ⌃⌥ and
 * the first letter free, so "Compress Video" gets ⌃⌥C, or ⌃⌥V where that
 * is taken. None is one that is taken (`taken`: every row's, the launcher's
 * and macOS's own), nor one offered to another in the same answer. Something
 * with no key left gets none, and no more are offered than there is room
 * for hotkeys (`held` are had now).
 */
export function suggestHotkeys(
  wanted: readonly { itemId: string; title: string }[],
  taken: Iterable<string>,
  held: number,
  limit = MAX_SUGGESTIONS,
): KeysSuggestion[] {
  const used = new Set(taken);
  const room = Math.max(0, Math.min(limit, MAX_HOTKEYS - held));
  const suggestions: KeysSuggestion[] = [];
  for (const { itemId, title } of wanted) {
    if (suggestions.length >= room) break;
    const keys = keysFor(title);
    const hotkey = SUGGESTED_MODIFIERS.flatMap((modifiers) =>
      keys.map((key) => `${modifiers}+${key}`),
    ).find((one) => !used.has(one) && hotkeyProblem(one) === null);
    if (!hotkey) continue;
    used.add(hotkey);
    suggestions.push({ itemId, title, hotkey });
  }
  return suggestions;
}
