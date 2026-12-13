// SPDX-License-Identifier: GPL-3.0-or-later
// Open Terminal Here: which folder Terminal opens in, for a folder held in
// the launcher, the folder a held file is in, the folder Finder shows, or
// one named in "terminal in projects". The folder is only ever passed to
// `open` as one argument of its own, by its whole path, so nothing in it
// can be read as an option. Pure: no Electron, Node or React, so the core
// and the unit tests load it.
import { type FileCandidate, foldName } from '../launcher/fileRank';

/** What opens an app on a folder. */
export const OPEN_FILE = '/usr/bin/open';

/** The terminal app it opens in. */
export const TERMINAL_APP = 'Terminal';

/** How long `open` may take, and the most it may print. */
export const TERMINAL_LIMIT_MS = 10_000;
export const TERMINAL_MAX_BYTES = 64 * 1024;

/** The most folders offered for a name, or for the files held. */
export const MAX_TERMINAL_ROWS = 5;

/** Whether a path may be handed to `open`: a whole path, one line long. */
export const isWholePath = (path: string): boolean =>
  path.startsWith('/') && !/[\0\n\r]/.test(path);

/**
 * The program and arguments that open Terminal in a folder: the folder
 * last, by its whole path, so it can't be read as an option. Throws for
 * anything else.
 */
export function terminalProgram(folder: string): {
  file: string;
  args: string[];
} {
  if (!isWholePath(folder)) throw new Error('Not a folder’s whole path');
  return { file: OPEN_FILE, args: ['-a', TERMINAL_APP, folder] };
}

/** The terminal command it stands for, as the footer shows it. */
export const terminalCommand = (folder?: string): string =>
  folder === undefined
    ? `open -a ${TERMINAL_APP} .`
    : `open -a ${TERMINAL_APP} ${quoted(folder)}`;

/** A path as a shell would need it, for the footer only: it is never run
 *  through one. */
const quoted = (path: string) =>
  /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`;

/** A path's last part: "projects" for "/Users/sam/projects/". */
export const lastPart = (path: string): string =>
  path.replace(/\/+$/, '').split('/').at(-1) || '/';

/** The folder a path is in: "/Users/sam" for "/Users/sam/notes.txt". */
export function parentOf(path: string): string {
  const trimmed = path.replace(/\/+$/, '');
  const at = trimmed.lastIndexOf('/');
  return at <= 0 ? '/' : trimmed.slice(0, at);
}

/** The folder Terminal opens in for something held: a folder itself, or
 *  the folder a file is in. */
export const folderFor = (path: string, isFolder: boolean): string =>
  isFolder ? path.replace(/(?<=.)\/+$/, '') : parentOf(path);

/**
 * What Finder answered when asked for the folder it shows: a whole path,
 * which ends in "/" for a folder. Null for nothing, or for anything that
 * isn't one whole path.
 */
export function readFinderFolder(
  stdout: string,
): { path: string; folder: boolean } | null {
  const path = stdout.replace(/\n$/, '');
  if (path === '' || !isWholePath(path)) return null;
  const folder = path.endsWith('/');
  return { path: folder ? path.replace(/(?<=.)\/+$/, '') : path, folder };
}

/**
 * The folders a name names, among what the file index found for it: those
 * whose own name is the name, however it is written, most lately changed
 * first, and no more than `limit`.
 */
export function foldersNamed(
  found: readonly FileCandidate[],
  name: string,
  limit = MAX_TERMINAL_ROWS,
): string[] {
  const key = foldName(name);
  const seen = new Set<string>();
  return found
    .filter((one) => one.folder && one.key === key && isWholePath(one.path))
    .sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0))
    .map((one) => one.path.replace(/(?<=.)\/+$/, ''))
    .filter((path) => !seen.has(path) && Boolean(seen.add(path)))
    .slice(0, limit);
}

/** A folder as a row says where it is: in the home folder as "~". */
export function whereShown(path: string, home: string): string {
  const base = home.replace(/\/+$/, '');
  if (path === base) return '~';
  return path.startsWith(`${base}/`) ? `~${path.slice(base.length)}` : path;
}
