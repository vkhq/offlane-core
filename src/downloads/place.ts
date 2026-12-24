// SPDX-License-Identifier: GPL-3.0-or-later
// Puts what a download or a stopped recording made into the save folder,
// never over a file that is there: under its own name, or "name (2)" and so
// on where that is taken, as every other result is named.
//
// No Electron import, so unit tests load it.
import path from 'node:path';

import { nextFreeName } from '../../shared/recipes/run';
import { moveNew } from '../tools/output';

/** Moves a file to a path only if nothing is there, else throws EEXIST. */
export type MoveNew = (from: string, to: string) => Promise<void>;

/** What a name is made of once nothing of the video's own is left. */
const NO_NAME = 'Untitled';

/**
 * A name yt-dlp made, without the dots it starts with: a link to a stream's
 * list is titled after it, ".m3u8" and all, and a file so named is hidden.
 * One whose title was nothing but dots has only the video's id left, in its
 * brackets, and is called Untitled.
 */
export function shownName(name: string): string {
  if (!name.startsWith('.')) return name;
  const left = name.replace(/^[.\s]+/, '');
  if (!left) return NO_NAME;
  return /^\[[^\]]*\](\.\w+)*$/.test(left) ? `${NO_NAME} ${left}` : left;
}

/** How many names are tried before giving up. */
const MOST_NAMES = 1000;

/**
 * Moves `from` into `dir` under `name`, or the next free one; its new path.
 * A name is never looked for first: the move itself is refused where a file
 * is, so one put there a moment before is safe too.
 */
export async function placeUnder(
  from: string,
  dir: string,
  name: string,
  move: MoveNew = moveNew,
): Promise<string> {
  for (let tries = 1; tries <= MOST_NAMES; tries += 1) {
    const to = path.join(dir, nextFreeName(name, tries));
    try {
      await move(from, to);
      return to;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw Object.assign(new Error('No free name'), { code: 'EEXIST' });
}
