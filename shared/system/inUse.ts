// SPDX-License-Identifier: GPL-3.0-or-later
// What's Using This: the apps and processes that have a file, a folder or
// a disk open, as `lsof` finds them, most often asked when a disk won't
// eject. The arguments `lsof` is given, what it printed, and which disks
// are offered are decided here. Only process numbers are read from it:
// what each is called comes from the process list, never from `lsof`'s
// own text. Pure. No Electron, Node or React imports.

/** The program, by its full path. */
export const LSOF_FILE = '/usr/sbin/lsof';

/** How long `lsof` may take, and the most it may print. */
export const IN_USE_LIMIT_MS = 20_000;
export const IN_USE_MAX_BYTES = 4 * 1024 * 1024;

/** Where other disks are. */
export const VOLUMES = '/Volumes';

/** What is looked at: a file, a folder and all in it, or a whole disk. */
export type InUseKind = 'file' | 'folder' | 'disk';

/**
 * The arguments `lsof` is given: only each process's number (-F p), no
 * warnings (-w), and the path after "--" or as its option's own argument,
 * so it is never read as a flag. A folder is looked through whole (+D); a
 * disk as a file system (+f). Null for a path that isn't a full one.
 */
export function inUseArgs(kind: InUseKind, path: string): string[] | null {
  if (!path.startsWith('/') || path.includes('\0')) return null;
  switch (kind) {
    case 'file':
      return ['-F', 'p', '-w', '--', path];
    case 'folder':
      return ['-F', 'p', '-w', '+D', path];
    case 'disk':
      return ['-F', 'p', '-w', '+f', '--', path];
  }
}

/** The process numbers `lsof -F p` printed, each once, in order. */
export function readInUse(text: string): number[] {
  const pids: number[] = [];
  for (const line of text.split('\n')) {
    const found = /^p(\d+)$/.exec(line.trim());
    if (!found) continue;
    const pid = Number(found[1]);
    if (pid > 0 && Number.isSafeInteger(pid) && !pids.includes(pid)) {
      pids.push(pid);
    }
  }
  return pids;
}

/** Whether an entry of /Volumes is a disk to offer: not hidden, and not
 *  one of macOS's own, such as Time Machine's snapshots. */
export const diskListable = (name: string) =>
  name !== '' &&
  !name.startsWith('.') &&
  !name.startsWith('com.apple.') &&
  !name.includes('/') &&
  !name.includes('\0');

/** What a path is, from where it is: a disk is a folder right under
 *  /Volumes. */
export const inUseKindOf = (path: string, folder: boolean): InUseKind =>
  /^\/Volumes\/[^/]+\/?$/.test(path) ? 'disk' : folder ? 'folder' : 'file';

/** A path's last part, as it is shown. */
export const nameOfPath = (path: string) =>
  path.replace(/\/+$/, '').split('/').at(-1) || path;

/** The terminal command a list stands for, as the footer shows it. */
export function inUseCommand(kind: InUseKind, path: string): string {
  const name = `"${nameOfPath(path).replace(/"/g, '')}"`;
  return kind === 'folder'
    ? `lsof +D ${name}`
    : kind === 'disk'
      ? `lsof +f -- ${name}`
      : `lsof ${name}`;
}

/** What the list is titled. */
export const inUseTitle = (path: string) => `What’s Using ${nameOfPath(path)}`;
