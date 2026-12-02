// What Batch Rename's job decides before and after it renames, apart from
// the disk: whether what it would do now is what the list showed, the
// temporary names it goes through, and the words for what it did and what
// Undo did. No React, Node or Electron here.

import {
  MAX_NAME_BYTES,
  problemWords,
  type RenameRow,
  utf8Length,
} from './problems';

/** One file the list showed: which file it was, as main's opaque stamp
 *  ('' if main never answered for it), and the new name it showed, or null
 *  for a row left as it is. */
export interface ShownFile {
  stamp: string;
  name: string | null;
}

/** One rename to make: the file at `index` of the run's inputs, to `to`. */
export interface PlannedRename {
  index: number;
  to: string;
}

/**
 * The renames to make, from `rows` as the job worked them out now (each
 * file's id is its index among the inputs), held to what the list showed
 * for each input: or the words for why nothing is renamed, when the two
 * differ. Only what the person saw is ever done; a row that would now be
 * left out, or a name taken since, stops the whole run before it starts.
 */
export function heldToShown(
  rows: readonly RenameRow[],
  shown: readonly ShownFile[],
): { renames: PlannedRename[] } | { problem: string } {
  const now = new Map<number, RenameRow>();
  for (const row of rows) now.set(Number(row.file.id), row);
  const renames: PlannedRename[] = [];
  let changed = false;
  for (let index = 0; index < shown.length; index++) {
    const row = now.get(index);
    const wanted = shown[index].name;
    const will = row?.status === 'change' ? row.newName : null;
    if (will === wanted) {
      if (will !== null) renames.push({ index, to: will });
      continue;
    }
    // A row the list showed changing that can't now: said with its reason,
    // which is the likelier news and the more useful.
    if (row && wanted !== null && row.status === 'problem' && row.problem) {
      return {
        problem: `${row.file.name} can’t become ${wanted}: ${lowerFirst(problemWords(row.problem))}. Nothing was renamed.`,
      };
    }
    changed = true;
  }
  if (changed) {
    return {
      problem:
        'The new names changed after they were shown. Nothing was renamed: look at the list again.',
    };
  }
  if (renames.length === 0) return { problem: 'Nothing would be renamed.' };
  return { renames };
}

const lowerFirst = (text: string) =>
  text.charAt(0).toLowerCase() + text.slice(1);

/**
 * Why the run's files can't be renamed together, or null: one given twice,
 * or one inside a folder that is renamed too, whose path would change under
 * it. Paths are absolute, as main has them.
 */
export function inputsProblem(
  paths: readonly string[],
  renamed: readonly number[],
): string | null {
  const seen = new Set<string>();
  for (const one of paths) {
    if (seen.has(one)) return `${nameOf(one)} is in the list twice.`;
    seen.add(one);
  }
  for (const index of renamed) {
    const folder = `${paths[index]}/`;
    const inside = paths.find((other) => other.startsWith(folder));
    if (inside) {
      return `${nameOf(inside)} is inside ${nameOf(paths[index])}, which is renamed too. Rename them one at a time.`;
    }
  }
  return null;
}

const nameOf = (file: string) => file.slice(file.lastIndexOf('/') + 1);

/**
 * The name a file goes through on its way to its new one, in the same
 * folder: so two files can swap names, and a change of case alone works on
 * a disk that ignores case. It keeps the old name, so a file left with it
 * after a crash can still be told by its name; `tag` is the run's own and
 * `n` the file's, so it is new.
 */
export function tempName(name: string, tag: string, n: number): string {
  const lead = `(renaming ${tag}-${n}) `;
  let kept = name;
  // Cut from the end, a character at a time, until it fits the disk.
  while (utf8Length(`${lead}${kept}`.normalize('NFD')) > MAX_NAME_BYTES) {
    const chars = [...kept];
    chars.pop();
    kept = chars.join('');
  }
  return `${lead}${kept}`;
}

const files = (count: number) => (count === 1 ? '1 file' : `${count} files`);

/** Up to three names, then how many more: "a, b, c and 2 more". */
function someNames(names: readonly string[]): string {
  if (names.length <= 3) {
    return names.length <= 1
      ? (names[0] ?? '')
      : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  }
  return `${names.slice(0, 3).join(', ')} and ${names.length - 3} more`;
}

/** A finished rename's title on its card: "Renamed 12 files". */
export const renamedTitle = (count: number) => `Renamed ${files(count)}`;

/** What Undo found: how many went back, and the names (as they are now) of
 *  those left, because they were moved or changed since, because their old
 *  name is now another file's, or because the disk refused. */
export interface UndoOutcome {
  back: number;
  moved: string[];
  taken: string[];
  failed: string[];
}

/** What Undo says it did: "Renamed back 12 files", and which it couldn't,
 *  and why. */
export function undoWords({ back, moved, taken, failed }: UndoOutcome): string {
  const total = back + moved.length + taken.length + failed.length;
  if (total === 0) return 'Nothing to undo.';
  const parts = [
    back === total
      ? `Renamed back ${files(back)}.`
      : back === 0
        ? 'Nothing was renamed back.'
        : `Renamed back ${back} of ${files(total)}.`,
  ];
  if (moved.length > 0) {
    parts.push(`Left ${someNames(moved)}: moved or changed since.`);
  }
  if (taken.length > 0) {
    parts.push(
      `Left ${someNames(taken)}: another file has ${taken.length === 1 ? 'its' : 'their'} old name now.`,
    );
  }
  if (failed.length > 0) {
    parts.push(
      `Left ${someNames(failed)}: the disk wouldn’t rename ${failed.length === 1 ? 'it' : 'them'}.`,
    );
  }
  return parts.join(' ');
}

/**
 * What the list shows for each file, in the order the files were given,
 * as a run starts: the stamp main gave when it first answered for the file
 * ('' if it never has), and the new name its row shows, or null for a row
 * left as it is.
 */
export function shownFiles(
  ids: readonly string[],
  rows: readonly RenameRow[],
  seen: ReadonlyMap<string, string>,
): ShownFile[] {
  const byId = new Map(rows.map((row) => [row.file.id, row]));
  return ids.map((id) => {
    const row = byId.get(id);
    return {
      stamp: seen.get(id) ?? '',
      name: row?.status === 'change' ? row.newName : null,
    };
  });
}

/** Why the button waits: main hasn't yet said where each file is and
 *  what is beside it, so no name can be checked. Null once it has. */
export function waitingReason(
  ids: readonly string[],
  known: ReadonlyMap<string, unknown>,
): string | null {
  return ids.some((id) => !known.has(id)) ? 'Checking the files…' : null;
}
