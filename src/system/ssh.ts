// SPDX-License-Identifier: GPL-3.0-or-later
// Reads the person's SSH settings and public keys from their ~/.ssh folder,
// in the core, with no program run. Only ~/.ssh/config, and files named
// "*.pub" that are files themselves (not links), small, and whose text
// reads as a public key, are ever read; no other file there is opened.
import { constants } from 'node:fs';
import { open, readdir } from 'node:fs/promises';
import path from 'node:path';

import {
  isPublicKeyName,
  keyRank,
  MAX_SSH_FILE,
  readPublicKey,
} from '../../shared/system/ssh';

/** A small file's text, or null where it isn't a file of its own or is
 *  too large. A link is never followed, so it can't lead elsewhere. */
async function smallFile(file: string): Promise<string | null> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_SSH_FILE) return null;
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

/** The settings file's text; empty where there is none. */
export async function readSshConfig(folder: string): Promise<string> {
  try {
    return (await smallFile(path.join(folder, 'config'))) ?? '';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // None, or a link, which isn't followed.
    if (code === 'ENOENT' || code === 'ELOOP') return '';
    throw error;
  }
}

/** The public keys in the folder, the newest kinds first. */
export async function readPublicKeys(
  folder: string,
): Promise<{ file: string; kind: string; key: string }[]> {
  let names: string[];
  try {
    names = await readdir(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const keys: { file: string; kind: string; key: string }[] = [];
  for (const file of names.filter(isPublicKeyName).sort()) {
    try {
      const text = await smallFile(path.join(folder, file));
      const key = text === null ? null : readPublicKey(text);
      if (key) keys.push({ file, ...key });
    } catch (error) {
      console.error('[launcher] A public key couldn’t be read:', error);
    }
  }
  return keys.sort((a, b) => keyRank(a.kind) - keyRank(b.kind));
}
