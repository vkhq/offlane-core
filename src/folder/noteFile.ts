// SPDX-License-Identifier: GPL-3.0-or-later
// A small note the core keeps on this Mac about the Offlane folder, in its
// own notes folder and never in the Offlane folder: read as untrusted, and
// written whole, beside the old one first and then swapped in, so a stop
// at any moment leaves the old note or the new one. No Electron import.
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** A note's text, or null where there is none, it is too large, or it is
 *  not a plain file (a link is never followed). */
export async function readNote(
  dir: string,
  name: string,
  maxBytes: number,
): Promise<string | null> {
  try {
    const handle = await open(
      path.join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > maxBytes) return null;
      return await handle.readFile('utf8');
    } finally {
      await handle.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

/** Writes a note whole, private to this user. Throws when it can't. */
export async function writeNote(
  dir: string,
  name: string,
  text: string,
): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/** Deletes a note; nothing when there is none. */
export function removeNote(dir: string, name: string): Promise<void> {
  return rm(path.join(dir, name), { force: true });
}
