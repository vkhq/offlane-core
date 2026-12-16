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
// What is saved in the folder while it is copied, as a result finishing, is
// brought over by a last pass before the copy is used, and another just
// after (`catchUp`).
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
  stopped: () => boolean = () => false,
): Promise<Copied> {
  const making = path.join(
    path.dirname(to),
    `${MOVING}${randomBytes(6).toString('hex')}`,
  );
  const copied: Copied = { files: 0, bytes: 0, left: 0 };
  const pairs: [string, string][] = [];
  let entries = 0;
  const walk = async (src: string, dst: string, depth: number) => {
    if (depth > MAX_DEPTH) throw new Error('Too deep.');
    // Open to this user only, as the folder itself is.
    await mkdir(dst, { mode: 0o700 });
    for (const name of await readdir(src)) {
      if (stopped()) throw new Error('Stopped.');
      if ((entries += 1) > MAX_ENTRIES) throw new Error('Too many.');
      const inner = path.join(src, name);
      const info = await lstat(inner);
      if (info.isDirectory()) {
        await walk(inner, path.join(dst, name), depth + 1);
      } else if (info.isFile()) {
        const out = path.join(dst, name);
        await copyFile(inner, out, constants.COPYFILE_EXCL);
        // Private to this user, whatever the file was.
        await chmod(out, 0o600);
        pairs.push([inner, out]);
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
    await walk(from, making, 0);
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
 * being written when it was copied, is copied again. Nothing in `to` is
 * taken away, and links are never followed. Says how many files it copied.
 */
export async function catchUp(from: string, to: string): Promise<number> {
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
    for (const name of await readdir(src)) {
      if ((entries += 1) > MAX_ENTRIES) throw new Error('Too many.');
      // Never one of a copy's own hidden files from a pass before.
      if (name.startsWith(MOVING)) continue;
      const inner = path.join(src, name);
      const info = await lstat(inner);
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
    await walk(from, to, 0);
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
