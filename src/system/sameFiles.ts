// SPDX-License-Identifier: GPL-3.0-or-later
// Whether two files hold the same bytes, read in the core with no program
// run: by size first, then by each one's SHA-256, read as a stream so a
// large file is never held in memory. Only files are compared.
import { readFile, stat } from 'node:fs/promises';

import { sha256File } from './checksum';

/** Whether two files are the same, byte for byte. */
export async function sameBytes(
  first: string,
  second: string,
): Promise<boolean> {
  const [a, b] = await Promise.all([stat(first), stat(second)]);
  if (!a.isFile() || !b.isFile()) throw new Error('Only files are compared');
  if (a.size !== b.size) return false;
  const [x, y] = await Promise.all([sha256File(first), sha256File(second)]);
  return x === y;
}

/** A file's bytes, where it is no larger than `max`; null otherwise. */
export async function smallBytes(
  file: string,
  max: number,
): Promise<Uint8Array | null> {
  const info = await stat(file);
  if (!info.isFile() || info.size > max) return null;
  return readFile(file);
}
