// SPDX-License-Identifier: GPL-3.0-or-later
// What other parts of Offlane keep out of the Offlane folder. `support` is
// Offlane's own: AI apps never read it, whatever folder they were given;
// folder rules never watch it or move files into it; recipes never save in
// it; Disk Tidy and Batch Rename leave the folder alone. And Erase All, or
// a Reset of anything the folder holds a copy of, asks whether the folder
// goes too, and stops using it first.
//
// Only decisions here, on paths as given: the core finds where each path
// really is, links followed, and asks with both. Nothing of Node is
// imported: the app's pages read the same rules.

import { DATA, SUPPORT } from './layout';

/** A path compared as one name for each part: in one Unicode form and one
 *  case. Most Macs' disks ignore case, so `Support` is `support`; folding
 *  both sides can only keep out more, never let more in. */
function partsOf(file: unknown): string[] | null {
  if (typeof file !== 'string' || !file.startsWith('/')) return null;
  const parts = file
    .normalize('NFD')
    .toLowerCase()
    .split('/')
    .filter((part) => part !== '');
  if (parts.some((part) => part === '.' || part === '..')) return null;
  return parts;
}

/** Whether `file` is `dir` or inside it. A path that isn't absolute, or
 *  that climbs, is taken to be inside, so it is kept out. */
export function inside(file: string, dir: string): boolean {
  const inner = partsOf(file);
  const outer = partsOf(dir);
  if (!outer) return false;
  if (!inner) return true;
  return (
    outer.length <= inner.length &&
    outer.every((part, at) => part === inner[at])
  );
}

/** The Offlane folder in use, as the core knows it: the path it was given
 *  and, where it differs, where that really is. Null when none is used. */
export interface FolderInUse {
  root: string;
  real?: string;
}

/** Each way the Offlane folder's path is known. */
const rootsOf = (folder: FolderInUse) =>
  folder.real && folder.real !== folder.root
    ? [folder.root, folder.real]
    : [folder.root];

const join = (root: string, name: string) =>
  root.endsWith('/') ? `${root}${name}` : `${root}/${name}`;

/** Whether `file` is the folder's `support` or inside it, by any of the
 *  folder's paths. Nothing is kept out while no folder is used. */
export function inSupport(file: string, folder: FolderInUse | null): boolean {
  if (!folder) return false;
  return rootsOf(folder).some((root) => inside(file, join(root, SUPPORT)));
}

/**
 * Whether Disk Tidy or Batch Rename must leave `file` alone: the Offlane
 * folder itself, its `support` and `data` folders, everything in `support`,
 * anything else at its top, and any folder the Offlane folder is in, as
 * moving or renaming that takes the folder with it. The results inside
 * `data` are the person's own files, and are theirs to tidy and rename.
 */
export function leftAlone(file: string, folder: FolderInUse | null): boolean {
  if (!folder) return false;
  return rootsOf(folder).some((root) => {
    if (inside(root, file)) return true;
    if (!inside(file, root)) return false;
    const data = join(root, DATA);
    return !inside(file, data) || inside(data, file);
  });
}

/** Why a folder rule may not watch a folder in `support`, or move files
 *  to one. */
export const RULE_KEPT_OUT =
  'Rules can’t watch or move files into the Offlane folder’s support folder';

/** Why a recipe may not save in a folder in `support`. */
export const RECIPE_KEPT_OUT =
  'Recipes can’t save in the Offlane folder’s support folder. Choose another.';

/** What becomes of the Offlane folder when Offlane is erased or a part of
 *  it is reset: kept as it is, which is the default, or moved to the
 *  Trash with it. */
export type FolderOnErase = 'keep' | 'too';

export const FOLDER_ON_ERASE: readonly FolderOnErase[] = ['keep', 'too'];

/**
 * The choice as a caller sent it, which is untrusted: none means keep it.
 * Anything else that isn't one of the two is refused, so a mistyped choice
 * never takes the folder.
 */
export function readFolderOnErase(raw: unknown): FolderOnErase {
  if (raw === undefined || raw === null) return 'keep';
  if (raw === 'keep' || raw === 'too') return raw;
  throw new Error('Invalid request');
}

/**
 * The things Settings › Storage can clear that the Offlane folder holds a
 * copy of: clearing one of these is a Reset that asks about the folder.
 * The rest (caches, toolkits, downloads, the app's own window) never
 * reach the folder, and clearing them asks nothing.
 */
export const RESETS_THAT_REACH_THE_FOLDER = [
  'history',
  'launcher',
  'signatures',
  'settings',
  'scripts',
] as const;

/** Whether clearing the storage item `id` reaches the Offlane folder. */
export const reachesTheFolder = (id: string): boolean =>
  (RESETS_THAT_REACH_THE_FOLDER as readonly string[]).includes(id);

/**
 * What happens to the folder before something is erased or reset, while
 * one is in use. It is always let go of first: the folder's copy would
 * otherwise bring back what was reset, at the next comparison, or be
 * written over by it. Then, if the person chose so, its `support` goes to
 * the Trash; `data` holds their results, which are their own files and
 * stay, as Erase All keeps the files they saved.
 */
export function eraseSteps(
  reaches: boolean,
  inUse: boolean,
  choice: FolderOnErase,
): { stop: boolean; trashSupport: boolean } {
  const stop = reaches && inUse;
  return { stop, trashSupport: stop && choice === 'too' };
}
