// What would stop each rename, worked out before anything happens so every
// row of the rename list can say it in words, and the button counts only
// the files that will really change. The job checks the same way again just
// before it renames, since files can change in between. No React, Node or
// Electron here.

import {
  newNames,
  usesFileDate,
  type NameOptions,
  type RenameFile,
  type RenameSettings,
} from './modes';

export type RenameProblem =
  | 'gone'
  | 'no-date'
  | 'no-camera'
  | 'no-lens'
  | 'empty'
  | 'dots'
  | 'slash'
  | 'colon'
  | 'control'
  | 'hidden'
  | 'too-long'
  | 'duplicate'
  | 'exists';

export interface RenameRow {
  file: RenameFile;
  /** The name it would get; the old name for a row that stays as it is. */
  newName: string;
  status: 'change' | 'unchanged' | 'problem';
  problem: RenameProblem | null;
  /** The new name differs from the old only in case or in how its letters
   *  are composed, which a disk that ignores both sees as the same name: it
   *  has to go through a temporary name first. */
  twoSteps: boolean;
  /** Something the row says besides its new name: that it uses the file's
   *  own date, having no date taken (see `noteWords`). */
  note?: RenameNote | null;
}

export type RenameNote = 'file-date' | 'raw-date';

/** The most a name may take on a Mac's disks, counted in UTF-8 bytes with
 *  its letters decomposed, as the disk keeps them. */
export const MAX_NAME_BYTES = 255;

/** UTF-8 length of `text`, counted without making the bytes. */
export function utf8Length(text: string): number {
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0)!;
    bytes += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return bytes;
}

/**
 * How a Mac's disk tells names apart. Disks are usually blind to case and to
 * how letters are composed, and the few that aren't are rare enough that
 * treating every disk this way only ever errs on the safe side: two names
 * that might be one are kept apart.
 */
export function nameKey(name: string): string {
  return name.normalize('NFD').toLowerCase().normalize('NFD');
}

/** Characters with no place in a name: control characters, which can't be
 *  seen or typed and confuse other programs. */
const CONTROL = /\p{Cc}/u;

/**
 * Why macOS can't keep `name` as a new name for a file now called `oldName`,
 * or null if it can. A leading dot hides a file, so it is refused only when
 * the old name didn't already have one.
 */
export function nameProblem(
  name: string,
  oldName: string,
): RenameProblem | null {
  if (name === '') return 'empty';
  // These two mean the folder itself and the one above it; a hidden file
  // could otherwise be renamed to one.
  if (name === '.' || name === '..') return 'dots';
  if (name.includes('/')) return 'slash';
  // ":" is allowed by the disk but Finder shows it as "/", so the name the
  // person sees afterwards wouldn't be the one they typed.
  if (name.includes(':')) return 'colon';
  if (CONTROL.test(name)) return 'control';
  if (name.startsWith('.') && !oldName.startsWith('.')) return 'hidden';
  if (utf8Length(name.normalize('NFD')) > MAX_NAME_BYTES) return 'too-long';
  return null;
}

/**
 * Every row's outcome for files given in the list's order with their new
 * names (null where none could be made). `existing` is what main says is in
 * each folder, the listed files included; a folder missing from it isn't
 * known yet, and isn't checked against.
 *
 * A row left out keeps its old name, which may be the very name another row
 * wanted, so leaving one out can leave out others: the rows are settled
 * from a queue of names that became taken until none is left. The first row
 * in order to want a free name gets it; later ones are told it is taken.
 */
