// SPDX-License-Identifier: GPL-3.0-or-later
// The folders macOS asks the person about before an app may read in them:
// Desktop, Documents, Downloads, iCloud Drive, other cloud storage, and any
// disk other than the Mac's own. The first read in one shows a question
// with Offlane's name on it, so nothing reads there until the person has
// used a feature that needs it. No Electron, Node or React imports, so main,
// the launcher page and the unit tests all load it.

/** Each folder, from the home folder. */
const IN_HOME = [
  'Desktop',
  'Documents',
  'Downloads',
  // iCloud Drive.
  'Library/Mobile Documents',
  // Other cloud storage, through File Provider.
  'Library/CloudStorage',
];

/** Where other disks are: removable ones, network shares and disk images.
 *  The Mac's own disk is there too, but its files are always found by their
 *  path from "/". */
const VOLUMES = '/Volumes';

/**
 * An absolute path with "." and ".." parts worked out and repeated or
 * trailing slashes dropped, in lower case: macOS's disks ignore case, so
 * "~/downloads" is Downloads. A ".." above "/" stays at "/".
 */
function plain(file: string): string {
  const parts: string[] = [];
  for (const part of file.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') parts.pop();
    else parts.push(part);
  }
  return `/${parts.join('/')}`.toLowerCase();
}

/** Whether `file` is `folder` or inside it, both already plain. */
const within = (file: string, folder: string) =>
  file === folder || file.startsWith(`${folder}/`);

/**
 * Whether `file` is in a folder macOS asks about, or is one, for the person
 * whose home folder is `home`. A path that isn't absolute can't be placed,
 * so it counts as one: it is never read on a guess.
 */
export function inAskedFolder(file: string, home: string): boolean {
  if (!file.startsWith('/') || !home.startsWith('/')) return true;
  const full = plain(file);
  const base = plain(home);
  if (within(full, plain(VOLUMES)) && full !== plain(VOLUMES)) return true;
  return IN_HOME.some((folder) => within(full, plain(`${base}/${folder}`)));
}
