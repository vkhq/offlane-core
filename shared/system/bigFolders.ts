// SPDX-License-Identifier: GPL-3.0-or-later
// Biggest Folders: the folders in a folder by size, one level at a time,
// as `du` measures each. Which of them may be measured, the arguments `du`
// is given, what it printed, and what each cell says are decided here.
// Links are never followed out of a folder, nor onto another disk, and a
// folder macOS asks about before it is read (Desktop, Documents, iCloud
// Drive…) is measured only once the person opens it. Pure: what was read
// is passed in. No Electron, Node or React imports.
import { inAskedFolder } from '../launcher/askedFolders';
import type { GridCell } from '../launcher/views';
import { bytes } from './gauges';

/** The program, by its full path. */
export const DU_FILE = '/usr/bin/du';

/** How long one folder may take to measure, and the most `du` may print
 *  for it: one line. */
export const DU_LIMIT_MS = 180_000;
export const DU_MAX_BYTES = 64 * 1024;

/** The most entries a folder is listed with. */
export const MOST_ENTRIES = 500;

/** What is left out of a folder of the home folder, by name, as macOS asks
 *  the person before an app reads it: in ~/Library, iCloud Drive and other
 *  cloud storage, other apps' own data, contacts and calendars; and in the
 *  folders for pictures and music, their libraries. */
const LEFT_OUT: Readonly<Record<string, readonly string[]>> = {
  library: [
    'Mobile Documents',
    'CloudStorage',
    'Containers',
    'Group Containers',
    'Daemon Containers',
    'AddressBook',
    'Calendars',
    'Reminders',
  ],
  pictures: ['*.photoslibrary'],
  music: ['*.musiclibrary'],
  movies: ['*.tvlibrary'],
};

/** A path's parts under the home folder, in lower case, as macOS's disks
 *  ignore case; none for one outside it, or the home folder itself. */
function partsInHome(path: string, home: string): string[] {
  const [full, base] = [path, home].map((one) =>
    one.toLowerCase().split('/').filter(Boolean),
  );
  return base.every((part, at) => full[at] === part)
    ? full.slice(base.length)
    : [];
}

/** The names left out while a folder is measured. */
const leftOut = (folder: string, home: string): readonly string[] =>
  LEFT_OUT[partsInHome(folder, home)[0] ?? ''] ?? [];

/** Whether macOS asks before a folder is read: one it names, or one of
 *  those left out above, or inside one. */
function asksFirst(folder: string, home: string): boolean {
  if (inAskedFolder(folder, home)) return true;
  const names = leftOut(folder, home).map((name) => name.toLowerCase());
  return partsInHome(folder, home)
    .slice(1)
    .some((part) =>
      names.some((name) =>
        name.startsWith('*') ? part.endsWith(name.slice(1)) : part === name,
      ),
    );
}

/** One entry of a folder, as it was read: never a link's target. */
export interface FolderEntry {
  name: string;
  /** Its full path. */
  path: string;
  kind: 'folder' | 'file' | 'other';
  /** A file's size; for a folder, nothing until it is measured. */
  bytes: number;
}

/**
 * Whether a folder in `parent` may be measured as the list opens: any but
 * one macOS asks about, unless the person has already opened one of those
 * (so `parent` is in it).
 */
export const mayMeasure = (folder: string, parent: string, home: string) =>
  !asksFirst(folder, home) || asksFirst(parent, home);

/** Whether some of a folder is left out as it is measured, so that its
 *  size is the least it can be. */
export function isPartial(folder: string, home: string): boolean {
  if (leftOut(folder, home).length === 0 || asksFirst(folder, home)) {
    return false;
  }
  const [top, ...rest] = partsInHome(folder, home);
  // ~/Library's are right in it, but for contacts, in Application Support.
  return (
    top !== 'library' ||
    rest.length === 0 ||
    (rest.length === 1 && rest[0] === 'application support')
  );
}

