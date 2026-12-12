// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's own index of files, which the files view searches: what is
// looked in, what is never listed, when it waits for disk space, how a look
// stopped part way is carried on, and what the view and Settings say of it.
// The index itself is kept by the core (src/launcher/fileIndex/); these are
// its decisions, as pure functions, and how it ranks is in ./fileRank.ts.
// No Electron, Node or React imports, so main, the app's pages and the unit
// tests all load it.

/** Below this much free disk space the index stops growing… */
export const LOW_DISK_BYTES = 5 * 1024 ** 3;
/** …and only above this much does it go on: a little more, so that it
 *  doesn't stop and start with every file saved near the line. */
export const RESUME_DISK_BYTES = 6 * 1024 ** 3;

/** The most folders a person may add besides their home folder. */
export const MAX_INDEX_FOLDERS = 20;

/**
 * Folders whose insides are another program's own: macOS shows each as one
 * file, and a person never looks for what is inside. The package itself is
 * listed; nothing in it is.
 */
const PACKAGES = new Set([
  'app',
  'appex',
  'bundle',
  'component',
  'framework',
  'kext',
  'plugin',
  'prefpane',
  'qlgenerator',
  'saver',
  'xpc',
  'mdimporter',
  'photoslibrary',
  'photolibrary',
  'musiclibrary',
  'tvlibrary',
  'aplibrary',
  'imovielibrary',
  'fcpbundle',
  'logicx',
  'band',
  'pages',
  'numbers',
  'key',
  'rtfd',
  'xcodeproj',
  'xcworkspace',
  'xcassets',
  'playground',
  'scptd',
  'workflow',
  'pkg',
  'mpkg',
  'sparsebundle',
  'dSYM',
  'lproj',
  'nib',
  'storyboardc',
  'download',
]);

/** Folders never listed, at any depth: what tools make and keep for
 *  themselves, in their thousands. */
const NEVER = new Set(['node_modules', '.git', '.Trash', '.Trashes']);

/**
 * The folders the Music and TV apps keep their libraries in, as each folder
 * inside its parent ("Music/Music" is ~/Music/Music). macOS guards what is
 * inside them as the media library: a look reading there without Full Disk
 * Access made it ask the person to let Offlane use "your music, video
 * activity and media library". Offlane never asks for that, so without Full
 * Disk Access each is listed as one folder and never looked into. With it,
 * macOS asks nothing, and the person's own tracks and films in them are
 * listed like any other files.
 */
const MEDIA_LIBRARIES = new Set(['Music/Music', 'Music/iTunes', 'Movies/TV']);

/** What the index does with a folder it comes to. */
export type FolderPlan =
  /** Lists it and looks inside. */
  | 'enter'
  /** Lists it, as one file, and never looks inside. */
  | 'list'
  /** Leaves it, and all inside it, out. */
  | 'skip';

/** Whether a name ends in the extension of a package. */
export function isPackage(name: string): boolean {
  const dot = name.lastIndexOf('.');
  if (dot <= 0) return false;
  const extension = name.slice(dot + 1);
  return PACKAGES.has(extension) || PACKAGES.has(extension.toLowerCase());
}

/**
 * What to do with the folder `name`, found inside the folder `parent` (its
 * name alone). Library caches, node_modules, .git and the Trash are never
 * listed. A package is listed but not looked into, and so is a hidden
 * folder: those hold a program's own files, not the person's. A media
 * app's library is looked into only with Full Disk Access (`fullDisk`), as
 * the host found it: probing inside to find out is what made macOS ask.
 */
export function planFolder(
  name: string,
  parent: string,
  fullDisk = false,
): FolderPlan {
  if (NEVER.has(name)) return 'skip';
  // ~/Library/Caches, and the same in each app's container.
  if (name === 'Caches' && parent === 'Library') return 'skip';
  if (isPackage(name) || name.startsWith('.')) return 'list';
  if (!fullDisk && MEDIA_LIBRARIES.has(`${parent}/${name}`)) return 'list';
  return 'enter';
}

