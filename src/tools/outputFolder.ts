// SPDX-License-Identifier: GPL-3.0-or-later
// Where a job's results are saved: the save folder, or, when the person
// chose it, beside the file it was run on. Never beside a link, a download
// still to be made, or a file Offlane keeps for a moment (one pasted or
// recorded); never in a folder Offlane clears by itself (its captures and
// recordings), where a result would be deleted with the original; and
// never where the folder can't be written. The job says why in the last
// two cases. No Electron import, so the unit tests load it.
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

import { SAVE_FOLDER_NAME } from '../../shared/saveFolder';

export { SAVE_FOLDER_NAME };

/** Where results are saved, as the person chose: Settings, or once in ⌘K. */
export type SavePlace = 'folder' | 'beside';

export const isSavePlace = (value: unknown): value is SavePlace =>
  value === 'folder' || value === 'beside';

/** What is said on a job saved in the save folder instead. */
export const SPLIT_NOTE = `Saved in the ${SAVE_FOLDER_NAME}, as its files are in different folders.`;
export const UNWRITABLE_NOTE = `Saved in the ${SAVE_FOLDER_NAME}, as Offlane can’t save beside the original.`;
export const CLEARED_NOTE = `Saved in the ${SAVE_FOLDER_NAME}, so it isn’t deleted with the original.`;

const FOLDER_NOTES = [SPLIT_NOTE, UNWRITABLE_NOTE, CLEARED_NOTE];

/** Whether a run's note already says its results went to the save folder,
 *  and why: then nothing more need say it. */
export const saysWhere = (note?: string): boolean =>
  FOLDER_NOTES.some((said) => note?.includes(said));

/**
 * What a run saved and its note, said together: "Saved as clip.mov (18 KB)
 * in the Download Folder, so it isn’t deleted with the original." Where it
 * went and why come first, in one sentence, so a line cut short still says
 * where the file is; the rest of the note follows. `saved` is "Saved as"
 * and the names, without a full stop.
 */
export function savedWithNote(saved: string, note?: string): string {
  const where = FOLDER_NOTES.find((said) => note?.includes(said));
  if (!note || !where) return [`${saved}.`, note].filter(Boolean).join(' ');
  const rest = note
    .split(where)
    .map((part) => part.trim())
    .filter(Boolean);
  return [`${saved}${where.slice('Saved'.length)}`, ...rest].join(' ');
}

/** A run's note less what it says of where its results went, when that is
 *  said on a line of its own; none if nothing else is left. */
export function withoutWhere(note?: string): string | undefined {
  let rest = note ?? '';
  for (const said of FOLDER_NOTES) rest = rest.split(said).join(' ');
  return rest.replace(/\s+/g, ' ').trim() || undefined;
}

/**
 * Why results go to the save folder rather than beside their file: the
 * person's choice; a link, which has no folder; a file Offlane keeps for
 * a moment; one in a folder Offlane clears by itself; a folder that can't
 * be written; or files in different folders.
 */
export type SavedAway =
  | 'setting'
  | 'link'
  | 'temporary'
  | 'cleared'
  | 'unwritable'
  | 'split';

/** Where a job's results go, what it then says, and why it isn't beside
 *  its files, when it isn't. */
export type ChosenFolder = { dir: string; note?: string; why?: SavedAway };

export interface FolderFacts {
  /** The job's inputs: paths of files, or links. */
  inputs: readonly string[];
  /** Which of them are files. */
  isFile: (input: string) => boolean;
  place: SavePlace;
  saveDir: string;
  /** Whether a folder is one of Offlane's own for the moment. */
  temporary: (dir: string) => boolean;
  /** Whether a folder is one Offlane deletes files from by itself, as the
   *  captures folder is: what is saved beside them would go with them. */
  cleared?: (dir: string) => boolean;
  /** Whether results can be saved in a folder. */
  writable: (dir: string) => boolean;
  /** The folder as it really is, links followed; a fake in tests. */
  real?: (dir: string) => string;
}

/**
 * The folder a job saves in, and why not beside its files if it was to
 * be: its files are in different folders, or that one can't be written.
 * A link, or a file of Offlane's own for the moment, goes to the save
 * folder without a word, as there is nowhere else it could go. A capture
 * or a recording goes there too, but with a word, as the person may look
 * for the result beside it.
 */
export function outputFolder({
  inputs,
  isFile,
  place,
  saveDir,
  temporary,
  cleared = () => false,
  writable,
  real = (dir) => dir,
}: FolderFacts): ChosenFolder {
  if (place !== 'beside') return { dir: saveDir, why: 'setting' };
  if (inputs.length === 0 || !inputs.every(isFile)) {
    return { dir: saveDir, why: 'link' };
  }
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
    return { dir: saveDir, why: 'temporary' };
  }
  if (dirs.some((dir, at) => cleared(dir) || cleared(reals[at] ?? dir))) {
    return { dir: saveDir, note: CLEARED_NOTE, why: 'cleared' };
  }
  const [dir] = reals;
  if (!dir) return { dir: saveDir, note: UNWRITABLE_NOTE, why: 'unwritable' };
  if (new Set(reals).size > 1) {
    return { dir: saveDir, note: SPLIT_NOTE, why: 'split' };
  }
  return writable(dir)
    ? { dir }
    : { dir: saveDir, note: UNWRITABLE_NOTE, why: 'unwritable' };
}

/** Whether `file` is `dir` or inside it. */
export const isInside = (file: string, dir: string) => {
  const relative = path.relative(dir, file);
  return (
    relative === '' ||
    (!relative.startsWith('..') && !path.isAbsolute(relative))
  );
};

/** Whether a folder is `folder` or inside it, as given or with links
 *  followed on either side: a folder reached by a link is still the same
 *  folder. `folder` need not be there yet. */
export function inFolder(folder: string): (dir: string) => boolean {
  return (dir) => {
    if (isInside(dir, folder)) return true;
    let real: string;
    try {
      real = realpathSync(folder);
    } catch {
      return false;
    }
    if (isInside(dir, real)) return true;
    try {
      return isInside(realpathSync(dir), real);
    } catch {
      return false;
    }
  };
}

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
