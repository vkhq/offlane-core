// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's layout: its two parts, the files and folders in
// `support`, and where each saved item goes. Every path here is relative to
// the Offlane folder and uses `/`, so what is written on one Mac is found on
// another wherever the folder was put. Nothing here touches the disk, and
// nothing of Node is imported: the app's pages read the same names.

/** The name a new Offlane folder is given when it's made inside another. */
export const FOLDER_NAME = 'Offlane';

/** Results, as plain files with their usual names. */
export const DATA = 'data';
/** Everything else Offlane keeps in the folder. */
export const SUPPORT = 'support';

/** The files at the top of `support`, by what they hold. */
export const SUPPORT_FILES = {
  readme: 'README.txt',
  version: 'version.json',
  folder: 'folder.json',
  contents: 'contents.json',
  settings: 'settings.json',
  thisMac: 'this-mac.json',
  shortcuts: 'shortcuts.json',
  learnt: 'learnt.locked',
  ignore: 'ignore',
} as const;

/** The folders in `support` that hold one file for each item: whether its
 *  files are locked, and whether they are split over folders named by the
 *  id's first two characters. Kinds that can pass a thousand items are
 *  split from the start, as splitting them later would move every file. */
export const ITEM_FOLDERS = {
  quicklinks: { locked: false, split: false },
  schemes: { locked: false, split: false },
  layouts: { locked: false, split: false },
  sessions: { locked: false, split: false },
  choices: { locked: false, split: false },
  snippets: { locked: true, split: true },
  recipes: { locked: true, split: false },
  rules: { locked: true, split: false },
  pad: { locked: true, split: true },
  'pad-pictures': { locked: true, split: true },
  signatures: { locked: true, split: false },
} as const satisfies Record<string, { locked: boolean; split: boolean }>;

export type ItemFolder = keyof typeof ITEM_FOLDERS;

/** History: one locked file for each day, in a folder for each year. */
export const HISTORY = 'history';

/** What people write themselves. Offlane makes `scripts` with the folder,
 *  as it is the only copy of them; the rest are reserved for later. */
export const SCRIPTS = 'scripts';
export const RESERVED_FOLDERS = [
  'extensions',
  'widgets',
  'extension-data',
] as const;

/** Every folder name `support` may hold that this version knows. Anything
 *  else there was put by a later Offlane or by hand, and is left alone. */
export const SUPPORT_FOLDERS: readonly string[] = [
  ...Object.keys(ITEM_FOLDERS),
  HISTORY,
  SCRIPTS,
  ...RESERVED_FOLDERS,
];

/** The ending of a locked file, and of one anyone can read. */
export const LOCKED_END = '.locked';
export const READABLE_END = '.json';

/** The longest item id, so that a file's name always fits the disk's
 *  limit of 255 bytes with room for its ending and a temporary name. */
export const MAX_ID_LENGTH = 128;

/**
 * Whether `id` may name an item's file. Lower-case letters, digits, `-` and
 * `_` only: the Mac's disks usually don't tell upper from lower case, so two
 * ids that differ only in case would be one file, and nothing here may name
 * a parent folder, a hidden file or a path. Two characters at least, as the
 * first two name the folder it is split into.
 */
export const isItemId = (id: unknown): id is string =>
  typeof id === 'string' &&
  id.length >= 2 &&
  id.length <= MAX_ID_LENGTH &&
  /^[a-z0-9_-]+$/.test(id);

/** The folder a split kind's item goes in: its id's first two characters. */
export const splitOf = (id: string) => id.slice(0, 2);

/** The path of one item's file, from the Offlane folder; null for an id
 *  that can't name a file. */
export function itemPath(folder: ItemFolder, id: string): string | null {
  const shape = ITEM_FOLDERS[folder];
  if (!shape || !isItemId(id)) return null;
  const name = `${id}${shape.locked ? LOCKED_END : READABLE_END}`;
  return shape.split
    ? `${SUPPORT}/${folder}/${splitOf(id)}/${name}`
    : `${SUPPORT}/${folder}/${name}`;
}

/** The id a file in an item folder names, or null when it is no item's
 *  file: another ending, a name that isn't an id, or a split kind's file
 *  in a folder its id doesn't start with. */
