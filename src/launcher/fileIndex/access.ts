// SPDX-License-Identifier: GPL-3.0-or-later
// Whether Offlane has Full Disk Access. macOS says so nowhere an app can ask,
// so a file only that access opens is opened for reading, and closed again
// at once: nothing in it is read. It is asked only once the file index
// exists, as the index starts, never before the person has asked for it.
// No Electron import, so unit tests load it.
import { open } from 'node:fs/promises';
import path from 'node:path';

/** Files under the home folder that only Full Disk Access opens: the first
 *  that is there decides. */
const PROTECTED = [
  ['Library', 'Safari', 'Bookmarks.plist'],
  ['Library', 'Application Support', 'com.apple.TCC', 'TCC.db'],
  ['Library', 'Safari', 'CloudTabs.db'],
];

/** True with Full Disk Access, false without, and null when it can't be
 *  told: none of the files is there. */
export async function hasFullDiskAccess(home: string): Promise<boolean | null> {
  for (const parts of PROTECTED) {
    try {
      const file = await open(path.join(home, ...parts), 'r');
      await file.close();
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EPERM' || code === 'EACCES') return false;
    }
  }
  return null;
}