/**
 * Whether a path the index was told of belongs in it: every folder on the
 * way to it, from the folder looked in (`root`), is one it looks inside, and
 * it is not one that is never listed. `root` itself is always looked in, as
 * the person chose it. Both are absolute, with no slash at the end.
 * `fullDisk` is whether Offlane has Full Disk Access, as for planFolder.
 */
export function belongsInIndex(
  filePath: string,
  root: string,
  fullDisk = false,
): boolean {
  if (filePath === root) return true;
  if (!filePath.startsWith(root === '/' ? '/' : `${root}/`)) return false;
  const parts = filePath
    .slice(root === '/' ? 1 : root.length + 1)
    .split('/')
    .filter(Boolean);
  if (parts.length === 0) return false;
  let parent = root.slice(root.lastIndexOf('/') + 1);
  for (let at = 0; at < parts.length; at++) {
    const plan = planFolder(parts[at], parent, fullDisk);
    if (plan === 'skip') return false;
    // A package or hidden folder is listed, but nothing inside it is.
    if (plan === 'list' && at < parts.length - 1) return false;
    parent = parts[at];
  }
  return true;
}

/** The folder of those looked in that holds a path, if any. */
export function rootOf(
  filePath: string,
  roots: readonly string[],
): string | null {
  let best: string | null = null;
  for (const root of roots) {
    const inside =
      filePath === root || filePath.startsWith(root === '/' ? '/' : `${root}/`);
    if (inside && (best === null || root.length > best.length)) best = root;
  }
  return best;
}

/** A folder path written as the index keeps it: absolute, with no slash at
 *  the end, and nothing such as "." or ".." in it. Null for one that isn't
 *  that already. */
export function cleanFolder(folder: unknown): string | null {
  if (typeof folder !== 'string') return null;
  if (!folder.startsWith('/') || folder.length > 1024) return null;
  if (folder.includes('\0')) return null;
  const trimmed = folder.length > 1 ? folder.replace(/\/+$/, '') : folder;
  const parts = trimmed.split('/').slice(1);
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return trimmed === '/' ? '/' : null;
  }
  return trimmed || '/';
}

/**
 * Every folder looked in: the home folder, then those the person added, in
 * their order. One inside another is left out, as it is looked in already
 * (but not one in the home folder's Library, which the home folder's look
 * leaves out), and so is the top of the disk: that is everything, the
 * system's own files too.
 */
export function indexRoots(home: string, added: readonly string[]): string[] {
  const roots: string[] = [home];
  for (const raw of added) {
    const folder = cleanFolder(raw);
    if (!folder || folder === '/' || roots.includes(folder)) continue;
    // One in the home folder's Library is looked in on its own: the home
    // folder's look leaves Library out.
    const holder = rootOf(folder, roots);
    if (holder && !(holder === home && leftOutOfHome(folder, home, [home]))) {
      continue;
    }
    // One that holds folders already listed takes their place.
    for (let at = roots.length - 1; at >= 0; at--) {
      if (rootOf(roots[at], [folder])) roots.splice(at, 1);
    }
    roots.push(folder);
  }
  return roots;
}

/**
 * The folders the person added, with `chosen` added too: the same list for
 * one there already, or one the dialog gave nothing for. Throws, with why,
 * for the top of the disk, and past MAX_INDEX_FOLDERS.
 */
export function addIndexFolder(
  folders: readonly string[],
  chosen: unknown,
): string[] {
  const folder = cleanFolder(chosen);
  if (!folder || folders.includes(folder)) return [...folders];
  if (folder === '/') throw new Error('The whole disk can’t be indexed');
  if (folders.length >= MAX_INDEX_FOLDERS) {
    throw new Error(`There can be ${MAX_INDEX_FOLDERS} folders at most`);
  }
  return [...folders, folder];
}

/**
 * Whether the index waits for disk space: it stops below LOW_DISK_BYTES
 * free, and once stopped goes on only above RESUME_DISK_BYTES. A free space
 * that can't be read (null) changes nothing.
 */
