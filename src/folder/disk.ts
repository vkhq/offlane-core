// SPDX-License-Identifier: GPL-3.0-or-later
// Reading and writing files in the Offlane folder's `support`. The folder
// may have been handed to the person, changed by hand, or be on a disk that
// is unplugged in the middle of a write, so every step here is careful:
//
// - A link is never followed, in place of a file or of any folder on the
//   way to it: a link could send a write anywhere on the Mac.
// - A file is read through one handle, and refused past a size, so what is
//   measured is what is read and a huge file can't fill the core's memory.
// - A file is written whole: beside the old one first, then swapped in, so
//   a stop at any moment leaves the old contents or the new, and a failed
//   write leaves no stray file behind.
// - Only the folder itself and `support` are never made here: if either is
//   gone, the disk is away or the person removed it, and that is for the
//   folder's owner to decide on, not for a write to paper over.
//
// Errors say what went wrong in words for a person, never the path.
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';
import { constants, type Dirent } from 'node:fs';
import {
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';

import {
  idOfItemFile,
  isDay,
  isSplitName,
  ITEM_FOLDERS,
  type ItemFolder,
  HISTORY,
  LOCKED_END,
  SUPPORT,
  supportNames,
} from '../../shared/folder/layout';

/** Why something in the folder couldn't be read or written. */
export type FolderFault =
  /** The folder, or `support` in it, isn't there: a disk unplugged, or the
   *  folder moved or deleted. */
  | 'away'
  /** macOS, or the folder's permissions, said no. */
  | 'refused'
  | 'read-only'
  | 'full'
  /** A link where a file or a folder should be. */
  | 'link'
  /** Something other than a folder where one should be. */
  | 'not-folder'
  /** Something other than a file where one should be. */
  | 'not-file'
  | 'too-big'
  /** A path the layout doesn't allow. */
  | 'bad-path'
  /** A folder that must be empty, or not there, has something in it. */
  | 'not-empty'
  | 'failed';

const FAULT_WORDS: Readonly<Record<FolderFault, string>> = {
  away: 'The Offlane folder can’t be found.',
  refused: 'Offlane isn’t allowed to use the Offlane folder.',
  'read-only': 'The Offlane folder is on a disk that can’t be written.',
  full: 'The disk with the Offlane folder is full.',
  link: 'Something in the Offlane folder is a link, so Offlane won’t use it.',
  'not-folder': 'Something in the Offlane folder isn’t what Offlane put there.',
  'not-file': 'Something in the Offlane folder isn’t what Offlane put there.',
  'too-big': 'A file in the Offlane folder is too big.',
  'bad-path': 'Offlane can’t save that in the Offlane folder.',
  'not-empty': 'That folder isn’t empty.',
  failed: 'Offlane couldn’t use the Offlane folder.',
};

/** Something in the folder couldn't be read or written. `fault` says what,
 *  for the folder's owner to act on; the message is for a person. */
export class FolderError extends Error {
  readonly fault: FolderFault;
  constructor(fault: FolderFault, options?: { cause?: unknown }) {
    super(FAULT_WORDS[fault], options);
    this.name = 'FolderError';
    this.fault = fault;
  }
}

const codeOf = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code;

/** The fault a system error means. An unplugged disk shows as a missing
 *  file, a device that has gone, or an input/output error. */
export function faultOf(error: unknown): FolderFault {
  if (error instanceof FolderError) return error.fault;
  switch (codeOf(error)) {
    case 'ENOSPC':
    case 'EDQUOT':
      return 'full';
    case 'EROFS':
      return 'read-only';
    case 'EACCES':
    case 'EPERM':
      return 'refused';
    case 'ENOENT':
    case 'ENXIO':
    case 'ENODEV':
    case 'EIO':
      return 'away';
    case 'ELOOP':
      return 'link';
    case 'ENOTDIR':
      return 'not-folder';
    case 'EISDIR':
      return 'not-file';
    case 'EFBIG':
      return 'too-big';
    case 'ENAMETOOLONG':
      return 'bad-path';
    default:
      return 'failed';
  }
}

const asFolderError = (error: unknown) =>
  error instanceof FolderError
    ? error
    : new FolderError(faultOf(error), { cause: error });

/** The most one file in `support` may hold. Pad's largest picture is
 *  15 MB, and a locked file adds a little to what it holds. */
export const MAX_SUPPORT_FILE_BYTES = 20 * 1024 * 1024;

/** The most items one kind's folder is read for: Pad allows 10,000 pages
 *  and snippets 2,000, so this leaves room and still bounds a folder
 *  someone filled to hold the core up. */
export const MAX_LISTED = 25_000;

/** What writing goes through, so tests can make a disk full, read-only or
 *  unplugged at each step. */
export interface DiskSteps {
  /** Writes all of `bytes` through the handle, and makes sure they are on
   *  the disk before the file is swapped in. */
  writeAll: (handle: FileHandle, bytes: Uint8Array) => Promise<void>;
  /** Swaps the new file in. */
  rename: (from: string, to: string) => Promise<void>;
}

export const realSteps: DiskSteps = {
  writeAll: async (handle, bytes) => {
    await handle.writeFile(bytes);
    await handle.sync();
  },
  rename,
};

/** Checks that `dir` is a folder, not a link to one. */
async function checkFolder(dir: string): Promise<'folder' | 'missing'> {
  let info;
  try {
    info = await lstat(dir);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return 'missing';
    throw asFolderError(error);
  }
  if (info.isSymbolicLink()) throw new FolderError('link');
  if (!info.isDirectory()) throw new FolderError('not-folder');
  return 'folder';
}

/**
 * Walks from the Offlane folder down to the folder `names` leads to,
 * checking each is a folder and not a link. The Offlane folder and
 * `support` must be there; below them, a missing folder is made when
 * `make` is set, and otherwise the walk gives null.
 */
async function walk(
  root: string,
  names: readonly string[],
  make: boolean,
): Promise<string | null> {
  if ((await checkFolder(root)) === 'missing') throw new FolderError('away');
  let dir = root;
  for (const [at, name] of names.entries()) {
    dir = path.join(dir, name);
    if ((await checkFolder(dir)) === 'folder') continue;
    // `support` itself is never made here; see the top of this file.
    if (at === 0) throw new FolderError('away');
    if (!make) return null;
    try {
      // Open to this user only, as `support` itself is.
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      // Made by another write in the meantime, which is fine if it is a
      // folder; checked again below either way.
      if (codeOf(error) !== 'EEXIST') throw asFolderError(error);
    }
    await checkFolder(dir);
  }
  return dir;
}

/** The names of a path in `support`, or a refusal. */
function namesFor(relative: string): string[] {
  const names = supportNames(relative);
  if (!names) throw new FolderError('bad-path');
  return names;
}

/** Reads all of an open file, refusing more than `max` bytes. */
async function readHandle(handle: FileHandle, max: number): Promise<Buffer> {
  const info = await handle.stat();
  if (!info.isFile()) throw new FolderError('not-file');
  if (info.size > max) throw new FolderError('too-big');
  // One byte more than allowed is asked for, so a file that grew since it
  // was measured is caught rather than read in part.
  const buffer = Buffer.alloc(Math.min(info.size, max) + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(
      buffer,
      length,
      buffer.length - length,
      null,
    );
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  if (length > max) throw new FolderError('too-big');
  return buffer.subarray(0, length);
}

/**
 * Reads a file in `support`, as untrusted bytes, or gives null when it
 * isn't there. A link, a folder, a file past `max` bytes, or a folder on
 * the way that is a link, is refused with a FolderError.
 */
export async function readSupportFile(
  root: string,
  relative: string,
  max = MAX_SUPPORT_FILE_BYTES,
): Promise<Buffer | null> {
  const names = namesFor(relative);
  const dir = await walk(root, names.slice(0, -1), false);
  if (dir === null) return null;
  let handle: FileHandle;
  try {
    // Without following a link, and without waiting: a named pipe put in
    // a file's place can't hold the core up.
    handle = await open(
      path.join(dir, names[names.length - 1]),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return null;
    throw asFolderError(error);
  }
  try {
    return await readHandle(handle, max);
  } catch (error) {
    throw asFolderError(error);
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Whether two byte arrays hold the same. */
const sameBytes = (a: Uint8Array, b: Uint8Array) =>
  a.length === b.length && Buffer.compare(a, b) === 0;

/**
 * Writes a file in `support` whole: to a new file beside it, which is put
 * on the disk and then swapped in. Folders below `support` are made as
 * needed. A file that already holds these bytes isn't written again, so
 * an unchanged item never wakes the disk or a sync service; `written` says
 * which. A failed write throws a FolderError and leaves the old file as it
 * was, with nothing beside it. The new file's handle is in `held` while it
 * is open, so whoever owns the writes can close it if the disk hangs and
 * the write never ends.
 */
export async function writeSupportFile(
  root: string,
  relative: string,
  bytes: Uint8Array,
  steps: DiskSteps = realSteps,
  held?: Set<FileHandle>,
): Promise<{ written: boolean }> {
  if (bytes.length > MAX_SUPPORT_FILE_BYTES) throw new FolderError('too-big');
  const names = namesFor(relative);
  const name = names[names.length - 1];
  const dir = await walk(root, names.slice(0, -1), true);
  if (dir === null) throw new FolderError('away');
  const file = path.join(dir, name);
  // What is there now: never a folder; a link is replaced, never followed.
  try {
    const info = await lstat(file);
    if (info.isDirectory()) throw new FolderError('not-file');
    if (info.isFile() && info.size === bytes.length) {
      const old = await readSupportFile(root, relative).catch(() => null);
      if (old && sameBytes(old, bytes)) return { written: false };
    }
  } catch (error) {
    if (codeOf(error) !== 'ENOENT') throw asFolderError(error);
  }
  // Hidden, so file search and the Finder pass it by, and unique, so two
  // writes never share one. Made new, never through a link.
  const temp = path.join(dir, `.${name}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const handle = await open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    held?.add(handle);
    try {
      await steps.writeAll(handle, bytes);
    } finally {
      // Closed on every path; what was written is already on the disk.
      held?.delete(handle);
      await handle.close().catch(() => {});
    }
    await steps.rename(temp, file);
    return { written: true };
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw asFolderError(error);
  }
}

/**
 * Deletes a file in `support`. Gone already is fine. A link in a file's
 * place is removed itself, never what it points to; a folder is refused.
 */
export async function removeSupportFile(
  root: string,
  relative: string,
): Promise<void> {
  const names = namesFor(relative);
  const dir = await walk(root, names.slice(0, -1), false);
  if (dir === null) return;
  const file = path.join(dir, names[names.length - 1]);
  try {
    const info = await lstat(file);
    if (info.isDirectory()) throw new FolderError('not-file');
    await unlink(file);
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return;
    throw asFolderError(error);
  }
}

/** What a folder in `support` was found to hold. */
export interface Listing<T> {
  /** What could be one of this version's items, in order. */
  found: T[];
  /** How many entries weren't: other names, links, folders where files
   *  should be. They are left as they are, as a later Offlane may have
   *  put them there. */
  passed: number;
  /** Whether there were more than are read at most, so some weren't. */
  more: boolean;
}

/** A folder's entries, or none when it isn't there. */
async function entriesOf(dir: string | null): Promise<Dirent[]> {
  if (dir === null) return [];
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (codeOf(error) === 'ENOENT') return [];
    throw asFolderError(error);
  }
}

/** Sorts in place by code point, the same on every Mac. */
const ordered = (list: string[]) =>
  list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/**
 * The ids of one kind's items in `support`, read from the files' names
 * only: nothing is opened. Only plain files named as this version names
 * them count; for a split kind, only in the folder their id starts with.
 */
export async function listItems(
  root: string,
  folder: ItemFolder,
): Promise<Listing<string>> {
  const shape = ITEM_FOLDERS[folder];
  if (!shape) throw new FolderError('bad-path');
  try {
    const top = await walk(root, [SUPPORT, folder], false);
    const found: string[] = [];
    let passed = 0;
    const take = (entries: Dirent[], split?: string) => {
      for (const entry of entries) {
        const id = entry.isFile()
          ? idOfItemFile(folder, entry.name, split)
          : null;
        if (id === null) passed += 1;
        else if (found.length < MAX_LISTED) found.push(id);
        else return true;
      }
      return false;
    };
    const entries = await entriesOf(top);
    if (!shape.split) {
      const more = take(entries);
      return { found: ordered(found), passed, more };
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.isSymbolicLink() ||
        !isSplitName(entry.name)
      ) {
        passed += 1;
        continue;
      }
      const inner = await entriesOf(path.join(top as string, entry.name));
      if (take(inner, entry.name)) {
        return { found: ordered(found), passed, more: true };
      }
    }
    return { found: ordered(found), passed, more: false };
  } catch (error) {
    throw asFolderError(error);
  }
}

/** The days History has a file for in `support`, oldest first. */
export async function listHistoryDays(root: string): Promise<Listing<string>> {
  try {
    const top = await walk(root, [SUPPORT, HISTORY], false);
    const found: string[] = [];
    let passed = 0;
    for (const year of await entriesOf(top)) {
      if (!year.isDirectory() || !/^\d{4}$/.test(year.name)) {
        passed += 1;
        continue;
      }
      for (const entry of await entriesOf(
        path.join(top as string, year.name),
      )) {
        const day = entry.name.slice(0, -LOCKED_END.length);
        if (
          !entry.isFile() ||
          !entry.name.endsWith(LOCKED_END) ||
          !isDay(day) ||
          !day.startsWith(year.name)
        ) {
          passed += 1;
        } else if (found.length < MAX_LISTED) {
          found.push(day);
        } else {
          return { found: ordered(found), passed, more: true };
        }
      }
    }
    return { found: ordered(found), passed, more: false };
  } catch (error) {
    throw asFolderError(error);
  }
}
