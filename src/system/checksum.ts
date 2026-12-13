// SPDX-License-Identifier: GPL-3.0-or-later
// A file's SHA-256, read in the core as a stream, so a large file is never
// held in memory, and no program is run for it. Only a file is read: a
// folder, or anything else, is refused.
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';

/** The SHA-256 of a file, in lowercase hexadecimal. */
export async function sha256File(path: string): Promise<string> {
  const info = await stat(path);
  if (!info.isFile()) throw new Error('Only a file has a checksum');
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
