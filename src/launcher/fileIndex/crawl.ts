// SPDX-License-Identifier: GPL-3.0-or-later
// Looks through a folder and every folder inside it, for the file index:
// each file and folder it finds is handed on in batches, and what is never
// listed (shared/launcher/fileIndex.ts) or named by the ignore file is
// left out, with all inside it. Links are listed but never followed. It
// waits a moment after each folder, so the core keeps answering while it
// looks through a whole home folder.
//
// With each batch it says which folders, read again, would cover all that
// isn't written yet, so that a look stopped part way carries on from there.
//
// On a Mac the index's process reads each folder whole in a few calls
// (src/native/file_index.mm), and the slower way, a name at a time, only
// where that fails. No Electron import, so unit tests load it.
import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { planFolder } from '../../../shared/launcher/fileIndex';
import type { FileIndexNative } from '../../native/fileIndex';
import type { KeepsFile } from '../providers/ignore';

import type { IndexEntry } from './writer';

/** What is in a folder, each with whether it is a folder and when it last
 *  changed; 'gone' for one no longer there, and 'unreadable' for one macOS
 *  won't let Offlane look inside. */
export type ReadFolder = (
  folder: string,
) => Promise<IndexEntry[] | 'gone' | 'unreadable'>;

/** How many files are looked at at once. */
const STATS_AT_ONCE = 64;
/** How many found are handed on together. */
export const BATCH = 1000;

/** One thing found in a folder, as the index keeps it. Only a real folder
 *  is one: a link to a folder is listed as a file, and never followed. */
async function entryOf(folder: string, dirent: Dirent): Promise<IndexEntry> {
  const filePath = path.join(folder, dirent.name);
  const info = await lstat(filePath).catch(() => null);
  return {
    path: filePath,
    folder: dirent.isDirectory(),
    mtime: info ? Math.round(info.mtimeMs) : null,
  };
}

export const readFolderFromDisk: ReadFolder = async (folder) => {
  let dirents: Dirent[];
  try {
    dirents = await readdir(folder, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'gone' : 'unreadable';
  }
  const entries: IndexEntry[] = [];
  for (let at = 0; at < dirents.length; at += STATS_AT_ONCE) {
    const some = dirents.slice(at, at + STATS_AT_ONCE);
    entries.push(
      ...(await Promise.all(some.map((one) => entryOf(folder, one)))),
    );
  }
  return entries;
};

/**
 * Reads folders with the native part's bulk read, each name once, and the
 * slower way (`slow`) where the bulk read fails. What the native part gives
 * is checked as well: a name that is empty, or holds a slash, is left out.
 */
export function readFolderNatively(
  native: Pick<FileIndexNative, 'readFolder'>,
  slow: ReadFolder = readFolderFromDisk,
): ReadFolder {
  return async (folder) => {
    // A path the native part refuses throws at once, not in the promise.
    const found = await Promise.resolve()
      .then(() => native.readFolder(folder))
      .catch(() => 'failed' as const);
    if (found === 'gone' || found === 'unreadable') return found;
    if (!Array.isArray(found)) return slow(folder);
    const seen = new Set<string>();
    const entries: IndexEntry[] = [];
    for (const one of found) {
      if (!Array.isArray(one)) continue;
      const [name, isFolder, mtime] = one;
      if (typeof name !== 'string' || name === '' || name.includes('/')) {
        continue;
      }
      if (name === '.' || name === '..' || seen.has(name)) continue;
      seen.add(name);
      entries.push({
        path: path.join(folder, name),
        folder: isFolder === true,
        mtime:
          typeof mtime === 'number' && Number.isFinite(mtime)
            ? Math.round(mtime)
            : null,
      });
    }
    return entries;
  };
}

export interface CrawlDeps {
  read?: ReadFolder;
  /** Whether the ignore file lets a path be listed. */
  keeps: KeepsFile;
  /** Whether Offlane has Full Disk Access, as the host found it: only then
   *  are the media apps' libraries looked into (planFolder). */
  fullDisk?: boolean;
  /** Takes a batch of what was found, with the folders that, read again
   *  once the batch is written, would find all the look has yet to hand
   *  on: asked for only when it is to be saved. */
  put: (
    entries: IndexEntry[],
    resumeFrom: () => string[],
  ) => void | Promise<void>;
  /** A folder that couldn't be looked inside: what was listed in it is
   *  kept, for when it can be. */
  unreadable: (folder: string) => void;
  /** Whether to stop looking: turned off, or waiting for disk space. */
  stopped: () => boolean;
  /** Waits a moment between folders, so the core keeps answering. */
  breathe?: () => Promise<void>;
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Looks through `start` (a folder, or the folders a look stopped part way
 * had still to read) and everything inside that is ever listed. A folder
 * started from isn't itself handed on: it is the folder chosen, or one
 * already handed on as it was found. Answers 'done', or 'stopped' if
 * `stopped` said so before the end: then what wasn't seen can't be said to
 * be gone.
 */
export async function crawl(
  start: string | readonly string[],
  deps: CrawlDeps,
): Promise<'done' | 'stopped'> {
  const read = deps.read ?? readFolderFromDisk;
  const breathe = deps.breathe ?? nextTurn;
  // The last read first, as each folder's own are pushed after it.
  const folders = typeof start === 'string' ? [start] : [...start].reverse();
  /** The folder being read, while some of what is in it is still to be
   *  handed on, and how many folders were left before it was taken. */
  let current: string | null = null;
  let before = 0;
  let batch: IndexEntry[] = [];
  const resumeFrom = () =>
    current === null
      ? [...folders].reverse()
      : [current, ...folders.slice(0, before).reverse()];
  const flush = async () => {
    if (batch.length === 0) return;
    const some = batch;
    batch = [];
    await deps.put(some, resumeFrom);
  };
  while (folders.length > 0) {
    if (deps.stopped()) return 'stopped';
    const folder = folders.pop() as string;
    const found = await read(folder);
    if (found === 'unreadable') {
      deps.unreadable(folder);
      continue;
    }
    if (found === 'gone') continue;
    current = folder;
    before = folders.length;
    const parent = path.basename(folder);
    for (const entry of found) {
      if (!deps.keeps(entry)) continue;
      if (entry.folder) {
        const plan = planFolder(
          path.basename(entry.path),
          parent,
          deps.fullDisk === true,
        );
        if (plan === 'skip') continue;
        if (plan === 'enter') folders.push(entry.path);
      }
      batch.push(entry);
      if (batch.length >= BATCH) await flush();
    }
    current = null;
    await breathe();
  }
  await flush();
  return deps.stopped() ? 'stopped' : 'done';
}
