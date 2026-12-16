// SPDX-License-Identifier: GPL-3.0-or-later
// What file search does with the Offlane folder, as pure decisions. Its
// `data` holds the person's results, which they look for, so it is always
// listed, even on another disk. Its `support` holds what Offlane writes
// through the day, files named by random ids that the launcher finds in its
// own way, so only the folders people write in themselves are listed there,
// and anything else, known or not, is skipped. That goes by the chosen
// folder's path, never by a name: someone's own folder called `support` is
// listed as before.
//
// The index itself is never kept in the folder: each Mac makes its own.
//
// No Electron, Node or React imports.
import { cleanFolder, indexRoots, rootOf } from '../launcher/fileIndex';
import type { FolderInUse } from './keptOut';
import { DATA, SCRIPTS, SUPPORT, SUPPORT_FILES } from './layout';

/** The folders in `support` that file search lists: what people write
 *  themselves. Everything else in `support` is skipped. */
export const LISTED_IN_SUPPORT: readonly string[] = [
  SCRIPTS,
  'extensions',
  'widgets',
];

/** The parts of an Offlane folder file search treats apart. */
export interface SearchedFolder {
  folder: string;
  data: string;
  support: string;
  /** The ignore file people write in `support`. */
  ignore: string;
}

/** The parts of the Offlane folder at `folder`, or null when none is
 *  chosen or the path isn't a plain absolute one. */
export function searchedFolder(folder: unknown): SearchedFolder | null {
  const clean = cleanFolder(folder);
  if (clean === null || clean === '/') return null;
  return {
    folder: clean,
    data: `${clean}/${DATA}`,
    support: `${clean}/${SUPPORT}`,
    ignore: `${clean}/${SUPPORT}/${SUPPORT_FILES.ignore}`,
  };
}

/** The parts of the Offlane folder in use, or null when none is. File
 *  search goes by the path the folder was chosen at, as it walks it, not
 *  by where a link there leads. */
export function searchedFolderInUse(
  folder: FolderInUse | null,
): SearchedFolder | null {
  return searchedFolder(folder?.root ?? null);
}

const within = (filePath: string, folder: string) =>
  filePath === folder || filePath.startsWith(`${folder}/`);

/**
 * Whether file search leaves a path out because of where it is in the
 * Offlane folder: anything inside `support` but the folders people write
 * in, and what is inside those. `support` itself is listed, as a folder.
 * Nothing outside the folder is ever left out here. Both paths are
 * absolute, with no slash at the end.
 */
export function leftOutOfSearch(
  filePath: string,
  folder: SearchedFolder | null,
): boolean {
  if (!folder || !filePath.startsWith(`${folder.support}/`)) return false;
  const name = filePath.slice(folder.support.length + 1).split('/')[0];
  return !LISTED_IN_SUPPORT.includes(name);
}

/**
 * Every folder file search looks in: the home folder and those the person
 * added, as before, and the Offlane folder's `data` where none of those
 * holds it already. `data` never takes one of the places the person may
 * add. A folder added that the Offlane folder's rules leave out is not
 * looked in.
 */
export function searchRoots(
  home: string,
  added: readonly string[],
  folder: SearchedFolder | null,
): string[] {
  const kept = folder
    ? added.filter((one) => {
        const clean = cleanFolder(one);
        return clean !== null && !leftOutOfSearch(clean, folder);
      })
    : added;
  // Last, so that it is left out where another holds it already, and is
  // looked in on its own inside the home folder's Library, which the home
  // folder's look leaves out: indexRoots knows both rules.
  return indexRoots(home, folder ? [...kept, folder.data] : kept);
}

/**
 * The places to look through again when the Offlane folder changes from
 * `before` to `after` (chosen, moved or no longer used): each folder whose
 * rules changed, where one of `roots` holds it, and its `data` where that
 * is looked in on its own. Nothing else is looked at, the home folder
 * least of all. What the index listed outside `roots` is forgotten apart
 * from this.
 */
export function placesToLookAgain(
  before: SearchedFolder | null,
  after: SearchedFolder | null,
  roots: readonly string[],
): string[] {
  const places: string[] = [];
  for (const one of [before, after]) {
    if (!one) continue;
    for (const place of [one.folder, one.data]) {
      if (rootOf(place, roots) === null) continue;
      // One inside another already chosen is looked through with it.
      if (places.some((other) => within(place, other))) continue;
      for (let at = places.length - 1; at >= 0; at--) {
        if (within(places[at], place)) places.splice(at, 1);
      }
      places.push(place);
    }
  }
  return places;
}
