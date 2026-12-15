// SPDX-License-Identifier: GPL-3.0-or-later
// Paths that still mean something on another Mac. A path kept in the
// support folder is saved as a place and the rest: inside the Offlane folder
// wherever it is, inside the home folder whatever the person is called, or
// on a disk as it is. A saved path is untrusted, so one that tries to leave
// its place is refused rather than followed. No Electron, Node or React
// imports, so the paths are worked on as text.

/** The places a saved path can start from. */
export const PLACES = ['offlane', 'home', 'disk'] as const;
export type Place = (typeof PLACES)[number];

/** Where the places are on this Mac. `folder` is null where no Offlane
 *  folder is in use, and a path inside it then can't be found here. */
export interface PlaceRoots {
  home: string;
  folder: string | null;
}

/** The longest path that is saved or given back, as macOS allows. */
export const MAX_PATH = 1024;

/** The parts of an absolute path, or null where it isn't one that is kept:
 *  relative, too long, with a NUL, or with a `.` or `..` part, which could
 *  lead out of a place. A doubled or trailing `/` is dropped. */
function partsOf(path: string): string[] | null {
  if (!path.startsWith('/') || path.length > MAX_PATH) return null;
  if (path.includes('\0')) return null;
  const parts = path.split('/').filter((part) => part !== '');
  if (parts.some((part) => part === '.' || part === '..')) return null;
  return parts;
}

/** A root's parts: an absolute path below the top of the disk. */
function rootParts(root: string | null): string[] | null {
  if (root === null) return null;
  const parts = partsOf(root);
  return parts && parts.length > 0 ? parts : null;
}

/** Whether `parts` starts with `root`, part for part. Names are compared
 *  as macOS keeps them on its disks, whichever way their accents were
 *  written. */
function startsWith(parts: readonly string[], root: readonly string[]) {
  if (parts.length < root.length) return false;
  return root.every(
    (part, i) => part.normalize('NFC') === parts[i]!.normalize('NFC'),
  );
}

/**
 * How `path` is saved: `offlane:/…` inside the Offlane folder, which comes
 * first as it is often inside the home folder, then `home:/…`, else
 * `disk:/…`. Null for a path that can't be saved.
 */
export function toPlace(path: string, roots: PlaceRoots): string | null {
  const parts = partsOf(path);
  if (!parts) return null;
  const folder = rootParts(roots.folder);
  if (folder && startsWith(parts, folder)) {
    return `offlane:/${parts.slice(folder.length).join('/')}`;
  }
  const home = rootParts(roots.home);
  if (home && startsWith(parts, home)) {
    return `home:/${parts.slice(home.length).join('/')}`;
  }
  return `disk:/${parts.join('/')}`;
}

const SAVED = /^(offlane|home|disk):(\/[^]*)$/;

/** A saved path's place and the parts after it; null where it isn't one,
 *  or its rest could leave its place. */
export function readPlace(
  saved: unknown,
): { place: Place; parts: string[] } | null {
  if (typeof saved !== 'string' || saved.length > MAX_PATH) return null;
  const match = SAVED.exec(saved);
  if (!match) return null;
  const parts = partsOf(match[2]!);
  if (!parts) return null;
  return { place: match[1] as Place, parts };
}

/**
 * Where a saved path is on this Mac; null where it can't be: not a saved
 * path, one that tries to leave its place, or one inside an Offlane folder
 * while none is in use. Whether a file is there is for the caller to find:
 * one that isn't is "Not on this Mac".
 */
export function fromPlace(saved: unknown, roots: PlaceRoots): string | null {
  const read = readPlace(saved);
  if (!read) return null;
  let root: string[] | null;
  if (read.place === 'disk') root = [];
  else root = rootParts(read.place === 'home' ? roots.home : roots.folder);
  if (!root) return null;
  const path = `/${[...root, ...read.parts].join('/')}`;
  return path.length > MAX_PATH ? null : path;
}
