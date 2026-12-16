// SPDX-License-Identifier: GPL-3.0-or-later
// Whether a path reaches into the Offlane folder, as the disk knows it, not
// as its text reads. Each part of the path that is there, and every folder
// above it, is compared with the folder by which disk it is on and which
// thing on that disk it is, so a second name for the folder, or for a
// folder above it, is found too: a link, a firmlink, a `/.vol` path, or a
// name written in another case or with its accents written another way.
// Nothing here writes, and the disk is passed in, so tests run under Node.
import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { inFolder } from '../../shared/folder/launcherItems';

/** What a file or folder is, as the disk says: which disk, and which
 *  thing on it, whatever path leads there. */
export interface DiskEntry {
  dev: bigint;
  ino: bigint;
  isFile(): boolean;
  isDirectory(): boolean;
}

/** Looking at the disk: following every link, as opening does. */
export interface DiskLook {
  realpath(at: string): Promise<string>;
  stat(at: string): Promise<DiskEntry>;
}

export const DISK: DiskLook = {
  realpath: (at) => realpath(at),
  stat: (at) => stat(at, { bigint: true }),
};

/** `at` and every folder above it, deepest first. */
function andAbove(at: string): string[] {
  const all = [at];
  for (let up = path.dirname(at); up !== all.at(-1); up = path.dirname(up)) {
    all.push(up);
  }
  return all;
}

/** The real path of `at`: its deepest part that is there with every link
 *  followed, and the rest as it is. */
export async function realPathOf(disk: DiskLook, at: string): Promise<string> {
  const rest: string[] = [];
  let here = at;
  for (;;) {
    try {
      return path.join(await disk.realpath(here), ...rest.reverse());
    } catch {
      const up = path.dirname(here);
      if (up === here) return at;
      rest.push(path.basename(here));
      here = up;
    }
  }
}

/**
 * Whether the absolute path `at` is the Offlane folder `folder` or inside
 * it, by its text, by its real path, and by what the disk says each part
 * that is there is. With `partial`, its last part is only the start of a
 * name, and its folder is what is looked at on the disk.
 */
export async function reachesFolder(
  at: string,
  folder: string,
  disk: DiskLook = DISK,
  partial = false,
): Promise<boolean> {
  if (inFolder(at, folder, partial)) return true;
  const realFolder = await realPathOf(disk, folder);
  // A part cut short isn't a name on the disk: its folder is followed.
  const whole = partial ? path.dirname(at) : at;
  const realWhole = await realPathOf(disk, whole);
  const real = partial ? path.join(realWhole, path.basename(at)) : realWhole;
  if (inFolder(real, realFolder, partial) || inFolder(real, folder, partial)) {
    return true;
  }
  const folderIs = await disk.stat(folder).catch(() => null);
  if (!folderIs) return false;
  // The deepest part that is there, and each folder above it, by the path
  // given and by the path the disk gives back.
  for (const each of new Set([...andAbove(whole), ...andAbove(realWhole)])) {
    const found = await disk.stat(each).catch(() => null);
    if (found && found.dev === folderIs.dev && found.ino === folderIs.ino) {
      return true;
    }
  }
  return false;
}
