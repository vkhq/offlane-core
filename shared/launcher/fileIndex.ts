// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's own index of files, for when Spotlight misses them: what is
// looked in, what is never listed, when it waits for disk space, and how
// what is typed is asked of it. The index itself is kept by the core
// (src/launcher/fileIndex/); these are its decisions, as pure functions.
// No Electron, Node or React imports, so main, the app's pages and the
// unit tests all load it.

/** Below this much free disk space the index stops growing… */
export const LOW_DISK_BYTES = 5 * 1024 ** 3;
/** …and only above this much does it go on: a little more, so that it
 *  doesn't stop and start with every file saved near the line. */
export const RESUME_DISK_BYTES = 6 * 1024 ** 3;

/** The most folders a person may add besides their home folder. */
export const MAX_INDEX_FOLDERS = 20;

/** The shortest word the index can look for: its search is made of runs of
 *  three characters. Shorter words only narrow what longer ones found. */
export const MIN_INDEX_WORD = 3;
/** The most words of a search used. */
const MAX_WORDS = 8;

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
 * folder: those hold a program's own files, not the person's.
 */
export function planFolder(name: string, parent: string): FolderPlan {
  if (NEVER.has(name)) return 'skip';
  // ~/Library/Caches, and the same in each app's container.
  if (name === 'Caches' && parent === 'Library') return 'skip';
  if (isPackage(name) || name.startsWith('.')) return 'list';
  return 'enter';
}

/**
 * Whether a path the index was told of belongs in it: every folder on the
 * way to it, from the folder looked in (`root`), is one it looks inside, and
 * it is not one that is never listed. `root` itself is always looked in, as
 * the person chose it. Both are absolute, with no slash at the end.
 */
export function belongsInIndex(filePath: string, root: string): boolean {
  if (filePath === root) return true;
  if (!filePath.startsWith(root === '/' ? '/' : `${root}/`)) return false;
  const parts = filePath
    .slice(root === '/' ? 1 : root.length + 1)
    .split('/')
    .filter(Boolean);
  if (parts.length === 0) return false;
  let parent = root.slice(root.lastIndexOf('/') + 1);
  for (let at = 0; at < parts.length; at++) {
    const plan = planFolder(parts[at], parent);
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
 * their order. One inside another is left out, as it is looked in already,
 * and so is the top of the disk: that is everything, the system's own
 * files too.
 */
export function indexRoots(home: string, added: readonly string[]): string[] {
  const roots: string[] = [home];
  for (const raw of added) {
    const folder = cleanFolder(raw);
    if (!folder || folder === '/') continue;
    if (rootOf(folder, roots)) continue;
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

/** What the index is asked for a search: the words it can look for, as an
 *  FTS5 query, and those too short, which only narrow what it found. */
export interface IndexQuery {
  match: string;
  narrow: string[];
}

/** Text as the index keeps and compares it: composed, so that a name
 *  macOS hands over decomposed still matches what is typed. */
export const indexText = (text: string): string => text.normalize('NFC');

/**
 * What was typed as a query of the index: each word, found anywhere in a
 * file's name or the folders above it. Null when no word is long enough to
 * look for: the index then has nothing to add to Spotlight's answer. Each
 * word is quoted, so nothing typed is taken for FTS5's own syntax.
 */
export function indexQuery(text: string): IndexQuery | null {
  const words = indexText(text)
    .split(/\s+/u)
    .filter(Boolean)
    .slice(0, MAX_WORDS);
  const long = words.filter((word) => [...word].length >= MIN_INDEX_WORD);
  if (long.length === 0) return null;
  return {
    match: long.map((word) => `"${word.replaceAll('"', '""')}"`).join(' AND '),
    narrow: words
      .filter((word) => [...word].length < MIN_INDEX_WORD)
      .map((word) => word.toLowerCase()),
  };
}

/** Whether a path has each of the short words of a search, anywhere, as the
 *  index's own search would find a longer one. */
export function hasShortWords(filePath: string, narrow: readonly string[]) {
  if (narrow.length === 0) return true;
  const text = indexText(filePath).toLowerCase();
  return narrow.every((word) => text.includes(word));
}

/** How the index stands, for Settings › Launcher. */
export interface FileIndexStatus {
  /** Off; opening its database; looking through the folders; up to date
   *  and watching them; waiting for disk space; or its database couldn't
   *  be opened. */
  state: 'off' | 'starting' | 'looking' | 'ready' | 'waiting' | 'failed';
  /** Files and folders listed. */
  files: number;
  /** The space it takes on disk, in bytes. */
  bytes: number;
  /** Folders it couldn't look inside on the last look: macOS keeps some
   *  from every app without Full Disk Access. */
  unreadable: number;
  /** The folders it looks in: the home folder first. */
  folders: string[];
  /** Why it couldn't start, with `state: 'failed'`. */
  message?: string;
}
