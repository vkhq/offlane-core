// SPDX-License-Identifier: GPL-3.0-or-later
// What kind of image a file on disk is, by raw/detect.ts's one decision:
// for the handlers that look at a file before they hand it to the image
// worker or to an engine. The worker itself decides again on the bytes it
// reads, so what is checked is what is worked on.
//
// No Electron import.
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';

import { type ByteSource, type ImageKind, detectImage } from './raw/detect';

/** The most bytes one read gives, whatever is asked: far more than any
 *  directory the readers here need. */
const MAX_READ = 1024 * 1024;

/**
 * Opens `file` as a `ByteSource` for `use`, and closes it after; null if it
 * can't be opened or isn't a plain file. Opened without waiting, so a pipe
 * named like a picture is never waited on.
 */
export async function withFileSource<T>(
  file: string,
  use: (source: ByteSource) => Promise<T>,
): Promise<T | null> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    return await use({
      size: info.size,
      read: async (at, length) => {
        const wanted = Math.min(length, MAX_READ, info.size - at);
        if (!(at >= 0) || !(wanted > 0)) return new Uint8Array();
        const bytes = new Uint8Array(wanted);
        const { bytesRead } = await handle.read(bytes, 0, wanted, at);
        return bytes.subarray(0, bytesRead);
      },
    });
  } finally {
    await handle.close().catch(() => {});
  }
}

/** What kind of image `file` is. Anything that can't be read, or isn't a
 *  plain file, is nothing. */
export async function imageKindOf(file: string): Promise<ImageKind> {
  const kind = await withFileSource(file, (source) =>
    detectImage(source, path.basename(file)),
  ).catch(() => null);
  return kind ?? { format: null, rawExtension: null, headerPixels: null };
}