export function checkRenames(
  files: readonly RenameFile[],
  names: readonly (string | null)[],
  existing: ReadonlyMap<string, readonly string[]> = new Map(),
  /** Why a file has no new name, where `names` has none for it. */
  missing: 'no-date' | 'no-camera' | 'no-lens' = 'no-date',
): RenameRow[] {
  const rows: RenameRow[] = files.map((file, index) => {
    const wanted = names[index] ?? null;
    const row: RenameRow = {
      file,
      newName: wanted ?? file.name,
      status: 'change',
      problem: null,
      twoSteps: false,
    };
    if (file.gone)
      return { ...row, newName: file.name, status: 'problem', problem: 'gone' };
    if (wanted === null) return { ...row, status: 'problem', problem: missing };
    if (wanted === file.name) return { ...row, status: 'unchanged' };
    const problem = nameProblem(wanted, file.name);
    if (problem) return { ...row, status: 'problem', problem };
    row.twoSteps = nameKey(wanted) === nameKey(file.name);
    return row;
  });

  const slot = (folder: string, name: string) =>
    `${folder}\u0000${nameKey(name)}`;

  // Names in each folder that belong to no listed file, counted, since a
  // disk that tells case apart can hold "a" beside a listed "A".
  const taken = new Map<string, number>();
  for (const [folder, list] of existing) {
    for (const name of list) {
      const key = slot(folder, name);
      taken.set(key, (taken.get(key) ?? 0) + 1);
    }
  }
  for (const { file } of rows) {
    if (!existing.has(file.folder)) continue;
    const key = slot(file.folder, file.name);
    const left = (taken.get(key) ?? 0) - 1;
    if (left > 0) taken.set(key, left);
    else taken.delete(key);
  }

  // Rows that stay where they are hold their old names.
  const staying = new Set<string>();
  for (const row of rows) {
    if (row.status !== 'change')
      staying.add(slot(row.file.folder, row.file.name));
  }

  // Every row that wants each name, in the list's order.
  const wanting = new Map<string, RenameRow[]>();
  for (const row of rows) {
    if (row.status !== 'change') continue;
    const key = slot(row.file.folder, row.newName);
    const list = wanting.get(key);
    if (list) list.push(row);
    else wanting.set(key, [row]);
  }

  const queue: string[] = [...wanting.keys()];
  const leaveOut = (row: RenameRow, problem: RenameProblem) => {
    row.status = 'problem';
    row.problem = problem;
    row.twoSteps = false;
    const held = slot(row.file.folder, row.file.name);
    staying.add(held);
    if (wanting.has(held)) queue.push(held);
  };

  while (queue.length > 0) {
    const key = queue.pop()!;
    const list = wanting.get(key)!;
    const blocked = taken.has(key) || staying.has(key);
    let winner = !blocked;
    for (const row of list) {
      if (row.status !== 'change') continue;
      if (blocked) leaveOut(row, 'exists');
      else if (winner) winner = false;
      else leaveOut(row, 'duplicate');
    }
  }

  return rows;
}

/** New names worked out and checked in one go: the files in the order
 *  chosen, with what main says is in their folders. */
export function planRenames(
  files: readonly RenameFile[],
  settings: RenameSettings,
  existing?: ReadonlyMap<string, readonly string[]>,
  options: NameOptions = {},
): RenameRow[] {
  const missing =
    settings.mode !== 'format'
      ? 'no-date'
      : settings.format === 'camera'
        ? 'no-camera'
        : settings.format === 'lens'
          ? 'no-lens'
          : 'no-date';
  const rows = checkRenames(
    files,
    newNames(files, settings, options),
    existing,
    missing,
  );
  for (const row of rows) {
    if (row.status !== 'problem' && usesFileDate(row.file, settings)) {
      row.note = row.file.rawUnread ? 'raw-date' : 'file-date';
    }
  }
  return rows;
}

/** What the list's foot says: "2 of 4 will change · 1 problem". */
export function renameCounts(rows: readonly RenameRow[]): {
  total: number;
  changing: number;
  unchanged: number;
  problems: number;
} {
  let changing = 0;
  let unchanged = 0;
  let problems = 0;
  for (const row of rows) {
    if (row.status === 'change') changing++;
    else if (row.status === 'unchanged') unchanged++;
    else problems++;
  }
  return { total: rows.length, changing, unchanged, problems };
}

const WORDS: Record<RenameProblem, string> = {
  gone: 'Moved or changed since it was added',
  'no-date': 'Has no date to use',
  'no-camera': 'Has no camera details',
  'no-lens': 'Has no lens details',
  empty: 'A name can’t be empty',
  dots: 'A name can’t be only dots',
  slash: 'A name can’t contain /',
  colon: 'A name can’t contain : (Finder shows it as /)',
  control: 'A name can’t contain invisible control characters',
  hidden: 'A name starting with . would hide it',
  'too-long': 'Too long for macOS (255 bytes at most)',
  duplicate: 'Same as another row',
  exists: 'A file with this name is already there',
};

/** A row's problem in words, as its row shows it. */
export const problemWords = (problem: RenameProblem): string => WORDS[problem];

const NOTES: Record<RenameNote, string> = {
  'file-date': 'No date taken: uses the file’s date',
  'raw-date':
    'Uses the file’s date: the Media toolkit can read when this was taken',
};

/** A row's note in words, as its row shows it beside the new name. */
export const noteWords = (note: RenameNote): string => NOTES[note];
