// SPDX-License-Identifier: GPL-3.0-or-later
// Reads what is in one folder, for Biggest Folders: each entry's name and
// kind, and each file's size, from the folder itself. A link is never
// followed: it is listed as neither a folder nor a file, so nothing out of
// the folder is measured through it.
import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { type FolderEntry, MOST_ENTRIES } from '../../shared/system/bigFolders';

/** The entries of a folder; it rejects where the folder can't be read. */
export async function readFolderEntries(
  folder: string,
): Promise<FolderEntry[]> {
  const found = await readdir(folder, { withFileTypes: true });
  const entries: FolderEntry[] = [];
  for (const one of found.slice(0, MOST_ENTRIES)) {
    const where = path.join(folder, one.name);
    if (one.isDirectory()) {
      entries.push({ name: one.name, path: where, kind: 'folder', bytes: 0 });
    } else if (one.isFile()) {
      const stats = await lstat(where).catch(() => null);
      entries.push({
        name: one.name,
        path: where,
        kind: 'file',
        bytes: stats?.isFile() ? stats.size : 0,
      });
    } else {
      entries.push({ name: one.name, path: where, kind: 'other', bytes: 0 });
    }
  }
  return entries;
}
