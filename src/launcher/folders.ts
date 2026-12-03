// What is inside a folder given to the launcher: the files it holds, by
// kind, and on request those in its subfolders. Read a little at a time,
// with the file system's own threads doing the reading, and stopped after a
// while, when asked, or at a number of files, so a folder of 100,000 files
// or one that loops never holds anything up. Links are never followed. No
// Electron import, so unit tests can load it.
import type { Dirent } from 'node:fs';
import { lstat, opendir, stat } from 'node:fs/promises';
import path from 'node:path';

import type { FileKind } from '../../../shared/fileKinds';
import { kindOf } from '../../../shared/launcher/held';
import {
  type FolderEntry,
  filesInFolder,
  isHiddenName,
  isPackageName,
} from '../../../shared/pageInput';

/** One file found inside. */
export interface FolderFile {
  path: string;
  kind: FileKind;
}

/** What was found inside a folder. */
export interface FolderScan {
  /** Those directly inside first, by name as Finder lists them, then each
   *  subfolder's in turn, the same way. */
  files: FolderFile[];
  /** Folders directly inside it, but for hidden ones and packages. */
  subfolders: number;
  /** It stopped at the most files it takes: there are more. */
  more: boolean;
  /** It ran out of time, or was stopped, before the end. */
  stopped: boolean;
  /** Folders macOS wouldn't let Offlane read. */
  unreadable: number;
}

export interface ScanOptions {
  /** How many levels of subfolders to look in: 0 for none. */
  levels: number;
  /** The most files to take. */
  limit: number;
  /** How long it may take, in milliseconds. */
  ms: number;
  signal?: AbortSignal;
  /** The time, a fake in tests. */
  now?: () => number;
  /** The file system, a fake in tests. */
  fs?: FolderFs;
}

/** What it reads with. */
export interface FolderFs {
  stat: typeof stat;
  lstat: typeof lstat;
  opendir: (
    dir: string,
    options: { bufferSize: number },
  ) => Promise<AsyncIterable<Dirent>>;
}

const realFs: FolderFs = { stat, lstat, opendir };

/** The most entries read from any one folder: past that it is too big to
 *  go through in the time there is. */
const MAX_ENTRIES = 50_000;

/** Whether an error is macOS refusing to let Offlane read something. */
const refused = (error: unknown) => {
  const code = (error as { code?: unknown }).code;
  return code === 'EACCES' || code === 'EPERM';
};

/** In the order Finder lists them: "clip 2" before "clip 10". */
const byName = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true });

/**
 * The files inside `root`, and as many levels of its subfolders as asked,
 * leaving out hidden files, packages and links. `root` itself was given by
 * the person, so it may be a link to a folder; nothing inside it is
 * followed, and no folder is read twice, so a loop ends at once.
 */
export async function scanFolder(
  root: string,
  { levels, limit, ms, signal, now = Date.now, fs = realFs }: ScanOptions,
): Promise<FolderScan> {
  const found: FolderScan = {
    files: [],
    subfolders: 0,
    more: false,
    stopped: false,
    unreadable: 0,
  };
  const deadline = now() + ms;
  const read = new Set<string>();
  const enough = () => {
    if (signal?.aborted || now() > deadline) found.stopped = true;
    return found.stopped || found.files.length >= limit;
  };

  const walk = async (dir: string, depth: number): Promise<void> => {
    if (enough()) return;
    let info;
    try {
      // The folder given may be a link to one; anything inside isn't
      // followed, and is looked at again once it has been read, in case it
      // became a link meanwhile.
      info = depth === 0 ? await fs.stat(dir) : await fs.lstat(dir);
    } catch (error) {
      if (refused(error)) found.unreadable += 1;
      return;
    }
    if (!info.isDirectory()) return;
    const key = `${info.dev}:${info.ino}`;
    if (read.has(key)) return;
    read.add(key);
    const entries: FolderEntry[] = [];
    try {
      const handle = await fs.opendir(dir, { bufferSize: 256 });
      for await (const entry of handle) {
        if (enough()) break;
        entries.push({
          name: entry.name,
          kind: entry.isSymbolicLink()
            ? 'link'
            : entry.isFile()
              ? 'file'
              : entry.isDirectory()
                ? 'folder'
                : 'other',
        });
        if (entries.length >= MAX_ENTRIES) {
          found.more = true;
          break;
        }
      }
    } catch (error) {
      if (refused(error)) found.unreadable += 1;
      return;
    }
    // Swapped for a link, or another folder, while it was read: what was
    // read isn't taken.
    const after = await (depth === 0 ? fs.stat(dir) : fs.lstat(dir)).catch(
      () => null,
    );
    if (
      !after?.isDirectory() ||
      after.ino !== info.ino ||
      after.dev !== info.dev
    ) {
      return;
    }
    const { names } = filesInFolder(
      entries,
      Math.max(0, limit - found.files.length),
    );
    for (const name of names) {
      found.files.push({ path: path.join(dir, name), kind: kindOf(name) });
    }
    const files = entries.filter(
      ({ name, kind }) => kind === 'file' && !isHiddenName(name),
    ).length;
    if (files > names.length) found.more = true;
    const folders = entries
      .filter(
        ({ name, kind }) =>
          kind === 'folder' && !isHiddenName(name) && !isPackageName(name),
      )
      .map(({ name }) => name)
      .sort(byName);
    if (depth === 0) found.subfolders = folders.length;
    if (depth >= levels) return;
    for (const name of folders) {
      // Full: what the rest hold isn't known, so there may be more.
      if (found.files.length >= limit) found.more = true;
      if (enough()) return;
      await walk(path.join(dir, name), depth + 1);
    }
  };

  await walk(root, 0);
  return found;
}

/** How long looking inside a folder may take. */
export const FOLDER_MS = 2000;

/** The most levels of subfolders looked in. */
export const FOLDER_LEVELS = 5;
