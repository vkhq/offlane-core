// SPDX-License-Identifier: GPL-3.0-or-later
// Where a job's results are saved: the save folder, or, when the person
// chose it, beside the file it was run on. Never beside a link, a download
// still to be made, or a file Offlane keeps for a moment (one pasted or
// recorded); and never where the folder can't be written, which the job
// then says. No Electron import, so the unit tests load it.
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

/** Where results are saved, as the person chose: Settings, or once in ⌘K. */
export type SavePlace = 'folder' | 'beside';

export const isSavePlace = (value: unknown): value is SavePlace =>
  value === 'folder' || value === 'beside';

/** What is said on a job saved in the save folder instead. */
export const SPLIT_NOTE =
  'Saved in the save folder, as its files are in different folders.';
export const UNWRITABLE_NOTE =
  'Saved in the save folder, as Offlane can’t save beside the original.';

export interface FolderFacts {
  /** The job's inputs: paths of files, or links. */
  inputs: readonly string[];
  /** Which of them are files. */
  isFile: (input: string) => boolean;
  place: SavePlace;
  saveDir: string;
  /** Whether a folder is one of Offlane's own for the moment. */
  temporary: (dir: string) => boolean;
  /** Whether results can be saved in a folder. */
  writable: (dir: string) => boolean;
  /** The folder as it really is, links followed; a fake in tests. */
  real?: (dir: string) => string;
}

/**
 * The folder a job saves in, and why not beside its files if it was to
 * be: its files are in different folders, or that one can't be written.
 * A link, or a file of Offlane's own for the moment, goes to the save
 * folder without a word, as there is nowhere else it could go.
 */
export function outputFolder({
  inputs,
  isFile,
  place,
  saveDir,
  temporary,
  writable,
  real = (dir) => dir,
}: FolderFacts): { dir: string; note?: string } {
  if (place !== 'beside') return { dir: saveDir };
  if (inputs.length === 0 || !inputs.every(isFile)) return { dir: saveDir };
  // Where each really is, so the folder written to is the one checked.
  const dirs = [...new Set(inputs.map((input) => path.dirname(input)))];
  const reals = dirs.map((dir) => {
    try {
      return real(dir);
    } catch {
      return null;
    }
  });
  if (dirs.some((dir, at) => temporary(dir) || temporary(reals[at] ?? dir))) {
    return { dir: saveDir };
  }
  const [dir] = reals;
  if (!dir) return { dir: saveDir, note: UNWRITABLE_NOTE };
  if (new Set(reals).size > 1) return { dir: saveDir, note: SPLIT_NOTE };
  return writable(dir) ? { dir } : { dir: saveDir, note: UNWRITABLE_NOTE };
}

/** Whether `file` is `dir` or inside it. */
export const isInside = (file: string, dir: string) => {
  const relative = path.relative(dir, file);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
};

/** Whether results can be written in a folder: it is one, and this user
 *  may write there. */
export function canWrite(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** A folder's real path, links followed. */
export const realFolder = (dir: string) => realpathSync(dir);