export function idOfItemFile(
  folder: ItemFolder,
  name: string,
  split?: string,
): string | null {
  const shape = ITEM_FOLDERS[folder];
  if (!shape) return null;
  const end = shape.locked ? LOCKED_END : READABLE_END;
  if (!name.endsWith(end)) return null;
  const id = name.slice(0, -end.length);
  if (!isItemId(id)) return null;
  if (shape.split && splitOf(id) !== split) return null;
  if (!shape.split && split !== undefined) return null;
  return id;
}

/** Whether `name` could be the folder a split kind's items are put in. */
export const isSplitName = (name: string) => /^[a-z0-9_-]{2}$/.test(name);

/** Whether `day` is a real day written as YYYY-MM-DD. */
export function isDay(day: unknown): day is string {
  if (typeof day !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return false;
  const [year, month, date] = match.slice(1).map(Number);
  const at = new Date(Date.UTC(year, month - 1, date));
  return (
    year >= 2000 &&
    at.getUTCFullYear() === year &&
    at.getUTCMonth() === month - 1 &&
    at.getUTCDate() === date
  );
}

/** The path of one day's History, from the Offlane folder. */
export function historyPath(day: string): string | null {
  if (!isDay(day)) return null;
  return `${SUPPORT}/${HISTORY}/${day.slice(0, 4)}/${day}${LOCKED_END}`;
}

/** Whether a name holds a control character, such as a line break. */
const hasControl = (name: string) =>
  [...name].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });

/** The longest relative path written, and the most folders deep. */
const MAX_PATH_BYTES = 1024;
const MAX_DEPTH = 8;

/**
 * Splits a path inside the Offlane folder into its names, or gives null
 * when it isn't one Offlane may write: absolute, empty, too deep, with a
 * name that is empty, `.`, `..`, hidden, too long or holds a control
 * character, or outside `support`. Results in `data` are saved by the tools,
 * never through here.
 */
export function supportNames(relative: string): string[] | null {
  if (typeof relative !== 'string' || relative.length > MAX_PATH_BYTES) {
    return null;
  }
  const names = relative.split('/');
  if (names.length < 2 || names.length > MAX_DEPTH) return null;
  if (names[0] !== SUPPORT) return null;
  for (const name of names) {
    if (
      name === '' ||
      name.startsWith('.') ||
      name.length > 200 ||
      hasControl(name)
    ) {
      return null;
    }
  }
  return names;
}

/** The support version a folder this Offlane makes starts at. */
export const FIRST_SUPPORT_VERSION = 1;

/**
 * `version.json` for a folder just made. Its first three keys never change
 * in any version, as every Offlane, past or future, must be able to read
 * them; it is read before anything else, so it is never locked.
 */
export const firstVersionFile = (writtenBy: string) => ({
  version: FIRST_SUPPORT_VERSION,
  needs: FIRST_SUPPORT_VERSION,
  writtenBy,
  migrated: [] as unknown[],
});

/** A folder's id: made at random with it, and never changed, so a folder
 *  that was renamed or moved is known again. */
export const isFolderId = (id: unknown): id is string =>
  typeof id === 'string' &&
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

/** `folder.json` for a folder just made. What else it comes to hold (the
 *  Mac using it, its key) is added beside these, never in their place. */
export const firstFolderFile = (id: string, made: number) => ({
  id,
  made: new Date(made).toISOString(),
});

/** The id in a `folder.json` that was read, or null when it has none. */
export function folderIdOf(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  const id = (value as { id?: unknown }).id;
  return isFolderId(id) ? id : null;
}

/** What `support/README.txt` says. */
export const README = `This folder is where Offlane keeps what you make, so that you can copy it to another Mac.

data      Your results, as ordinary files. Open, move or delete them as you like.
support   What Offlane needs to be as you left it: settings, aliases, quicklinks,
          snippets, notes, recipes, history and more.

In support, these are yours to change:
  scripts     your script commands. This folder is their only copy.
  ignore      what file search leaves out, one pattern to a line.

Everything else in support is written by Offlane. Please don't change it by
hand: Offlane writes it again from what it has.

Files ending in .locked are encrypted with your Offlane folder's password.
Nobody can read them without it, us included.

Use this folder on one Mac at a time.
`;
