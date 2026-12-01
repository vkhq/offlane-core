// Files a tool page is given by a drop or ⌘V that main has to read for it:
// what Finder put on the clipboard, a picture copied from elsewhere, and
// the files inside a dropped folder. The page names them by saved-file
// token, never by path. No Electron, Node or React import, so main, the
// preload, the page and the unit tests all load it.
import type { SavedFile } from './types';

export const PAGE_INPUT_IPC = {
  /** page → main: nothing; main reads the clipboard then, and only then. */
  paste: 'page:paste',
  /** preload → main: the path of a folder dropped on the page. */
  folder: 'page:folder',
} as const;

/** The most files one drop or paste adds, as a run takes at most. */
export const MAX_PAGE_FILES = 1000;

/** A bigger picture on the clipboard isn't saved. */
export const MAX_PASTED_IMAGE_BYTES = 100 * 1024 * 1024;

/** What a paste or a folder gave. */
export interface PageFiles {
  files: SavedFile[];
  /** Things found but not added: subfolders, packages, links, or files
   *  past MAX_PAGE_FILES. Hidden files aren't counted. */
  left: number;
  /** Something was there that is never read: a password, say. */
  concealed?: true;
  /** The picture copied was over MAX_PASTED_IMAGE_BYTES. */
  tooBig?: true;
}

/** What the preload gives the page. */
export interface PageInputApi {
  /** Files or a picture on the clipboard; none when there are neither. */
  paste(): Promise<PageFiles>;
  /** The files directly inside a dropped folder. */
  folder(file: File): Promise<PageFiles>;
}

/**
 * Folders macOS shows as one file (an app, a photo library), told by their
 * extension: they are left out, as no tool takes one.
 */
const PACKAGES = new Set([
  'app',
  'aplibrary',
  'band',
  'bundle',
  'fcpbundle',
  'framework',
  'imovielibrary',
  'key',
  'kext',
  'logicx',
  'mpkg',
  'musiclibrary',
  'numbers',
  'pages',
  'photolibrary',
  'photoslibrary',
  'pkg',
  'playground',
  'plugin',
  'rtfd',
  'sparsebundle',
  'theater',
  'tvlibrary',
  'xcodeproj',
  'xcworkspace',
]);

/** Whether a folder named this is a package (see PACKAGES). */
export function isPackageName(name: string): boolean {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
  return ext !== undefined && PACKAGES.has(ext);
}

/** Hidden, as Finder hides it: a name starting with a dot. */
export const isHiddenName = (name: string) => name.startsWith('.');

/** What is in a folder, as far as is needed to choose from it. */
export interface FolderEntry {
  name: string;
  kind: 'file' | 'folder' | 'link' | 'other';
}

/**
 * The files a folder gives, by name, in the order Finder lists them: only
 * those directly inside, not hidden, and at most `limit`. `left` counts
 * what else was there (subfolders, packages, links, and files past the
 * limit), so it can be said; hidden ones are not, as they were never seen.
 */
export function filesInFolder(
  entries: readonly FolderEntry[],
  limit = MAX_PAGE_FILES,
): { names: string[]; left: number } {
  const shown = entries.filter((entry) => !isHiddenName(entry.name));
  const files = shown
    .filter((entry) => entry.kind === 'file')
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const names = files.slice(0, Math.max(0, limit));
  return { names, left: shown.length - names.length };
}

/** "Pasted Image 2026-11-30 at 10.15.32.png", in local time. */
export function pastedImageName(when = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, '0');
  const date = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())}`;
  const time = `${pad(when.getHours())}.${pad(when.getMinutes())}.${pad(when.getSeconds())}`;
  return `Pasted Image ${date} at ${time}.png`;
}

/** What is said of a drop or paste that left something out, or ''. */
export function leftOutNote(given: Pick<PageFiles, 'left' | 'tooBig'>) {
  if (given.tooBig) {
    return 'The picture copied is too large to add: the most is 100 MB.';
  }
  const { left } = given;
  if (left <= 0) return '';
  const what =
    left === 1 ? '1 item was' : `${left.toLocaleString('en-GB')} items were`;
  return `${what} left out: only files, and those directly inside a folder, are added, up to ${MAX_PAGE_FILES.toLocaleString('en-GB')}.`;
}