export function waitsForDisk(free: number | null, waiting: boolean): boolean {
  if (free === null || !Number.isFinite(free)) return waiting;
  return waiting ? free < RESUME_DISK_BYTES : free < LOW_DISK_BYTES;
}

/** The most changes heard of at once that are looked at one by one: past
 *  that, so many have changed that looking at everything again is quicker. */
export const MAX_CHANGES = 5000;

/**
 * What to look at again after the folders watched said these paths
 * changed: each path once, in the order heard; or everything, when more
 * changed than can be looked at one by one.
 */
export function changesToLook(
  paths: Iterable<string>,
  max: number = MAX_CHANGES,
): { paths: string[] } | { everything: true } {
  const unique = new Set<string>();
  for (const one of paths) {
    unique.add(one);
    if (unique.size > max) return { everything: true };
  }
  return { paths: [...unique] };
}

/**
 * Whether a path is left out though it is inside a folder looked in: the
 * home folder's Library, which holds apps' own files, not the person's (and
 * Mail's and Messages' among them). Only when it is reached from the home
 * folder: a folder inside it that the person added is looked in.
 */
export function leftOutOfHome(
  filePath: string,
  home: string,
  roots: readonly string[],
): boolean {
  const library = `${home}/Library`;
  if (filePath !== library && !filePath.startsWith(`${library}/`)) {
    return false;
  }
  return rootOf(filePath, roots) === home;
}

/** The most often the index says how it is getting on. */
export const REPORT_EVERY_MS = 500;

/** How many batches are written between saves of where a look is. */
export const BATCHES_PER_SAVE = 20;

/** What the index is doing. */
export type FileIndexState =
  /** Not started: never asked for, turned off, or the launcher is off. */
  | 'off'
  /** Opening its database. */
  | 'starting'
  /** Making its database from one an older Offlane kept, which answers
   *  searches meanwhile. */
  | 'converting'
  /** Looking through the folders. */
  | 'looking'
  /** Up to date, and watching the folders. */
  | 'ready'
  /** Waiting for disk space. */
  | 'waiting'
  /** Its database couldn't be opened. */
  | 'failed';

/** What the index says of itself as it goes, at most every
 *  REPORT_EVERY_MS: whoever keeps it never counts its rows. */
export interface FileIndexProgress {
  state: FileIndexState;
  /** Files and folders listed. */
  files: number;
  /** The space it takes on disk, in bytes. */
  bytes: number;
  /** Folders it couldn't look inside on the last look. */
  unreadable: number;
  /** Whether no look through everything has ended yet: the files view
   *  then says how many are listed so far. */
  firstLook: boolean;
  /** Which database answers searches: the current one, one an older
   *  Offlane kept while the current one is made from it, or none. */
  answers: 'current' | 'older' | null;
  /** Why it couldn't start, with `state: 'failed'`. */
  message?: string;
}

/** What it says before it has said anything. */
export const NOTHING_YET: FileIndexProgress = {
  state: 'off',
  files: 0,
  bytes: 0,
  unreadable: 0,
  firstLook: false,
  answers: null,
};

/** How the index stands, for Settings › Launcher › File Search. */
export interface FileIndexStatus {
  state: FileIndexState;
  /** Files and folders listed. */
  files: number;
  /** The space it takes on disk, in bytes. */
  bytes: number;
  /** Folders it couldn't look inside on the last look: macOS keeps some
   *  from every app without Full Disk Access. */
  unreadable: number;
  /** The folders it looks in: the home folder first. */
  folders: string[];
  /** Whether the index has been asked for: until then nothing is made
   *  and no folder is read. */
  asked: boolean;
  /** Whether the first look through everything is still under way. */
  firstLook: boolean;
  /** Whether Offlane has Full Disk Access, as checked when the index last
   *  started; null when it couldn't be told. */
  fullDiskAccess: boolean | null;
  /** Whether Offlane had Full Disk Access and no longer has: some folders
   *  aren't listed now, though what was listed is kept. */
  accessLost: boolean;
  /** Why it couldn't start, with `state: 'failed'`. */
  message?: string;
}

