// SPDX-License-Identifier: GPL-3.0-or-later
// Copying the Offlane folder to a new place, for a move: every folder and
// file is copied, then every file is read back and compared with the one it
// came from, before anything uses the copy. A move is never a bare rename
// across disks, which can stop half-way with the folder split between two.
//
// The copy is put together under a hidden name beside where it goes, then
// renamed into place in one step, so a folder is there whole or not at all;
// a copy stopped half-way is hidden and cleared away. Links are never
// followed or copied: a folder someone handed over could point anywhere.
// They are counted, and so is anything else that isn't a plain file or
// folder, and the move goes on without them, as the folder itself never
// makes any.
//
// The part of the folder where results are saved is copied as it is found:
// a file there that grows, is renamed or goes while it is copied is no
// failure, as a result finishing during the move does all three. That part
// isn't compared; a last pass before the copy is used, and another just
// after, bring over what changed (`catchUp`). The rest of the folder is
// compared file by file.
//
// No Electron import.
import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  open,
  readdir,
  rename,
  rm,
  rmdir,
  statfs,
} from 'node:fs/promises';
import path from 'node:path';

/** The most entries a copy takes: far more than a folder holds. */
const MAX_ENTRIES = 1_000_000;
/** How deep a copy goes: the folder's own layout is three deep. */
const MAX_DEPTH = 64;

/** What the Finder leaves in a folder by itself. */
const FINDER_OWN = new Set(['.DS_Store', '.localized']);

/** What a hidden copy under way is called, beside where it goes. */
export const MOVING = '.offlane-moving-';

/** What a copy did. */
export interface Copied {
  files: number;
  bytes: number;
  /** Links and other things that aren't files or folders: left behind. */
  left: number;
  /** Files copied from the parts copied as found, each by its path within
   *  the copy, so a later pass can take away one that has gone since. */
  loose: string[];
}

export interface CopyOptions {
  /** Ends the copy early, as a failure. */
  stopped?: () => boolean;
  /** Folders within the one copied whose files may change as they are
   *  copied: where results are saved. */
  loose?: string[];
  /** Folders always compared file by file, even inside one of `loose`:
   *  the folder's own part, when results are saved in the folder itself. */
  strict?: string[];
  /** Told each time an entry is reached, with how many have been. */
  progress?: (entries: number) => void;
}

