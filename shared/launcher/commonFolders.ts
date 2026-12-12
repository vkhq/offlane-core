// SPDX-License-Identifier: GPL-3.0-or-later
// The folders everyone has (Desktop, Documents, Downloads and the like) as
// rows of their own in the main search: typing part of a name offers the
// folder, and ↵ opens it in Finder. They are file rows of a folder, so a
// face draws them as it draws any folder, but their ids name the folder,
// not its path, so pins, aliases and hotkeys made for one last. No
// Electron, Node or React imports, so main, the launcher page and the unit
// tests load it.
import { rankScored, type RankContext } from './rank';
import type { ActionId, LauncherItem, ScoredItem } from './types';

/** How a built-in folder's id begins: "folder:downloads". */
export const COMMON_FOLDER_PREFIX = 'folder:';

/** One of the folders offered, and where it is in a home folder. */
export interface CommonFolder {
  /** The end of its id, the same on every Mac. */
  key: string;
  title: string;
  /** Other words it is found by. */
  keywords: readonly string[];
  /** Where it is, given the home folder. */
  where: (home: string) => string;
}

/** Inside the home folder. */
const inHome =
  (...parts: string[]) =>
  (home: string) =>
    [home.replace(/\/+$/, ''), ...parts].join('/');

/** The folders, in the order they tie in. Each is offered only where it
 *  is on this Mac, iCloud Drive among them. */
export const COMMON_FOLDERS: readonly CommonFolder[] = [
  { key: 'home', title: 'Home', keywords: ['~', 'user'], where: inHome() },
  { key: 'desktop', title: 'Desktop', keywords: [], where: inHome('Desktop') },
  {
    key: 'documents',
    title: 'Documents',
    keywords: ['docs'],
    where: inHome('Documents'),
  },
  {
    key: 'downloads',
    title: 'Downloads',
    keywords: ['dl', 'download'],
    where: inHome('Downloads'),
  },
  {
    key: 'applications',
    title: 'Applications',
    keywords: ['apps'],
    where: () => '/Applications',
  },
  {
    key: 'pictures',
    title: 'Pictures',
    keywords: ['photos', 'images'],
    where: inHome('Pictures'),
  },
  { key: 'music', title: 'Music', keywords: [], where: inHome('Music') },
  {
    key: 'movies',
    title: 'Movies',
    keywords: ['videos'],
    where: inHome('Movies'),
  },
  {
    key: 'icloud-drive',
    title: 'iCloud Drive',
    keywords: ['icloud', 'cloud'],
    where: inHome('Library', 'Mobile Documents', 'com~apple~CloudDocs'),
  },
  // Finder shows this folder as the Trash, with its own window and its
  // Empty button, when it is opened.
  {
    key: 'trash',
    title: 'Trash',
    keywords: ['bin', 'recycle'],
    where: inHome('.Trash'),
  },
];

/** What can be done to a built-in folder, the first being what ↵ does.
 *  Never Move to Trash: these are folders macOS itself keeps. */
export const COMMON_FOLDER_ACTIONS = [
  'open',
  'reveal',
  'quick-look',
  'copy-path',
  'copy-name',
  'set-alias',
  'set-hotkey',
  'copy-deep-link',
  'pin',
  'unpin',
  'hide-item',
  'reset-ranking',
] as const satisfies readonly ActionId[];

const BY_ID: ReadonlyMap<string, CommonFolder> = new Map(
  COMMON_FOLDERS.map((folder) => [
    `${COMMON_FOLDER_PREFIX}${folder.key}`,
    folder,
  ]),
);

/** The built-in folder an id names, or null for any other id, however it
 *  begins: only the folders listed here have one. */
export const commonFolderOf = (itemId: unknown): CommonFolder | null =>
  (typeof itemId === 'string' && BY_ID.get(itemId)) || null;

/** A path as a row's second line shows it: with ~ for the home folder. */
export function shortPath(where: string, home: string): string {
  const base = home.replace(/\/+$/, '');
  if (where === base) return '~';
  return where.startsWith(`${base}/`) ? `~${where.slice(base.length)}` : where;
}

/** A built-in folder's row, as the main search lists it. */
export const commonFolderItem = (
  folder: CommonFolder,
  home: string,
): LauncherItem => ({
  id: `${COMMON_FOLDER_PREFIX}${folder.key}`,
  source: 'file',
  title: folder.title,
  subtitle: shortPath(folder.where(home), home),
  ...(folder.keywords.length > 0 && { keywords: [...folder.keywords] }),
  folder: true,
  actions: [...COMMON_FOLDER_ACTIONS],
});

/** What the folders are searched with: the person's use, aliases and
 *  pins, and which folders are on this Mac. */
export interface CommonFolderSearch {
  home: string;
  learnt: RankContext;
  pinned: readonly string[];
  hidden: readonly string[];
  /** Whether a folder is on this Mac. Asked only of folders that would be
   *  listed, so nothing is looked at for what isn't typed. */
  exists: (where: string) => boolean;
}

/** The most folder rows one search lists: all of them, if all match. */
const MAX_FOLDERS = COMMON_FOLDERS.length;

/**
 * The built-in folders for what is typed, scored as apps are, so they rank
 * among them by name and use. With nothing typed only those pinned are
 * given, for the empty launcher's Pinned section, never as suggestions.
 * Those hidden, and those not on this Mac, are never given.
 */
export function searchCommonFolders(
  text: string,
  { home, learnt, pinned, hidden, exists }: CommonFolderSearch,
): ScoredItem[] {
  const gone = new Set(hidden);
  const rows = COMMON_FOLDERS.map((folder) => commonFolderItem(folder, home));
  const there = (item: LauncherItem) => {
    const folder = commonFolderOf(item.id);
    return folder !== null && !gone.has(item.id) && exists(folder.where(home));
  };
  if (!text.trim()) {
    const wanted = new Set(pinned);
    return rows
      .filter((item) => wanted.has(item.id) && there(item))
      .map((item) => ({ item, score: 0 }));
  }
  // Those not on this Mac are dropped after ranking, so only the few that
  // match are looked for on the disk.
  return rankScored(text, rows, learnt, MAX_FOLDERS).filter(({ item }) =>
    there(item),
  );
}

/**
 * Rows with any that stands for the same folder as a built-in folder's row
 * left out: a file row ("file:" and its path) for a folder that is listed
 * as a built-in one already.
 */
export function withoutSameFolders<T extends { item: LauncherItem }>(
  found: readonly T[],
  folders: readonly LauncherItem[],
  home: string,
): T[] {
  if (folders.length === 0) return [...found];
  const paths = new Set(
    folders.flatMap((item) => {
      const folder = commonFolderOf(item.id);
      return folder ? [`file:${folder.where(home)}`] : [];
    }),
  );
  return found.filter(({ item }) => !paths.has(item.id));
}
