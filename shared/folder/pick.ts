// SPDX-License-Identifier: GPL-3.0-or-later
// Whether a folder someone picked can be their Offlane folder, judged from
// what the core found there. Pure, so each refusal is tested without making
// system folders, other people's folders or disks. Offlane writes into this
// folder through the day, so it refuses any place where that would harm
// something: the home folder itself, the top of a disk, the system's
// folders, another person's, a place inside another Offlane folder or inside
// what apps keep for themselves, and one it can't write.

/** Why a folder can't be the Offlane folder. */
export type PickRefusal =
  | 'not-absolute'
  | 'home'
  | 'disk-top'
  | 'system'
  | 'other-user'
  | 'app-data'
  | 'inside-offlane'
  | 'hidden'
  | 'link'
  | 'not-folder'
  | 'no-parent'
  | 'unwritable'
  | 'crowded';

/** What to say for each: short, and never the path, which holds the
 *  person's user name. */
export const PICK_REFUSALS: Readonly<Record<PickRefusal, string>> = {
  'not-absolute': 'That folder can’t be found.',
  home: 'Choose a folder inside your home folder, not the home folder itself.',
  'disk-top': 'Choose a folder on that disk, not the whole disk.',
  system: 'That folder belongs to macOS. Choose one of your own.',
  'other-user': 'That folder belongs to someone else. Choose one of your own.',
  'app-data': 'That folder is where apps keep their own data. Choose another.',
  'inside-offlane':
    'That folder is inside another Offlane folder. Choose another.',
  hidden: 'That folder is hidden. Choose one you can see in the Finder.',
  link: 'That’s a link to a folder. Choose the folder itself.',
  'not-folder': 'That isn’t a folder.',
  'no-parent': 'The folder it would go in isn’t there.',
  unwritable: 'Offlane can’t save in that folder.',
  crowded: 'That folder has too many folders called Offlane. Choose another.',
};

/** Something the person should know about a folder that is allowed. */
export type PickNote =
  /** In iCloud Drive or another cloud service's folder. */
  | 'cloud'
  /** On a disk other than the one the home folder is on. */
  | 'other-disk'
  /** Somewhere macOS asks before Offlane may read it. */
  | 'asks';

export const PICK_NOTES: Readonly<Record<PickNote, string>> = {
  cloud:
    'Offlane doesn’t sync between Macs yet. Use this folder on one Mac at a time.',
  'other-disk':
    'While that disk isn’t connected, results are saved in Downloads.',
  asks: 'macOS may ask before Offlane can use this folder.',
};

/** The places a picked folder is judged against, all real paths. */
export interface PickPlaces {
  /** The person's home folder. */
  home: string;
  /** Folders that, with all inside them, belong to the system. */
  system: readonly string[];
  /** Folders where apps keep their own data, Offlane's included. */
  appData: readonly string[];
  /** Cloud services' folders: a folder inside one is allowed though it
   *  may be inside a system or app folder (iCloud Drive is inside
   *  ~/Library). The cloud folder itself is judged like any other. */
  cloud: readonly string[];
  /** Folders macOS asks about before an app reads them. */
  asks: readonly string[];
}

/** What the core found at the picked place. */
export interface PickFacts {
  /** The path as it really is, links above it followed; for a folder
   *  still to be made, its parent's real path and its own name. */
  real: string;
  /** What is there. A link is never followed: the folder it points to
   *  could be swapped for another while Offlane writes to it. */
  kind: 'folder' | 'missing' | 'link' | 'other';
  /** For a folder still to be made, whether its parent is a folder. */
  parentIsFolder?: boolean;
  /** Whether this user owns it (for one to be made, its parent). */
  mine: boolean;
  /** Whether this user may write in it (for one to be made, its parent). */
  writable: boolean;
  /** Whether it is where a disk is mounted. */
  diskTop: boolean;
  /** Whether it is on another disk than the home folder. */
  otherDisk: boolean;
  /** Whether it is an Offlane folder already. */
  offlane: boolean;
  /** Whether a folder above it is an Offlane folder. */
  insideOfflane: boolean;
  /** The names inside it that matter: what the Finder leaves on its own
   *  (`.DS_Store`, `.localized`, a folder's icon) is already taken out. */
  entries: readonly string[];
}

/** What can be done with the picked folder. */
export type PickVerdict =
  /** Make the Offlane folder here: it is empty, or still to be made. */
  | { use: 'make'; path: string; notes: PickNote[] }
  /** It is an Offlane folder already: open it, as a new Mac does. */
  | { use: 'open'; path: string; notes: PickNote[] }
  /** It holds other things. Offer to make one inside it, at `path`, as it
   *  may have a `data` or `support` of its own that must not be taken
   *  over. `found` is an Offlane folder already inside it, if there is. */
  | {
      use: 'inside';
      path: string;
      found?: string;
      notes: PickNote[];
    }
  | { use: 'refused'; refusal: PickRefusal };

