// Renaming files in place, as Batch Rename does, and renaming them back.
// Every file goes through a temporary name first, so two files can swap
// names and a change of case alone works on a disk that ignores case;
// nothing is ever overwritten; each file is checked to be the one the page
// showed just before it is touched, and to be the one that arrived after;
// and the first thing that goes wrong puts back everything done so far.
// What was done is kept as a journal (each file's folder, old and new
// name, device and inode), which is what Undo goes by.
//
// No Electron import, so it can be driven by plain Node in tests.
import {
  type BigIntStats,
  linkSync,
  lstatSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import path from 'node:path';

import { tempName, type UndoOutcome } from '../../shared/rename/run';

/** One file a run renamed: where, from what, to what, and which file it
 *  was, so Undo renames back only that one. */
export interface JournalEntry {
  /** The folder it is in, as an absolute path. */
  folder: string;
  from: string;
  to: string;
  /** Its device and inode, as decimal text (they can pass 2^53). */
  dev: string;
  ino: string;
  /** When it was made, in nanoseconds, as decimal text: a disk can give a
   *  deleted file's inode to the next file made at once, and this tells
   *  them apart. "0" where the disk doesn't keep it. */
  born: string;
}

/** The most entries one journal holds: a run takes no more files. */
const MAX_ENTRIES = 1000;

/** A name of one file in a folder: nothing that reaches out of it. */
const plainName = (name: unknown): name is string =>
  typeof name === 'string' &&
  name.length > 0 &&
  name.length <= 1024 &&
  name !== '.' &&
  name !== '..' &&
  !/[/\0]/.test(name);

/** Whether `raw`, read back from disk, is a journal as `renameAll` writes
 *  one: else it is let go of, and the run can't be undone. */
export function isJournal(raw: unknown): raw is JournalEntry[] {
  return (
    Array.isArray(raw) &&
    raw.length > 0 &&
    raw.length <= MAX_ENTRIES &&
    raw.every((entry: Partial<JournalEntry> | null) => {
      if (typeof entry !== 'object' || entry === null) return false;
      const { folder, from, to, dev, ino, born } = entry;
      return (
        typeof folder === 'string' &&
        path.isAbsolute(folder) &&
        !folder.includes('\0') &&
        plainName(from) &&
        plainName(to) &&
        typeof dev === 'string' &&
        /^\d{1,20}$/.test(dev) &&
        typeof ino === 'string' &&
        /^\d{1,20}$/.test(ino) &&
        typeof born === 'string' &&
        /^\d{1,30}$/.test(born)
      );
    })
  );
}

/** Which file something is, to tell it from any other put in its place. */
interface Identity {
  dev: string;
  ino: string;
  born: string;
  /** A plain file, which can be hard-linked; not a folder or a link. */
  plain: boolean;
}

const identityOf = (stats: BigIntStats): Identity => ({
  dev: String(stats.dev),
  ino: String(stats.ino),
  born: String(stats.birthtimeNs),
  plain: stats.isFile(),
});

/** What is at `file` now, links not followed; null if nothing is. */
function look(file: string): BigIntStats | null {
  try {
    return lstatSync(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

const isSame = (
  stats: BigIntStats | null,
  file: Pick<Identity, 'dev' | 'ino' | 'born'>,
) =>
  stats !== null &&
  String(stats.dev) === file.dev &&
  String(stats.ino) === file.ino &&
  String(stats.birthtimeNs) === file.born;

/** Something went wrong with one file, said in words with its name and
 *  never its path. */
class RenameError extends Error {}

/** The name `to` is taken in its folder. */
class TakenError extends RenameError {}

/** Why a disk refused, in words. */
function reasonOf(error: unknown): string {
  if (error instanceof RenameError) return error.message;
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'it’s no longer there';
    case 'EACCES':
    case 'EPERM':
      return 'Offlane isn’t allowed to change it';
    case 'EROFS':
      return 'its disk can’t be changed';
    case 'EBUSY':
      return 'it’s in use';
    case 'ENAMETOOLONG':
      return 'the new name is too long for its disk';
    case 'EINVAL':
    case 'EILSEQ':
      return 'its disk can’t keep that name';
    default:
      return 'its disk refused';
  }
}

/** Codes a disk gives when it can't hard-link at all, rather than for
 *  this file: then the name is checked first and the file renamed. */
const NO_LINKS = new Set([
  'EPERM',
  'ENOTSUP',
  'EOPNOTSUPP',
  'EXDEV',
  'EMLINK',
  'ENOSYS',
]);

/**
 * Renames `from` to `to` in `folder`, only if nothing is called `to` and
 * only the file `file` is. A plain file is hard-linked under the new name
 * and then unlinked from the old, which the disk itself refuses if the new
 * name is taken; a folder or a link, or a file on a disk with no hard
 * links, is renamed after the new name is found free. Either way, what
 * arrived is checked to be `file`, and put back if it isn't.
 */
function move(folder: string, from: string, to: string, file: Identity) {
  const source = path.join(folder, from);
  const target = path.join(folder, to);
  let linked = false;
  if (file.plain) {
    try {
      linkSync(source, target);
      linked = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (code === 'EEXIST') {
        throw new TakenError(`a file named ${to} is already there`);
      }
      if (!NO_LINKS.has(code)) throw error;
    }
  }
  if (!linked) {
    if (look(target) !== null) {
      throw new TakenError(`a file named ${to} is already there`);
    }
    renameSync(source, target);
  }
  // Another file swapped in at the last moment is let go of, untouched.
  if (!isSame(look(target), file) || (linked && !isSame(look(source), file))) {
    if (linked) unlinkSync(target);
    else if (look(source) === null) renameSync(target, source);
    throw new RenameError('it was moved or changed since it was added');
  }
  if (!linked) return;
  try {
    unlinkSync(source);
  } catch (error) {
    // Left under its old name alone, as it was.
    unlinkSync(target);
    throw error;
  }
}

/** One move made, so it can be made the other way. */
interface Made {
  folder: string;
  from: string;
  to: string;
  file: Identity;
}

/** Makes the moves in `made` the other way, the last first, so each name
 *  is free again by the time it is wanted back. Gives the names of those
 *  that couldn't be, as they are left. */
function putBack(made: readonly Made[]): string[] {
  const stuck: string[] = [];
  for (const one of [...made].reverse()) {
    try {
      move(one.folder, one.to, one.from, one.file);
    } catch (error) {
      console.error('[rename] Couldn’t put a file back:', reasonOf(error));
      stuck.push(one.to);
    }
  }
  return stuck;
}

/** One file to rename: its path, its new name in the same folder, and the
 *  stamp it had when the page showed it (see renameInfo.ts). */
export interface RenameStep {
  path: string;
  to: string;
  stamp: string;
}

export interface RenameAllOptions {
  /** Stops it, putting back what was done. */
  signal: AbortSignal;
  /** The run's own mark for its temporary names. */
  tag: string;
  /** A file's stamp, as renameInfo.ts makes it. */
  stampOf: (stats: BigIntStats) => string;
  /** 0–100, as it goes. */
  progress?: (percent: number) => void;
}

/** Lets the queue hear a cancel now and then, between renames. */
const breathe = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Renames every file in `steps`, or none: each is checked to be the file
 * the page showed (same device, inode, size and time) just before it is
 * renamed; all go to temporary names, then to their new ones; and if one
 * can't, or the run is cancelled, every rename done is undone, the last
 * first. Gives the journal of what was done.
 */
export async function renameAll(
  steps: readonly RenameStep[],
  { signal, tag, stampOf, progress }: RenameAllOptions,
): Promise<JournalEntry[]> {
  const made: Made[] = [];
  const entries: JournalEntry[] = [];
  const temps: string[] = [];
  const total = steps.length * 2;
  const stop = async (done: number) => {
    if (done % 32 === 0) {
      progress?.((done / total) * 100);
      await breathe();
    }
    if (signal.aborted) throw new Error('Cancelled');
  };
  let current = '';
  try {
    for (const [at, step] of steps.entries()) {
      await stop(at);
      const folder = path.dirname(step.path);
      const from = path.basename(step.path);
      current = from;
      const stats = look(step.path);
      if (!stats) throw new RenameError('it’s no longer there');
      if (stampOf(stats) !== step.stamp) {
        throw new RenameError('it was moved or changed since it was added');
      }
      const file = identityOf(stats);
      const temp = tempName(from, tag, at + 1);
      move(folder, from, temp, file);
      made.push({ folder, from, to: temp, file });
      temps.push(temp);
      entries.push({
        folder,
        from,
        to: step.to,
        dev: file.dev,
        ino: file.ino,
        born: file.born,
      });
    }
    for (const [at, entry] of entries.entries()) {
      await stop(steps.length + at);
      current = entry.from;
      const file = made[at].file;
      move(entry.folder, temps[at], entry.to, file);
      made.push({ folder: entry.folder, from: temps[at], to: entry.to, file });
    }
    if (signal.aborted) throw new Error('Cancelled');
    return entries;
  } catch (error) {
    const stuck = putBack(made);
    if (signal.aborted) throw new Error('Cancelled');
    const said = `Couldn’t rename ${current}: ${reasonOf(error)}.`;
    throw new Error(
      stuck.length === 0
        ? `${said} Nothing was renamed.`
        : `${said} These couldn’t be put back, and have these names now: ${stuck.join(', ')}.`,
    );
  }
}

/**
 * Renames back what a run renamed: each file still where the run left it,
 * the same file (device and inode), goes back to its old name, through a
 * temporary name as the run did. One moved or changed since is left; one
 * whose old name another file has taken meanwhile is left with its new
 * name. Never overwrites. Says what it did.
 */
export function undoRenames(
  journal: readonly JournalEntry[],
  tag: string,
): UndoOutcome {
  const outcome: UndoOutcome = { back: 0, moved: [], taken: [], failed: [] };
  const going: { entry: JournalEntry; file: Identity; temp: string }[] = [];
  for (const [at, entry] of journal.entries()) {
    let stats: BigIntStats | null;
    try {
      stats = look(path.join(entry.folder, entry.to));
    } catch {
      stats = null;
    }
    if (!stats || !isSame(stats, entry)) {
      outcome.moved.push(entry.to);
      continue;
    }
    const file = identityOf(stats);
    const temp = tempName(entry.to, tag, at + 1);
    try {
      move(entry.folder, entry.to, temp, file);
      going.push({ entry, file, temp });
    } catch (error) {
      if (error instanceof RenameError && !(error instanceof TakenError)) {
        outcome.moved.push(entry.to);
      } else outcome.failed.push(entry.to);
    }
  }
  for (const { entry, file, temp } of going) {
    try {
      move(entry.folder, temp, entry.from, file);
      outcome.back += 1;
    } catch (error) {
      // Left with the name the run gave it, if that is still free.
      let left = entry.to;
      try {
        move(entry.folder, temp, entry.to, file);
      } catch {
        left = temp;
      }
      (error instanceof TakenError ? outcome.taken : outcome.failed).push(left);
    }
  }
  return outcome;
}

/** The files a journal names, where they should be now: their new names,
 *  or their old ones once undone. Only those still there. */
export function journalFiles(
  journal: readonly JournalEntry[],
  undone: boolean,
): string[] {
  return journal
    .map((entry) => path.join(entry.folder, undone ? entry.from : entry.to))
    .filter((file) => {
      try {
        return look(file) !== null;
      } catch {
        return false;
      }
    });
}
