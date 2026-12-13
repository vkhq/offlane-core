// SPDX-License-Identifier: GPL-3.0-or-later
// The disks other than the Mac's own, by their names in /Volumes: only the
// folder is listed, never anything on a disk. The Mac's own disk is a link
// there, and is left out with every other link.
import { readdir } from 'node:fs/promises';
import path from 'node:path';

import { diskListable, VOLUMES } from '../../shared/system/inUse';

/** The most disks listed. */
const MOST_DISKS = 50;

/** Each disk's full path; none where /Volumes can't be read. */
export async function readDisks(): Promise<string[]> {
  const found = await readdir(VOLUMES, { withFileTypes: true }).catch(() => []);
  return found
    .filter((one) => one.isDirectory() && diskListable(one.name))
    .map((one) => path.join(VOLUMES, one.name))
    .sort((a, b) => a.localeCompare(b, 'en'))
    .slice(0, MOST_DISKS);
}