/** The least time between two tellings of how the index stands while only
 *  its counts change during a look: a Settings page open on it keeps up
 *  without being told of every batch. */
export const STATUS_EVERY_MS = 1_000;

/** The same while it only watches the folders: the person's own work may
 *  change files all the time, and a count a few seconds old is fine. */
export const STATUS_WATCHING_EVERY_MS = 10_000;

/**
 * How long after the last telling a change from `before` to `after` is
 * told, in ms; null if it isn't worth telling. A new state, access found
 * or lost, a message or other folders are told at once (0), and so is the
 * size once it is first known, as it is measured just after a start and
 * Settings would show "under 1 KB" until it is told. Counts alone wait
 * their turn, as a look changes them with every batch it writes and the
 * person's work with every file it saves.
 */
export function statusTelling(
  before: FileIndexStatus,
  after: FileIndexStatus,
): number | null {
  if (
    before.state !== after.state ||
    before.asked !== after.asked ||
    before.fullDiskAccess !== after.fullDiskAccess ||
    before.accessLost !== after.accessLost ||
    before.message !== after.message ||
    (before.bytes === 0 && after.bytes > 0) ||
    before.folders.length !== after.folders.length ||
    before.folders.some((folder, at) => folder !== after.folders[at])
  ) {
    return 0;
  }
  if (
    before.files !== after.files ||
    before.bytes !== after.bytes ||
    before.unreadable !== after.unreadable ||
    before.firstLook !== after.firstLook
  ) {
    return after.state === 'looking' || after.state === 'converting'
      ? STATUS_EVERY_MS
      : STATUS_WATCHING_EVERY_MS;
  }
  return null;
}

const counted = (count: number): string => count.toLocaleString('en-GB');

/** The log's line when the index is deleted. */
export const DELETED_LINE = 'File index: deleted';

/**
 * The log's line for a look starting, ending or stopping part way, if the
 * change from `before` to `after` is one of those. `tookMs` is how long
 * the look ran, when its start was seen. Counts only: never a path or a
 * name, as the log may be sent with a report.
 */
export function lookLine(
  before: FileIndexProgress,
  after: FileIndexProgress,
  tookMs: number | null,
): string | null {
  const was = before.state === 'looking';
  const is = after.state === 'looking';
  if (!was && is) {
    return after.firstLook
      ? 'File index: looking (first look)'
      : 'File index: looking again';
  }
  if (!was || is) return null;
  if (after.state === 'ready') {
    const took =
      tookMs === null ? '' : ` in ${(Math.max(0, tookMs) / 1000).toFixed(1)} s`;
    const folders = after.unreadable === 1 ? 'folder' : 'folders';
    return `File index: looked, ${counted(after.files)} listed${took}, ${counted(after.unreadable)} ${folders} unreadable`;
  }
  // Failing is said where it happens, with why.
  if (after.state === 'failed') return null;
  return `File index: look stopped part way, ${counted(before.files)} listed so far`;
}

/** The files view's line while the first look runs. */
export const listingNote = (files: number): string =>
  `Listing your files… ${files.toLocaleString('en-GB')} so far`;

/** What main search shows first while the index looks through the
 *  person's files for them: how many are listed so far. */
export interface PreparingItem {
  files: number;
}

/** The title main search shows while the index looks. */
export const PREPARING_TITLE = 'Preparing Offlane…';

/** The line under it. */
export const preparingLine = (files: number): string =>
  `Listing your files · ${files.toLocaleString('en-GB')} so far`;

/**
 * What main search shows while the index looks, if it is looking: the
 * first look through everything, or one the person asked for with Look
 * Again. A look the index makes by itself (the weekly one, or after
 * macOS lost track of changes) is the index's own business, and the
 * launcher says nothing of it.
 */