/**
 * The arguments `du` is given to measure one folder: its size in
 * kilobytes, as one line, on its own disk only (-x), never following a
 * link (-P), and never going into a folder macOS asks about, by name,
 * unless the person has opened one. The folder is a full path, so it can't
 * be read as a flag.
 */
export function duArgs(folder: string, home: string): string[] | null {
  if (!folder.startsWith('/') || folder.includes('\0')) return null;
  return [
    '-s',
    '-k',
    '-x',
    '-P',
    ...(isPartial(folder, home)
      ? leftOut(folder, home).flatMap((name) => ['-I', name])
      : []),
    folder,
  ];
}

/** What `du -sk` printed: the size of the folder it was given, in bytes;
 *  null where there is no such line. A folder some of which couldn't be
 *  read is printed all the same, with what could. */
export function readDu(text: string): number | null {
  const found = /^(\d+)\t/.exec(text);
  if (!found) return null;
  const kb = Number(found[1]);
  return Number.isSafeInteger(kb) ? kb * 1024 : null;
}

/** A folder's entry as it is shown: measured, being measured, not to be
 *  measured until it is opened, or not measured because it couldn't be. */
export type Measure =
  /** `atLeast` where some of it was left out. */
  | { kind: 'measured'; bytes: number; atLeast?: true }
  | { kind: 'waiting' }
  | { kind: 'asked' }
  | { kind: 'failed' };

/** One row of the list: a folder, or every loose file together. */
export interface FolderRow {
  /** The folder's path, or the parent's for the files. */
  path: string;
  name: string;
  files?: true;
  measure: Measure;
}

/** The rows of a folder: each folder in it, and its loose files together,
 *  the biggest first, then those not yet measured by name. */
export function folderRows(
  entries: readonly FolderEntry[],
  measures: ReadonlyMap<string, Measure>,
  parent: string,
): FolderRow[] {
  const loose = entries
    .filter(({ kind }) => kind === 'file')
    .reduce((sum, one) => sum + one.bytes, 0);
  const rows: FolderRow[] = entries
    .filter(({ kind }) => kind === 'folder')
    .map((one) => ({
      path: one.path,
      name: one.name,
      measure: measures.get(one.path) ?? { kind: 'waiting' },
    }));
  if (loose > 0) {
    rows.push({
      path: parent,
      name: 'Files Here',
      files: true,
      measure: { kind: 'measured', bytes: loose },
    });
  }
  const size = (row: FolderRow) =>
    row.measure.kind === 'measured' ? row.measure.bytes : -1;
  return rows.sort(
    (a, b) => size(b) - size(a) || a.name.localeCompare(b.name, 'en'),
  );
}

const MEASURE_TEXT: Record<Exclude<Measure['kind'], 'measured'>, string> = {
  waiting: 'Measuring…',
  asked: 'Open to measure',
  failed: 'Couldn’t be measured',
};

/** A row's cell, as a bar with its share of the biggest. */
export function folderCell(row: FolderRow, id: string, most: number): GridCell {
  const measured = row.measure.kind === 'measured' ? row.measure.bytes : null;
  return {
    id,
    title: row.name,
    glyph: row.files ? '…' : row.name.slice(0, 1).toUpperCase() || '?',
    keys: row.files
      ? [{ keys: ['↵'], action: 'reveal', label: 'Reveal in Finder' }]
      : [{ keys: ['↵'], action: 'open', label: 'Open' }],
    command: row.files ? 'ls -l' : `du -sh "${row.name.replace(/"/g, '')}"`,
    bar: {
      share: measured !== null && most > 0 ? Math.min(1, measured / most) : 0,
      columns: [
        measured === null
          ? MEASURE_TEXT[row.measure.kind as keyof typeof MEASURE_TEXT]
          : row.measure.kind === 'measured' && row.measure.atLeast
            ? `At least ${bytes(measured)}`
            : bytes(measured),
      ],
    },
  };
}

/** The title of a folder's list. */
export const folderTitle = (name: string) => `Biggest Folders in ${name}`;
