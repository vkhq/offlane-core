// What Batch Rename's list is told of the files its page was given: where
// each one is, by a key in place of its folder's path, its dates, and the
// names already in its folder, so the list can say before anything happens
// which new names are taken. Only names leave here, never a path.
//
// No Electron import, so it can be driven by plain Node in tests.
import { createHmac, randomBytes } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat, opendir } from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_FOLDER_NAMES,
  type RenameFileInfo,
  type RenameInfo,
} from '../../shared/rename/info';

/** A secret of this run of the app, so a folder's key and a file's stamp
 *  can't be worked back to its path or the numbers they come from. */
const secret = randomBytes(32);

const keyOf = (text: string) =>
  createHmac('sha256', secret).update(text).digest('hex').slice(0, 24);

/** How many folders are read at once: each holds a descriptor open. */
const FOLDERS_AT_ONCE = 8;

/** A date the disk gave, or null for none (some disks give 0). */
const dateOf = (ms: number) => (Number.isFinite(ms) && ms > 0 ? ms : null);

/** Which file this is, its size and when it was last changed, as text that
 *  can't be worked back to them: what the list holds a file to, and what
 *  the job checks again just before it renames it. */
export const stampOf = (stats: BigIntStats) =>
  keyOf(`file\u0000${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeNs}`);

/** One file as the list is told of it, or null if it isn't there. Links
 *  are looked at, not followed: renaming one renames the link. */
async function fileInfo(file: string | null): Promise<RenameFileInfo | null> {
  if (file === null) return null;
  // The top of the disk has no name to change.
  const name = path.basename(file);
  if (!name) return null;
  try {
    const stats = await lstat(file, { bigint: true });
    return {
      name,
      folder: keyOf(`folder\u0000${path.dirname(file)}`),
      isFolder: stats.isDirectory(),
      created: dateOf(Number(stats.birthtimeMs)),
      modified: dateOf(Number(stats.mtimeMs)),
      stamp: stampOf(stats),
    };
  } catch {
    return null;
  }
}

/** The names in `folder`, or null for one that can't be read or holds more
 *  than `most`. Read entry by entry, so a huge folder is given up on
 *  without being read whole. */
async function namesIn(folder: string, most: number): Promise<string[] | null> {
  const names: string[] = [];
  try {
    const dir = await opendir(folder, { bufferSize: 256 });
    // Leaving the loop early closes the folder.
    for await (const entry of dir) {
      if (names.length >= most) return null;
      names.push(entry.name);
    }
    return names;
  } catch {
    return null;
  }
}

/** The most names listed in one answer, whatever the folders: a thousand
 *  files from a thousand full folders mustn't fill the memory. */
export const MAX_NAMES = 250_000;

/**
 * What the list needs to know of `files` (absolute paths, which only main
 * has, or null for one no longer known): each one in order, and the names in each of their folders, as long
 * as `most` in one folder and `total` in all allow.
 */
export async function renameInfo(
  files: readonly (string | null)[],
  {
    most = MAX_FOLDER_NAMES,
    total = MAX_NAMES,
  }: { most?: number; total?: number } = {},
): Promise<RenameInfo> {
  const found = await Promise.all(files.map(fileInfo));
  // Each folder once, under the key its files were given.
  const folders = new Map<string, string>();
  files.forEach((file, index) => {
    const info = found[index];
    if (info && file) folders.set(info.folder, path.dirname(file));
  });
  const queue = [...folders];
  const names: Record<string, string[]> = {};
  // What is left of `total`: each folder holds back as much as it may take
  // before it is read, and gives back what it didn't use.
  let left = total;
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [key, folder] = next;
      const held = Math.min(most, left);
      left -= held;
      const list = held > 0 ? await namesIn(folder, held) : null;
      left += held - (list?.length ?? 0);
      if (list) names[key] = list;
    }
  };
  await Promise.all(Array.from({ length: FOLDERS_AT_ONCE }, worker));
  return { files: found, folders: names };
}