const gone = (error: unknown) =>
  (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';

/** Whether `inner` is `dir` or inside it. */
function isWithin(inner: string, dir: string): boolean {
  const rel = path.relative(dir, inner);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Why a copy failed: said in the move's own words, never with a path. */
export class CopyFailed extends Error {
  constructor(options?: { cause?: unknown }) {
    super('The folder couldn’t be copied.', options);
    this.name = 'CopyFailed';
  }
}

/** A file's SHA-256. A link put in its place since it was looked at is
 *  never read. */
async function digestOf(file: string): Promise<string> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const hash = createHash('sha256');
    for await (const chunk of handle.createReadStream({ autoClose: false })) {
      hash.update(chunk as Buffer);
    }
    return hash.digest('hex');
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Whether a failure was the disk running out of space, wherever in its
 *  causes that was said. */
export function wasFull(error: unknown): boolean {
  let at: unknown = error;
  for (let depth = 0; depth < 8 && at instanceof Error; depth += 1) {
    if ((at as NodeJS.ErrnoException).code === 'ENOSPC') return true;
    at = at.cause;
  }
  return false;
}

/**
 * How many bytes the files in the folder at `root` hold, as a copy of it
 * would need: links and anything else that isn't a file or a folder are
 * passed by, as a copy leaves them. Null where it couldn't all be read,
 * or it holds more than a copy takes.
 */
export async function folderBytes(root: string): Promise<number | null> {
  let bytes = 0;
  let entries = 0;
  const walk = async (dir: string, depth: number): Promise<boolean> => {
    if (depth > MAX_DEPTH) return false;
    for (const name of await readdir(dir)) {
      if ((entries += 1) > MAX_ENTRIES) return false;
      const inner = path.join(dir, name);
      const info = await lstat(inner);
      if (info.isDirectory()) {
        if (!(await walk(inner, depth + 1))) return false;
      } else if (info.isFile()) {
        bytes += info.size;
      }
    }
    return true;
  };
  try {
    const top = await lstat(root);
    if (top.isSymbolicLink() || !top.isDirectory()) return null;
    return (await walk(root, 0)) ? bytes : null;
  } catch {
    return null;
  }
}

/** The bytes free for this user on the disk `dir` is on, or null where
 *  that can't be told. */
export async function freeBytes(dir: string): Promise<number | null> {
  try {
    const info = await statfs(dir);
    return Number(info.bavail) * Number(info.bsize);
  } catch {
    return null;
  }
}

/**
 * Copies the folder at `from` to `to`, which must not be there yet, and
 * whose parent must be. Every file is compared with its copy before the
 * copy is put in place. On any failure nothing is left at `to`, and the
 * folder at `from` is as it was. `stopped` ends the copy early, as a
 * failure.
 */
export async function copyFolder(
  from: string,
  to: string,
  options: CopyOptions = {},
): Promise<Copied> {
  const stopped = options.stopped ?? (() => false);
  const loose = (options.loose ?? []).map((dir) => path.resolve(dir));
  const strict = (options.strict ?? []).map((dir) => path.resolve(dir));
  const making = path.join(
    path.dirname(to),
    `${MOVING}${randomBytes(6).toString('hex')}`,
  );
  const copied: Copied = { files: 0, bytes: 0, left: 0, loose: [] };
  const pairs: [string, string][] = [];
  let entries = 0;
  const walk = async (
    src: string,
    dst: string,
    depth: number,
    asFound: boolean,
  ) => {
    if (depth > MAX_DEPTH) throw new Error('Too deep.');
    // Open to this user only, as the folder itself is.
    await mkdir(dst, { mode: 0o700 });
    let names: string[];
    try {
      names = await readdir(src);
    } catch (error) {
      // A folder of results taken away as it was reached.
      if (asFound && gone(error)) return;
      throw error;
    }
    for (const name of names) {
      if (stopped()) throw new Error('Stopped.');
      if ((entries += 1) > MAX_ENTRIES) throw new Error('Too many.');
      options.progress?.(entries);
      const inner = path.join(src, name);
      const loosely =
        !strict.some((dir) => isWithin(inner, dir)) &&
        (asFound || loose.some((dir) => isWithin(inner, dir)));
      let info;
      try {
        info = await lstat(inner);
      } catch (error) {
        // Renamed or taken away since the folder was listed.
        if (loosely && gone(error)) continue;
        throw error;
      }
      if (info.isDirectory()) {
        await walk(inner, path.join(dst, name), depth + 1, loosely);
      } else if (info.isFile()) {
        const out = path.join(dst, name);
        try {
          await copyFile(inner, out, constants.COPYFILE_EXCL);
        } catch (error) {
          if (loosely && gone(error)) continue;
          throw error;
        }
        // Private to this user, whatever the file was.
        await chmod(out, 0o600);
        if (loosely) copied.loose.push(path.relative(making, out));
        else pairs.push([inner, out]);
        copied.files += 1;
        copied.bytes += info.size;
      } else {
        copied.left += 1;
      }
    }
  };
  try {
    const top = await lstat(from);
    if (top.isSymbolicLink() || !top.isDirectory()) {
      throw new Error('Not a folder.');
    }
    await walk(from, making, 0, false);
    for (const [src, dst] of pairs) {
      if (stopped()) throw new Error('Stopped.');
      const [a, b] = await Promise.all([digestOf(src), digestOf(dst)]);
      if (a !== b) throw new Error('A copy differs.');
    }
    // An empty folder where the copy goes is taken away first, as a
    // rename onto it would fail; one holding anything refuses the move.
    // What the Finder leaves on its own doesn't count, as when the folder
    // was picked, and goes with it.
    const there = await readdir(to).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (there) {
      if (there.some((name) => !FINDER_OWN.has(name))) {
        throw new Error('Not empty.');
      }
      for (const name of there) await rm(path.join(to, name));
      await rmdir(to);
    }
    await rename(making, to);
    return copied;
  } catch (error) {
    await rm(making, { recursive: true, force: true }).catch(() => {});
    throw new CopyFailed({ cause: error });
  }
}

/**
 * Brings a copy up to date with what was written in `from` since it was
 * copied: each file that `to` lacks, or holds at another size, as one still
 * being written when it was copied, is copied again. Of what is in `to`,
 * only files named in `copiedBefore` (paths within `to`, as the copy made
 * them) that have gone from `from` are taken away; links are never
 * followed. What is in `skip` (folders within `from`) is never looked at:
 * the folder's own part, which its owner writes in the copy once it is in
 * use, and which an older file must never be put over. Says how many files
 * it copied.
 */
export async function catchUp(
  from: string,
  to: string,
  copiedBefore: readonly string[] = [],
  skip: readonly string[] = [],
): Promise<number> {
  const passed = skip.map((dir) => path.resolve(dir));
  const skipped = (file: string) => passed.some((dir) => isWithin(file, dir));
  let copiedNow = 0;
  let entries = 0;
  const walk = async (src: string, dst: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Error('Too deep.');
    const there = await lstat(dst).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!there) await mkdir(dst, { mode: 0o700 });
    else if (there.isSymbolicLink() || !there.isDirectory()) {
      throw new Error('Not a folder.');
    }
    let names: string[];
    try {
      names = await readdir(src);
    } catch (error) {
      if (depth > 0 && gone(error)) return;
      throw error;
    }
    for (const name of names) {
      if ((entries += 1) > MAX_ENTRIES) throw new Error('Too many.');
      // Never one of a copy's own hidden files from a pass before.
      if (name.startsWith(MOVING)) continue;
      const inner = path.join(src, name);
      if (skipped(inner)) continue;
      // Renamed or taken away since the folder was listed: the next pass,
      // or the place it was renamed to, brings it.
      const info = await lstat(inner).catch((error: unknown) => {
        if (gone(error)) return null;
        throw error;
      });
      if (!info) continue;
      const out = path.join(dst, name);
      if (info.isDirectory()) {
        await walk(inner, out, depth + 1);
      } else if (info.isFile()) {
        const kept = await lstat(out).catch(() => null);
        if (kept && kept.isFile() && kept.size === info.size) continue;
        if (kept && !kept.isFile()) throw new Error('Not a file.');
        // Copied beside it and renamed over it, so the file is there whole
        // or as it was.
        const making = path.join(
          dst,
          `${MOVING}${randomBytes(6).toString('hex')}`,
        );
        try {
          await copyFile(inner, making, constants.COPYFILE_EXCL);
          await chmod(making, 0o600);
          await rename(making, out);
        } catch (error) {
          await rm(making, { force: true }).catch(() => {});
          if (gone(error)) continue;
          throw error;
        }
        copiedNow += 1;
      }
    }
  };
  try {
    const top = await lstat(from);
    if (top.isSymbolicLink() || !top.isDirectory()) {
      throw new Error('Not a folder.');
    }
    if (skipped(path.resolve(from))) return 0;
    await walk(from, to, 0);
    // What the move copied as found and has gone from where it came from
    // since, as a partial file renamed once finished, goes from the copy
    // too. Nothing else is ever taken away.
    for (const within of copiedBefore) {
      const was = path.join(from, within);
      const copy = path.join(to, within);
      if (!isWithin(copy, to) || within === '' || skipped(was)) continue;
      const still = await lstat(was).catch((error: unknown) => {
        if (gone(error)) return null;
        throw error;
      });
      if (still) continue;
      const kept = await lstat(copy).catch(() => null);
      if (kept?.isFile()) await rm(copy, { force: true });
    }
    return copiedNow;
  } catch (error) {
    throw new CopyFailed({ cause: error });
  }
}

/**
 * Clears away what a copy stopped half-way left in `dir`: only folders
 * named as a copy under way is, never a link, and nothing else.
 */
export async function clearMoving(dir: string): Promise<void> {
  const names = await readdir(dir).catch(() => [] as string[]);
  for (const name of names) {
    if (!name.startsWith(MOVING)) continue;
    const inner = path.join(dir, name);
    const info = await lstat(inner).catch(() => null);
    if (!info?.isDirectory()) continue;
    await rm(inner, { recursive: true, force: true }).catch(() => {});
  }
}
