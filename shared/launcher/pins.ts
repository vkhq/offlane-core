// SPDX-License-Identifier: GPL-3.0-or-later
// Pins and hidden items: what the person keeps at the top of the empty
// launcher (and of what files of a kind are offered), and what they would
// rather it never listed. No Electron, Node or React imports, so main, the
// launcher page, Settings and the unit tests load it.
import type { FileKind } from '../fileKinds';
import type { HeldRow } from './held';
import type { LauncherItem } from './types';

/** The most items pinned to the empty launcher, and the most actions
 *  pinned for one kind of file. */
export const MAX_PINS = 5;

/** The most items, and the most actions, hidden. */
export const MAX_HIDDEN = 200;

/** What can be pinned or hidden, as kept: a tool, a command, an app, one
 *  of the folders everyone has or a recipe, by its id; none of them has a
 *  slash in it, so no path is ever kept. */
const ITEM =
  /^(?:tool:[a-z0-9-]{1,64}|command:[a-z0-9-]{1,64}|app:[A-Za-z0-9._-]{1,255}|folder:[a-z-]{1,32}|recipe:[0-9a-f]{32})$/;

/** A System Settings pane, by its extension's bundle id, or an option
 *  inside one, with one part after a single `/` (its title) or `?` (its
 *  spot). Both parts are from the same few characters, so the one slash
 *  can never start or make a path. */
const SETTING =
  /^setting:([A-Za-z0-9._-]{1,255})(?:[/?]([A-Za-z0-9._-]{1,160}))?$/;

/** Whether an id is a System Settings pane's or option's that may be kept:
 *  neither part is `..` or holds it, so nothing that reads as a path
 *  outside its folder is ever kept, even as text. */
const isSettingPin = (itemId: string): boolean => {
  const parts = SETTING.exec(itemId);
  return (
    parts !== null && parts.slice(1).every((part) => !part?.includes('..'))
  );
};

/** Whether an item may be pinned or hidden: a tool, a command, an app, a
 *  folder everyone has, or a System Settings pane or option. */
export const pinnable = (itemId: unknown): boolean =>
  typeof itemId === 'string' && (ITEM.test(itemId) || isSettingPin(itemId));

/**
 * Whether a pin or hide is kept while what it names isn't there. A System
 * Settings pane or option can leave with one macOS update and come back
 * with the next, and the options aren't known until they are read after
 * start, so one of those is never let go of: it is just not listed while
 * it is away. Anything else that is gone is let go of, as before.
 */
export const keptWhenGone = (itemId: string): boolean =>
  itemId.startsWith('setting:') && pinnable(itemId);

/** The same, as a check of what was read. */
const isPinnable = (itemId: unknown): itemId is string => pinnable(itemId);

/** An action offered for held files, as kept: a tool's id, or a tool's and
 *  one of its choices'. Never a file's name. */
const ACTION = /^[a-z0-9-]{1,64}(?::[a-z0-9-]{1,32})?$/;

export const isActionKey = (key: unknown): key is string =>
  typeof key === 'string' && ACTION.test(key);

/** The action a held row offers, as pins and hides know it: its tool, and
 *  its choice; null for a row that isn't a tool's (File rows, a setting
 *  typed, two runs done again, a folder's). */
export function actionKeyOf(row: HeldRow): string | null {
  if (!row.toolId || row.setting || row.again || row.inside || row.file) {
    return null;
  }
  return row.choice ? `${row.toolId}:${row.choice}` : row.toolId;
}

/** One pinned or hidden, as Settings › Launcher lists it. */
export interface PinRow {
  /** What removing it names it by. */
  id: string;
  title: string;
  what: 'pin' | 'hidden';
  /** For an action pinned: the kind of file it is pinned for. */
  kind?: FileKind;
}

/** What the person pinned and hid, as the launcher page is told. */
export interface PinState {
  /** Items at the top of the empty launcher, in order. */
  pinned: string[];
  /** Items never listed. */
  hidden: string[];
}

/**
 * The rows for held files with what was hidden taken out, and what was
 * pinned for their kind first in its section, in the order pinned, shown
 * before anything is typed. Nothing else moves, and what was done last
 * stays marked, so it is still what is selected first.
 */
export function pinRows(
  rows: readonly HeldRow[],
  pinned: readonly string[],
  hidden: ReadonlySet<string>,
): HeldRow[] {
  const kept = rows.filter((row) => {
    const key = actionKeyOf(row);
    return key === null || !hidden.has(key);
  });
  const place = (row: HeldRow) => {
    const key = actionKeyOf(row);
    return key === null ? -1 : pinned.indexOf(key);
  };
  const sections = [...new Set(kept.map((row) => row.section))];
  return sections.flatMap((section) => {
    const these = kept.filter((row) => row.section === section);
    const first = these
      .filter((row) => place(row) !== -1)
      .sort((a, b) => place(a) - place(b))
      .map(({ typed: _typed, ...row }) => row);
    return [...first, ...these.filter((row) => place(row) === -1)];
  });
}

/** The sources whose items can be hidden: their rows go wherever listed. */
const HIDES: readonly LauncherItem['source'][] = [
  'tool',
  'command',
  'app',
  'setting',
];

/**
 * The launcher's sections as they are shown: hidden items left out of
 * every one, and, on the empty launcher (`empty`), a Pinned section of
 * what was pinned, in order, before the suggestions, those pinned not
 * listed again below. `found` is every item that could be pinned, to find
 * them by id; one not found (an app gone) is left out quietly.
 */
export function arrangePins<
  S extends { heading: string; items: LauncherItem[] },
>(
  sections: readonly S[],
  { pinned, hidden }: PinState,
  found: readonly LauncherItem[],
  empty: boolean,
): (S | { heading: string; items: LauncherItem[] })[] {
  const gone = new Set(hidden);
  const shown = (item: LauncherItem) =>
    !(HIDES.includes(item.source) && gone.has(item.id));
  const pins = empty
    ? pinned
        .filter((id) => !gone.has(id))
        .flatMap((id) => found.find((item) => item.id === id) ?? [])
        .slice(0, MAX_PINS)
    : [];
  const pinnedIds = new Set(pins.map(({ id }) => id));
  const kept = sections.map((section) => ({
    ...section,
    items: section.items.filter(
      (item) => shown(item) && !pinnedIds.has(item.id),
    ),
  }));
  if (pins.length === 0) return kept;
  const at = kept.findIndex(({ heading }) => heading === 'Suggestions');
  const pinnedSection = { heading: 'Pinned', items: pins };
  return at === -1
    ? [pinnedSection, ...kept]
    : [...kept.slice(0, at), pinnedSection, ...kept.slice(at)];
}

/** Whether a list of ids, from a file or a page, is sound: each one of
 *  `ok`, once, and not too many. */
export function readIds<T extends string>(
  value: unknown,
  ok: (id: unknown) => id is T,
  max: number,
): T[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter(ok))].slice(0, max);
}

/** Items pinned or hidden, as read from launcher.json. */
export const readItemIds = (value: unknown, max: number) =>
  readIds(value, isPinnable, max);
