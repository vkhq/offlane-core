// SPDX-License-Identifier: GPL-3.0-or-later
// Scripts in the Offlane folder: `support/scripts` is where script commands
// are kept once a folder is in use, as the folder is their only copy. What
// is decided here: which folder is used and whether scripts are moved into
// it, the names moved scripts are given, and how what the launcher learnt
// of a script follows it to its new id. A script's id comes from its place
// (shared/folder/places.ts), never its full path, so its alias, hotkey and
// ranking still work on another Mac. No Electron, Node or React imports.
import type { Bindings } from '../launcher/bindings';
import type { FrecencyTable } from '../launcher/frecency';
import { scriptFallbackItemId, scriptItemId } from '../launcher/scripts';
import { SCRIPTS, SUPPORT } from './layout';

/** The scripts folder inside an Offlane folder, as it is given. */
export const scriptsFolderIn = (root: string): string =>
  `${root.replace(/\/+$/, '')}/${SUPPORT}/${SCRIPTS}`;

/**
 * The Offlane folder a scripts folder is the `support/scripts` of, by its
 * path alone; null when it is shaped like no Offlane folder's. Whether
 * that folder is, or was, an Offlane folder is for the caller to find out.
 */
export function offlaneRootOfScripts(folder: string): string | null {
  const names = folder.replace(/\/+$/, '').split('/');
  if (names.length < 4 || names[0] !== '') return null;
  if (names.at(-1) !== SCRIPTS || names.at(-2) !== SUPPORT) return null;
  const root = names.slice(0, -2).join('/');
  return root === '' ? null : root;
}

/** What is done with the scripts folder once an Offlane folder is in use. */
export type ScriptsFolderUse =
  /** Nothing: script commands use the Offlane folder's already, or are off
   *  with nothing of Offlane's own to move. */
  | 'none'
  /** Scripts in Offlane's own folder of old are moved into the Offlane
   *  folder's, which is then used. */
  | 'move'
  /** The person chose a folder of their own: it is left as it is, and
   *  moving its scripts is offered. */
  | 'offer';

/**
 * What is done with the scripts folder. `setting` is the folder script
 * commands use now (null while they are off); `own` is the one Offlane made
 * itself before there was an Offlane folder; `inFolder` is the Offlane
 * folder's, or null where no Offlane folder is in use; `ownHasFiles` is
 * whether anything is left in Offlane's own folder to move. Paths are
 * compared as they really are, so the caller resolves links first.
 */
export function scriptsFolderUse(state: {
  setting: string | null;
  own: string;
  inFolder: string | null;
  ownHasFiles: boolean;
}): ScriptsFolderUse {
  const { setting, own, inFolder, ownHasFiles } = state;
  if (inFolder === null) return 'none';
  // Off, with scripts left in Offlane's own folder: they are moved, and
  // stay off until the person turns them on, which then uses the Offlane
  // folder's. Moved also once the Offlane folder's is in use, should a stop
  // have left some behind.
  if (setting === null || setting === own || setting === inFolder) {
    return ownHasFiles ? 'move' : 'none';
  }
  return 'offer';
}

/** The most names tried for one moved script before it is left where it
 *  is. */
export const MAX_MOVED_NAMES = 50;

/**
 * The names a moved script may be given, in order: its own first, then with
 * a number before its ending ("tidy-2.sh"), as a file of that name may be
 * there already and is never written over. Its ending is kept, so it is
 * opened with the same app.
 */
export function movedNames(name: string): string[] {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const end = dot > 0 ? name.slice(dot) : '';
  return Array.from({ length: MAX_MOVED_NAMES }, (_, index) =>
    index === 0 ? name : `${stem}-${index + 1}${end}`,
  );
}

/** Whether a file in a scripts folder is one that may be moved: by its
 *  name, not hidden, and with nothing in it that could name another
 *  folder. Folders, links and others' files are left by whoever looks. */
export const isMovableName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 255 &&
  !name.startsWith('.') &&
  !name.includes('/') &&
  ![...name].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });

/**
 * The item ids a script's rows had before, as the ids they have now: both
 * its own row's and its row among those offered for what was typed. `ids`
 * maps each id a script had (32 hex characters) to the one it has now.
 */
export function scriptRenames(
  ids: ReadonlyMap<string, string>,
): Map<string, string> {
  const renamed = new Map<string, string>();
  for (const [before, now] of ids) {
    if (before === now) continue;
    renamed.set(scriptItemId(before), scriptItemId(now));
    renamed.set(scriptFallbackItemId(before), scriptFallbackItemId(now));
  }
  return renamed;
}

/**
 * A list of item ids with each in `renamed` given its new one, each once;
 * null when none of them is in it, so nothing need be written.
 */
export function renameList(
  from: readonly string[],
  renamed: ReadonlyMap<string, string>,
): string[] | null {
  if (!from.some((id) => renamed.has(id))) return null;
  return [...new Set(from.map((id) => renamed.get(id) ?? id))];
}

/** What the launcher keeps of items by their ids. */
export interface ItemsLearnt {
  frecency: FrecencyTable;
  affinity: Record<string, FrecencyTable>;
  bindings: Bindings;
  pins: { items: string[]; actions: Record<string, string[]> };
  hidden: { items: string[]; actions: string[] };
}

/**
 * What the launcher kept of items, with each id in `renamed` given its new
 * one; null when none of them is there, so nothing need be written. What is
 * kept of the new id already stays, and the old id's is dropped: the new
 * one is what the person used last.
 */
export function renameItems(
  learnt: Readonly<ItemsLearnt>,
  renamed: ReadonlyMap<string, string>,
): ItemsLearnt | null {
  if (renamed.size === 0) return null;
  let changed = false;
  const table = <T>(from: Record<string, T>): Record<string, T> => {
    if (!Object.keys(from).some((id) => renamed.has(id))) return from;
    changed = true;
    // Made from entries, so no id, whatever it is, can be taken as
    // anything but a key of its own.
    const kept = Object.entries(from).filter(([id]) => !renamed.has(id));
    const taken = new Set(kept.map(([id]) => id));
    for (const [id, entry] of Object.entries(from)) {
      const to = renamed.get(id);
      if (to === undefined || taken.has(to)) continue;
      taken.add(to);
      kept.push([to, entry]);
    }
    return Object.fromEntries(kept);
  };
  const list = (from: string[]): string[] => {
    const next = renameList(from, renamed);
    if (!next) return from;
    changed = true;
    return next;
  };
  const frecency = table(learnt.frecency);
  const affinity = Object.fromEntries(
    Object.entries(learnt.affinity).map(([key, each]) => [key, table(each)]),
  );
  const bindings = table(learnt.bindings);
  const pins = { ...learnt.pins, items: list(learnt.pins.items) };
  const hidden = { ...learnt.hidden, items: list(learnt.hidden.items) };
  return changed ? { frecency, affinity, bindings, pins, hidden } : null;
}
