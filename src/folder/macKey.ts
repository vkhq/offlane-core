// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's key as this Mac keeps it, once its password has been
// typed here, so it isn't asked for again. The key is wrapped by the sealer
// passed in, which in the app is Electron's safeStorage and so a key in this
// Mac's Keychain, as the launcher database's keys are; the wrapped bytes are
// kept in one small file of this Mac's own, outside the folder, that only
// this store writes. Without the Keychain's key, the file opens nothing.
//
// The file names the folder whose key it holds, and a key is only ever
// given for that folder. One folder's key is kept at a time: keeping
// another's replaces it.
//
// Every read is of a file that something else might have changed, so it is
// checked: a link in its place, a file too large, or one that isn't what
// this store writes, gives no key and is left as it is. So does a Keychain
// that can't unwrap it now, as that may pass.
//
// No Electron import, so unit tests can load it.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';

import type { KeySealer } from '../launcher/db';
import { FOLDER_KEY_BYTES } from './key';

/** The file's name, in the folder the core keeps its own data in. */
export const MAC_KEY_FILE = 'folder-key.json';

/** What the file holds, as this store writes it. */
const VERSION = 1;
/** Far more than the file ever holds. */
const MAX_FILE_BYTES = 64 * 1024;

/** The folder's key, as this Mac keeps it. */
export interface MacFolderKey {
  /** The key kept for the folder `folderId`, or null when none is kept for
   *  it or it can't be read now. Never throws. */
  read(folderId: string): Promise<Buffer | null>;
  /** Keeps `key` for the folder `folderId`, in place of any kept before. */
  keep(folderId: string, key: Buffer): Promise<void>;
  /** Forgets the key, as when the folder is no longer used or Offlane's
   *  data is erased. Nothing of it is left. */
  forget(): Promise<void>;
}

/** The file's bytes, or null if there is none or it can't be one of ours. */
async function readSmall(file: string): Promise<Buffer | null> {
  let handle;
  try {
    // A link in the file's place is never followed.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    const bytes = await handle.readFile();
    return bytes.length > MAX_FILE_BYTES ? null : bytes;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * The key kept in `dir`/folder-key.json, wrapped by `sealer`. `dir` is
 * the core's own data folder, never the Offlane folder; it is always given,
 * so no test can reach a real one.
 */
export function macFolderKey(
  dir: string,
  sealer: KeySealer,
  log: (line: string) => void = () => {},
): MacFolderKey {
  const file = path.join(dir, MAC_KEY_FILE);
  // Writes and forgetting follow one another, so the last asked for is the
  // one left, and a key forgotten is never written back by a keep that was
  // still running.
  let queue: Promise<void> = Promise.resolve();
  const inTurn = (work: () => Promise<void>): Promise<void> => {
    const next = queue.then(work);
    queue = next.catch(() => {});
    return next;
  };

  const write = async (text: string) => {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmp = `${file}.${randomUUID()}.tmp`;
    try {
      // Readable by this user alone, and written whole before it replaces
      // the one there, so a crash leaves the old key or the new.
      await writeNew(tmp, text);
      await rename(tmp, file);
    } catch (error) {
      await rm(tmp, { force: true }).catch(() => {});
      throw error;
    }
  };

  return {
    async read(folderId) {
      await queue;
      const bytes = await readSmall(file);
      if (!bytes) return null;
      let found: unknown;
      try {
        found = JSON.parse(bytes.toString('utf8'));
      } catch {
        log("The folder's key kept on this Mac isn't whole.");
        return null;
      }
      if (
        typeof found !== 'object' ||
        found === null ||
        (found as Record<string, unknown>).v !== VERSION ||
        typeof (found as Record<string, unknown>).wrapped !== 'string'
      ) {
        return null;
      }
      const kept = found as { folder?: unknown; wrapped: string };
      if (kept.folder !== folderId) return null;
      let text: string;
      try {
        text = await sealer.decrypt(Buffer.from(kept.wrapped, 'base64'));
      } catch {
        log("The folder's key couldn't be unwrapped by the Keychain now.");
        return null;
      }
      const key = Buffer.from(text, 'base64');
      if (key.length !== FOLDER_KEY_BYTES || key.toString('base64') !== text) {
        return null;
      }
      return key;
    },
    keep(folderId, key) {
      if (key.length !== FOLDER_KEY_BYTES) {
        return Promise.reject(new Error('Not a folder key.'));
      }
      return inTurn(async () => {
        const wrapped = await sealer.encrypt(key.toString('base64'));
        await write(
          JSON.stringify({
            v: VERSION,
            folder: folderId,
            wrapped: wrapped.toString('base64'),
          }),
        );
      });
    },
    forget() {
      return inTurn(async () => {
        await rm(file, { force: true });
        // A write stopped before its swap leaves a wrapped key beside the
        // file, which must go too.
        let names: string[];
        try {
          names = await readdir(dir);
        } catch {
          return;
        }
        const stopped = names.filter(
          (name) =>
            name.startsWith(`${MAC_KEY_FILE}.`) && name.endsWith('.tmp'),
        );
        await Promise.all(
          stopped.map((name) => rm(path.join(dir, name), { force: true })),
        );
      });
    },
  };
}

/** Writes a new file that only this user can read; fails if it is there. */
async function writeNew(file: string, text: string): Promise<void> {
  const handle = await open(
    file,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
    0o600,
  );
  try {
    await handle.writeFile(text, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}