export function preparingItem(
  progress: FileIndexProgress,
  askedToLook: boolean,
): PreparingItem | null {
  if (progress.state !== 'looking') return null;
  if (!progress.firstLook && !askedToLook) return null;
  return { files: progress.files };
}

/** The files view's line once Full Disk Access was taken away. */
export const ACCESS_LOST_NOTE =
  'Full Disk Access is off, so some folders aren’t listed';

/** The files view's line when more matched than were ranked. */
export const CAPPED_NOTE = 'Showing the best of many; type more';

/** The files view's line while there is no index. */
export const NO_INDEX_NOTE =
  'Turn on File Search in Settings › Launcher to find files by name';

/** The one line the files view shows above what was found, if any: how
 *  far the first look is, else lost access, else too many matches. */
export function filesNote({
  asked,
  progress,
  accessLost,
  capped,
}: {
  asked: boolean;
  progress: FileIndexProgress;
  accessLost: boolean;
  capped: boolean;
}): string | undefined {
  if (!asked) return NO_INDEX_NOTE;
  if (
    progress.firstLook &&
    (progress.state === 'looking' || progress.state === 'starting')
  ) {
    return listingNote(progress.files);
  }
  if (accessLost) return ACCESS_LOST_NOTE;
  if (capped) return CAPPED_NOTE;
  return undefined;
}

/**
 * Where a look through everything is, saved as it goes and as the index
 * stops, so that a core started again carries on from there rather than
 * starting over. Everything listed by this look carries `generation`; at
 * its end, what doesn't is gone.
 */
export interface LookState {
  generation: number;
  /** The folders looked in that have been looked through to the end. */
  done: string[];
  /** The folder looked in that is under way, and the folders inside it
   *  still to be read: reading them again lists nothing twice. */
  current: string | null;
  pending: string[];
  /** Folders that couldn't be read so far. */
  unreadable: number;
}

/** The most folders a saved look keeps still to read: past that, it is
 *  started again rather than saved, which lists nothing twice either. */
export const MAX_PENDING = 200_000;

/** A saved look as read back from the database, checked: null for one that
 *  isn't whole, which is then started afresh. */
export function readLookState(text: unknown): LookState | null {
  if (typeof text !== 'string') return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!value || typeof value !== 'object') return null;
  const { generation, done, current, pending, unreadable } = value as Record<
    string,
    unknown
  >;
  const folders = (list: unknown): string[] | null => {
    if (!Array.isArray(list) || list.length > MAX_PENDING) return null;
    const clean: string[] = [];
    for (const one of list) {
      const folder = cleanFolder(one);
      if (folder === null || folder !== one) return null;
      clean.push(folder);
    }
    return clean;
  };
  const doneFolders = folders(done);
  const pendingFolders = folders(pending);
  if (
    typeof generation !== 'number' ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !doneFolders ||
    !pendingFolders ||
    (current !== null &&
      (typeof current !== 'string' || cleanFolder(current) !== current)) ||
    typeof unreadable !== 'number' ||
    !Number.isSafeInteger(unreadable) ||
    unreadable < 0
  ) {
    return null;
  }
  return {
    generation,
    done: doneFolders,
    current: current as string | null,
    pending: pendingFolders,
    unreadable,
  };
}

/**
 * What to read in each folder looked in, carrying on from `saved` if there
 * is one: those already looked through are passed over; the one under way
 * starts from its folders still to read; a folder added since is looked
 * through whole, and one taken off isn't.
 */
export function lookPlan(
  roots: readonly string[],
  saved: LookState | null,
): { root: string; start: string[] }[] {
  const plan: { root: string; start: string[] }[] = [];
  for (const root of roots) {
    if (saved?.done.includes(root)) continue;
    const carried =
      saved && saved.current === root
        ? saved.pending.filter((folder) => rootOf(folder, [root]) === root)
        : null;
    plan.push({ root, start: carried && carried.length ? carried : [root] });
  }
  return plan;
}
