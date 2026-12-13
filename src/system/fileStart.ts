// SPDX-License-Identifier: GPL-3.0-or-later
// The start of a file, read in the core with no program run: no more than
// asked for, and only from a file itself, never a folder.
import { open } from 'node:fs/promises';

/** Up to `bytes` from the start of a file. */
export async function readStart(
  file: string,
  bytes: number,
): Promise<Uint8Array> {
  const handle = await open(file, 'r');
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('Only a file is read');
    const buffer = new Uint8Array(Math.min(bytes, info.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}
