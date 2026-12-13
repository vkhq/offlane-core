// SPDX-License-Identifier: GPL-3.0-or-later
// Finding a kept file again after it was moved or renamed: at its path, then
// where macOS's bookmark of it leads, then in its own folder by its number
// on the disk. The Top-Edge Tray and projects both keep files this way; the
// rules of what counts as the same file are settleItem's, in
// shared/launcher/edgeTray.ts. Only reads the disk and the bookmarks: it
// never moves or changes a file. No Electron import, so unit tests load it.
import { readdir as readDir, stat as statFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type FoundAt,
  isTrayPath,
  needsSearch,
  settleItem,
  type SettleableFile,
} from '../../shared/launcher/edgeTray';
import type { LauncherNative } from '../native/launcher';

/** What the disk says of a file: numbers as big ones, as a disk's may not
 *  fit a JavaScript number. */
export interface FinderStat {
  dev: bigint;
  ino: bigint;
  isDirectory(): boolean;
}

export interface FileFinderDeps {
  native: () => Pick<LauncherNative, 'fileBookmark' | 'followBookmark'> | null;
  stat?: (file: string) => Promise<FinderStat>;
  readdir?: (folder: string) => Promise<string[]>;
}

/** The most names looked at in a file's folder for it, renamed: past that
 *  the folder is too big to look through each time. */
export const MAX_SIBLINGS = 5000;
/** How many of those are asked of the disk at once. */
const AT_ONCE = 32;

const bigStat: NonNullable<FileFinderDeps['stat']> = (file) =>
  statFile(file, { bigint: true });

const readNames: NonNullable<FileFinderDeps['readdir']> = (folder) =>
  readDir(folder);

export class FileFinder {
  constructor(private readonly deps: FileFinderDeps) {}

  /** A file as the disk has it now; null if nothing is there. */
  async look(file: string): Promise<FoundAt | null> {
    try {
      const info = await (this.deps.stat ?? bigStat)(file);
      return {
        path: file,
        dev: info.dev.toString(),
        ino: info.ino.toString(),
        folder: info.isDirectory(),
      };
    } catch {
      return null;
    }
  }

  /** macOS's bookmark of a file; none where it can't make one. */
  bookmark(file: string): string | undefined {
    try {
      return this.deps.native()?.fileBookmark?.(file) ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Where a bookmark leads now, if it is a whole path. */
  private follow(bookmark: string | undefined): string | null {
    if (!bookmark) return null;
    try {
      const led = this.deps.native()?.followBookmark?.(bookmark) ?? null;
      return isTrayPath(led) ? led : null;
    } catch {
      return null;
    }
  }

  /** The file in an item's folder that is still that file, renamed. */
  private async renamed(item: SettleableFile): Promise<FoundAt | null> {
    const folder = path.dirname(item.path);
    let names: string[];
    try {
      names = (await (this.deps.readdir ?? readNames)(folder)).slice(
        0,
        MAX_SIBLINGS,
      );
    } catch {
      return null;
    }
    for (let at = 0; at < names.length; at += AT_ONCE) {
      const looked = await Promise.all(
        names
          .slice(at, at + AT_ONCE)
          .map((name) => this.look(path.join(folder, name))),
      );
      const same = looked.find(
        (one) => one && one.dev === item.dev && one.ino === item.ino,
      );
      if (same) return same;
    }
    return null;
  }

  /** A kept file as it is now, looked for where it may have gone; null if
   *  it is gone. One that moved gets a bookmark of where it is now, which
   *  follows it from there. */
  async find<T extends SettleableFile>(item: T): Promise<T | null> {
    const at = await this.look(item.path);
    if (!needsSearch(item, at)) {
      return settleItem(item, { at, followed: null, renamed: null });
    }
    const led = this.follow(item.bookmark);
    const followed = led ? await this.look(led) : null;
    const found =
      followed && followed.dev === item.dev && followed.ino === item.ino;
    const renamed = found ? null : await this.renamed(item);
    const settled = settleItem(item, { at, followed, renamed });
    if (!settled || settled.path === item.path) return settled;
    const bookmark = this.bookmark(settled.path) ?? item.bookmark;
    const { bookmark: _old, ...rest } = settled;
    return (bookmark ? { ...rest, bookmark } : rest) as T;
  }
}
