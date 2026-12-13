// SPDX-License-Identifier: GPL-3.0-or-later
// Split and Join, on the disk: a file is read through a stream into parts
// beside it, and parts are read in turn into one file. Nothing is ever
// written over a file that is there: each part, and the joined file, is
// made only where nothing is. A split or a join that fails, or is stopped,
// takes away everything it made, so nothing is left half-made. No
// Electron import, so unit tests load it.
import { createReadStream, createWriteStream, type WriteStream } from 'node:fs';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';

import { partName } from '../../shared/system/splitFiles';

/** Resolves once a stream being written has closed, so whether it opened
 *  its file is known for sure. */
const closed = (out: WriteStream): Promise<void> =>
  out.closed
    ? Promise.resolve()
    : new Promise((done) => {
        out.once('close', () => done());
      });

/** Takes away files made, as far as it can: one already gone is fine. */
async function takeAway(files: readonly string[]): Promise<void> {
  await Promise.all(
    files.map((file) =>
      rm(file, { force: true }).catch((error: unknown) => {
        console.error('[launcher] A part couldn’t be taken away:', error);
      }),
    ),
  );
}

/**
 * Splits a file into parts of `partBytes`, beside it: "name.ext.part001"
 * and on. Resolves with the parts made, in order. It rejects, having taken
 * away every part it made, where one couldn't be written, where one was
 * there already, or where `signal` stopped it.
 */
export async function splitFile(
  file: string,
  size: number,
  partBytes: number,
  signal: AbortSignal,
): Promise<string[]> {
  const made: string[] = [];
  const name = path.basename(file);
  let out: WriteStream | null = null;
  try {
    for (let start = 0, place = 1; start < size; start += partBytes) {
      signal.throwIfAborted();
      const part = path.join(path.dirname(file), partName(name, place));
      place += 1;
      // "wx": made only where nothing is; one there already fails it.
      out = createWriteStream(part, { flags: 'wx' });
      // Counted as made once it is opened, never before: a part that was
      // there already isn't this split's to take away.
      out.once('open', () => made.push(part));
      await pipeline(
        createReadStream(file, {
          start,
          end: Math.min(start + partBytes, size) - 1,
        }),
        out,
        { signal },
      );
    }
    return made;
  } catch (error) {
    // A part being opened as it was stopped says so once it has closed.
    if (out) await closed(out);
    await takeAway(made);
    throw error;
  }
}

/**
 * Joins parts, in order, into `target`, which mustn't be there. It
 * rejects, having taken away what it wrote, where a part couldn't be read,
 * the target couldn't be written or was there already, or `signal` stopped
 * it.
 */
export async function joinFiles(
  parts: readonly string[],
  target: string,
  signal: AbortSignal,
): Promise<void> {
  // "wx": made only where nothing is, so nothing is ever replaced.
  const out = createWriteStream(target, { flags: 'wx' });
  let opened = false;
  out.once('open', () => {
    opened = true;
  });
  async function* each(): AsyncGenerator<Buffer> {
    for (const part of parts) {
      signal.throwIfAborted();
      for await (const chunk of createReadStream(part)) yield chunk as Buffer;
    }
  }
  try {
    await pipeline(each, out, { signal });
  } catch (error) {
    await closed(out);
    if (opened) await takeAway([target]);
    throw error;
  }
}