/** Folder names compared as the Mac's disks usually do: case aside. */
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A real absolute path's names, or null when it isn't one. */
export function namesOf(file: string): string[] | null {
  if (typeof file !== 'string' || !file.startsWith('/')) return null;
  const names = file.split('/').filter(Boolean);
  if (names.some((name) => name === '.' || name === '..')) return null;
  return names;
}

/** Whether `file` is `dir` or inside it, both real absolute paths. Case is
 *  set aside, so that on a disk that keeps it no refusal is missed. */
export function within(file: string, dir: string): boolean {
  const inner = namesOf(file);
  const outer = namesOf(dir);
  if (!inner || !outer || outer.length > inner.length) return false;
  return outer.every((name, at) => same(name, inner[at]));
}

/** `dir` and a name inside it, as a path. */
export const joinPath = (dir: string, name: string) =>
  dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;

/** The name a new Offlane folder is given inside the picked one: the plain
 *  name if it is free, or the first free numbered one. Null when even the
 *  tenth is taken. */
export function freeName(
  entries: readonly string[],
  base: string,
): string | null {
  for (let at = 1; at <= 10; at += 1) {
    const name = at === 1 ? base : `${base} ${at}`;
    if (!entries.some((entry) => same(entry, name))) return name;
  }
  return null;
}

/** Whether `file` is inside `dir`, and not `dir` itself. */
const strictlyWithin = (file: string, dir: string) =>
  within(file, dir) && !within(dir, file);

/** Whether a real path is inside a cloud service's folder. */
const inCloud = (real: string, places: PickPlaces) =>
  places.cloud.some((dir) => strictlyWithin(real, dir));

/** The notes for an allowed folder. */
function notesFor(facts: PickFacts, places: PickPlaces): PickNote[] {
  const notes: PickNote[] = [];
  if (inCloud(facts.real, places)) notes.push('cloud');
  if (facts.otherDisk) notes.push('other-disk');
  if (facts.otherDisk || places.asks.some((dir) => within(facts.real, dir))) {
    notes.push('asks');
  }
  return notes;
}

/**
 * Judges a picked folder. `name` is what a new folder made inside it is
 * called, normally "Offlane". The order matters only for which reason is
 * given: every refusal is a refusal whichever comes first.
 */
export function judgePick(
  facts: PickFacts,
  places: PickPlaces,
  name: string,
): PickVerdict {
  const refused = (refusal: PickRefusal): PickVerdict => ({
    use: 'refused',
    refusal,
  });
  const names = namesOf(facts.real);
  if (!names) return refused('not-absolute');
  const real = facts.real;
  if (names.length === 0 || facts.diskTop) return refused('disk-top');
  // Where disks other than the startup disk appear, and each disk there.
  if (same(names[0], 'Volumes') && names.length <= 2) {
    return refused('disk-top');
  }
  // The home folder, or one that holds it, such as /Users.
  if (within(places.home, real)) return refused('home');
  // Every other folder at the top of the startup disk is the system's.
  if (names.length === 1) return refused('system');
  const cloud = inCloud(real, places);
  if (!cloud && places.system.some((dir) => within(real, dir))) {
    return refused('system');
  }
  if (!cloud && places.appData.some((dir) => within(real, dir))) {
    return refused('app-data');
  }
  // Inside the home folder, nothing above the folder may be hidden; above
  // the home folder, the system's own names are judged by the list.
  const homeNames = namesOf(places.home) ?? [];
  const below = within(real, places.home) ? names.slice(homeNames.length) : [];
  if (!cloud && below.some((part) => part.startsWith('.'))) {
    return refused('hidden');
  }
  // Another person's home folder: a folder beside the home folder.
  const homeParent = homeNames.slice(0, -1);
  if (
    homeNames.length > 0 &&
    names.length >= homeNames.length &&
    homeParent.every((part, at) => same(part, names[at])) &&
    !same(names[homeNames.length - 1], homeNames[homeNames.length - 1])
  ) {
    return refused('other-user');
  }
  if (facts.insideOfflane) return refused('inside-offlane');
  if (facts.kind === 'link') return refused('link');
  if (facts.kind === 'other') return refused('not-folder');
  if (facts.kind === 'missing' && !facts.parentIsFolder) {
    return refused('no-parent');
  }
  if (!facts.mine) return refused('other-user');
  if (!facts.writable) return refused('unwritable');
  const notes = notesFor(facts, places);
  if (facts.kind === 'missing') return { use: 'make', path: real, notes };
  if (facts.offlane) return { use: 'open', path: real, notes };
  if (facts.entries.length === 0) return { use: 'make', path: real, notes };
  const free = freeName(facts.entries, name);
  if (!free) return refused('crowded');
  return { use: 'inside', path: joinPath(real, free), notes };
}
