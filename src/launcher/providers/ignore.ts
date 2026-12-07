// SPDX-License-Identifier: GPL-3.0-or-later
// The person's ignore file, ~/.offlaneignore, as file search uses it: its
// rules are worked out again only when it has changed, and never from more
// than a small file. It sits
// in the home folder itself, which macOS lets any app read without asking.
// No Electron import, so unit tests can load it.
import { open } from 'node:fs/promises';
import path from 'node:path';

import {
  type IgnoreRule,
  isIgnored,
  parseIgnore,
} from '../../../shared/launcher/ignoreFile';

export const IGNORE_FILE = '.offlaneignore';

/** The most of the file read: far more than a thousand lines need. */
const MAX_BYTES = 256 * 1024;

/** Says whether a found file is listed: one the ignore file names isn't. */
export type KeepsFile = (file: { path: string; folder: boolean }) => boolean;

/** The file as it is now: when it changed, how long it is, and its text.
 *  Null when there is none. */
export type ReadIgnore = (
  filePath: string,
) => Promise<{ stamp: string; text: () => Promise<string> } | null>;

const readFromDisk: ReadIgnore = async (filePath) => {
  const file = await open(filePath, 'r').catch(() => null);
  if (!file) return null;
  try {
    const { mtimeMs, size } = await file.stat();
    const bytes = Buffer.alloc(Math.min(size, MAX_BYTES));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    return {
      stamp: `${mtimeMs}:${size}`,
      text: async () => bytes.toString('utf8', 0, bytesRead),
    };
  } finally {
    await file.close();
  }
};

export class IgnoreFile {
  private cached: { stamp: string; rules: IgnoreRule[] } | null = null;

  constructor(
    private readonly home: string,
    private readonly read: ReadIgnore = readFromDisk,
  ) {}

  /** The rules as the file has them now; none when it isn't there or
   *  can't be read, so a broken file never stops a search. */
  async rules(): Promise<IgnoreRule[]> {
    try {
      const file = await this.read(path.join(this.home, IGNORE_FILE));
      if (!file) {
        this.cached = null;
        return [];
      }
      if (this.cached?.stamp !== file.stamp) {
        this.cached = {
          stamp: file.stamp,
          rules: parseIgnore(await file.text()),
        };
      }
      return this.cached.rules;
    } catch {
      return [];
    }
  }

  /** What says, for the file as it is now, which found files are listed.
   *  A file outside home is read from the top of the disk. */
  async keeps(): Promise<KeepsFile> {
    const rules = await this.rules();
    if (rules.length === 0) return () => true;
    return ({ path: filePath, folder }) => {
      const inHome = filePath.startsWith(this.home + path.sep);
      const relative = inHome
        ? filePath.slice(this.home.length + 1)
        : filePath.replace(/^\/+/, '');
      return !isIgnored(rules, relative, folder);
    };
  }
}
