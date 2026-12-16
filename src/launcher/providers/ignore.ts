// SPDX-License-Identifier: GPL-3.0-or-later
// The person's ignore files, as file search uses them: ~/.offlaneignore,
// and `support/ignore` in the Offlane folder once one is chosen, both. The
// home folder's is read first, then the folder's, so a line in the folder's
// can list again what the home folder's left out. Each file's rules are
// worked out again only when it has changed, and never from more than a
// small file. The home folder's sits in the home folder itself, which macOS
// lets any app read without asking.
//
// The Offlane folder may be on a slow, sleeping or unplugged disk. The
// index's own process waits for its file, as it reads the folders anyway;
// the core never does (`waitForFolder` false): it uses what it read last,
// and reads it again on the side.
//
// No Electron import, so unit tests can load it.
import { constants } from 'node:fs';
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

/** The longest a search waits for the Offlane folder's file, where it
 *  waits at all: past that, what was read of it last is used, so a disk
 *  that stopped answering never holds up the index. */
export const FOLDER_WAIT_MS = 5_000;

/** Says whether a found file is listed: one the ignore file names isn't. */
export type KeepsFile = (file: { path: string; folder: boolean }) => boolean;

/** The file as it is now: when it changed, how long it is, and its text.
 *  Null when there is none. */
export type ReadIgnore = (
  filePath: string,
) => Promise<{ stamp: string; text: () => Promise<string> } | null>;

/** Reads an ignore file. It never waits on a pipe put in its place, and
 *  anything but a plain file says nothing. With `follow` false a link is
 *  refused too: the Offlane folder may have been handed over by someone
 *  else, and a link in it could point anywhere. */
const readerFromDisk =
  (follow: boolean): ReadIgnore =>
  async (filePath) => {
    const flags =
      constants.O_RDONLY |
      constants.O_NONBLOCK |
      (follow ? 0 : constants.O_NOFOLLOW);
    const file = await open(filePath, flags).catch(() => null);
    if (!file) return null;
    try {
      const info = await file.stat();
      if (!info.isFile()) return null;
      const { mtimeMs, size } = info;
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

/** The home folder's file may be a link, as people keep such files with
 *  their others elsewhere; the Offlane folder's may not. */
const readHomeFile = readerFromDisk(true);
const readFolderFile = readerFromDisk(false);

export interface IgnoreFileOptions {
  /** The Offlane folder's ignore file, when a folder is chosen. */
  folderFile?: () => string | null;
  /** Whether finding which files are kept waits for the folder's file to
   *  be read: else what was read of it last is used. */
  waitForFolder?: boolean;
}

/** One file's rules, as last read. */
interface Cached {
  file: string;
  stamp: string;
  rules: IgnoreRule[];
}

export class IgnoreFile {
  private cached: Cached | null = null;
  private folderCached: Cached | null = null;
  /** The folder's file being read, if it is, and which file that is. */
  private folderReading: { file: string; done: Promise<void> } | null = null;

  /** `read`, when given, reads both files: in tests. */
  constructor(
    private readonly home: string,
    private readonly read: ReadIgnore | null = null,
    private readonly options: IgnoreFileOptions = {},
  ) {}

  /** One file's rules as it has them now, worked out again only if it
   *  changed since `cached`; null when there is none. */
  private async readRules(
    file: string,
    cached: Cached | null,
    fromDisk: ReadIgnore,
  ): Promise<Cached | null> {
    const found = await (this.read ?? fromDisk)(file);
    if (!found) return null;
    if (cached?.file === file && cached.stamp === found.stamp) return cached;
    return {
      file,
      stamp: found.stamp,
      rules: parseIgnore(await found.text()),
    };
  }

  /** The home folder's file's rules; none when it isn't there or can't be
   *  read, so a broken file never stops a search. */
  private async homeRules(): Promise<IgnoreRule[]> {
    try {
      this.cached = await this.readRules(
        path.join(this.home, IGNORE_FILE),
        this.cached,
        readHomeFile,
      );
    } catch {
      this.cached = null;
    }
    return this.cached?.rules ?? [];
  }

  /** Reads the folder's file again, once at a time. A read of another
   *  file, for a folder chosen before, is never waited on in its place:
   *  that folder's disk may be the one that stopped answering. Only the
   *  latest read keeps what it found. */
  private readFolder(file: string): Promise<void> {
    if (this.folderReading?.file === file) return this.folderReading.done;
    const reading: { file: string; done: Promise<void> } = {
      file,
      done: this.readRules(file, this.folderCached, readFolderFile)
        .then(
          (read) => {
            if (this.folderReading === reading) this.folderCached = read;
          },
          () => {
            if (this.folderReading === reading) this.folderCached = null;
          },
        )
        .finally(() => {
          if (this.folderReading === reading) this.folderReading = null;
        }),
    };
    this.folderReading = reading;
    return reading.done;
  }

  /** The folder's file's rules: none when no folder is chosen, its file
   *  isn't there or can't be read, or, without waiting, until it has been
   *  read once. */
  private async folderRules(): Promise<IgnoreRule[]> {
    let file: string | null;
    try {
      file = this.options.folderFile?.() ?? null;
    } catch {
      file = null;
    }
    if (file === null) {
      this.folderCached = null;
      return [];
    }
    const reading = this.readFolder(file);
    if (this.options.waitForFolder) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        reading,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, FOLDER_WAIT_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    } else {
      reading.catch((error) =>
        console.warn(
          '[launcher] The folder’s ignore file couldn’t be read:',
          error,
        ),
      );
    }
    // Read for a folder chosen before this one: nothing of it holds here.
    return this.folderCached?.file === file ? this.folderCached.rules : [];
  }

  /** The rules as the files have them now: the home folder's, then the
   *  Offlane folder's. */
  async rules(): Promise<IgnoreRule[]> {
    const [own, folder] = await Promise.all([
      this.homeRules(),
      this.folderRules(),
    ]);
    return folder.length === 0 ? own : [...own, ...folder];
  }

  /** What says, for the files as they are now, which found files are
   *  listed. Both files' lines are read from the home folder; a file
   *  outside it is read from the top of the disk. */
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
