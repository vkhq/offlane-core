// What Undo may move to the Trash of what a run made: only files the run
// itself recorded making, unchanged since it ended, never a file it was run
// on nor one another run made. Decided apart from the file system, so it
// can be tested. And how what ⌘Z would undo now is said to a face. No
// Electron, Node or React imports.

/** How long after a run ends ⌘Z undoes it; later, only its ⌘K row can. */
export const UNDO_KEY_MS = 10_000;

/**
 * What ⌘Z with nothing typed would undo now, as `launcher.undoNext` says it
 * and `launcher:undo-next` tells it: a Hide from Launcher or Disable
 * Command just done, what Quick Add just added, or the newest run, by the
 * id its card has. `until` is the time, in milliseconds since 1970, after
 * which it no longer would; both are null when ⌘Z would undo nothing.
 */
export type UndoNext =
  | { what: null; until: null }
  | { what: 'hide' | 'quickAdd'; until: number }
  | { what: 'run'; runId: string; until: number };

/** Whether two answers say the same: what, which run, and until when. */
export const sameUndoNext = (a: UndoNext, b: UndoNext) =>
  a.what === b.what &&
  a.until === b.until &&
  (a.what === 'run' ? a.runId : null) === (b.what === 'run' ? b.runId : null);

/** What a file was when a run ended: enough to tell it was changed or
 *  replaced since. */
export interface Fingerprint {
  size: number;
  mtimeMs: number;
  ino: number;
  /** It was a plain file, not a link or a folder. */
  file: boolean;
}

/** Whether a file is still what it was: the same file, its size and its
 *  time unchanged. */
export const unchanged = (was: Fingerprint, now: Fingerprint | null) =>
  now !== null &&
  was.file &&
  now.file &&
  now.size === was.size &&
  now.mtimeMs === was.mtimeMs &&
  now.ino === was.ino;

/**
 * Whether a result is still the file a run made: something is there, and,
 * where both are known, it is the same file on the disk. One whose
 * look as it ended hasn't come back yet, or couldn't be had, is taken to be.
 */
export function stillMade(
  was: Fingerprint | null | undefined,
  now: Fingerprint | boolean,
): boolean {
  if (typeof now === 'boolean') return now;
  return !was || (now.ino === was.ino && now.file === was.file);
}

/** A fingerprint read back from disk, with nothing else beside it; null
 *  for anything not well formed. */
export function readFingerprint(value: unknown): Fingerprint | null {
  if (typeof value !== 'object' || value === null) return null;
  const { size, mtimeMs, ino, file } = value as Record<string, unknown>;
  return typeof size === 'number' &&
    typeof mtimeMs === 'number' &&
    typeof ino === 'number' &&
    typeof file === 'boolean'
    ? { size, mtimeMs, ino, file }
    : null;
}

/**
 * Which of what a run made other runs still claim. Another run claims a
 * file only while its own record of it is of the very file there now: one
 * whose result has gone since, or been replaced (by this run's own of the
 * same name, say), no longer does, so a run saved under the names of an
 * earlier one's results can be undone. Two runs whose records are both of
 * the file still there both claim it, and neither's Undo takes it.
 */
export function claimedByOthers({
  made,
  now,
  others,
}: {
  /** What the run being undone made. */
  made: readonly string[];
  /** Each as it is now; null if it is gone. */
  now: ReadonlyMap<string, Fingerprint | null>;
  /** What each other run recorded of what it made, as it ended. */
  others: readonly ReadonlyMap<string, Fingerprint | null>[];
}): Set<string> {
  return new Set(
    made.filter((file) =>
      others.some((recorded) => {
        const theirs = recorded.get(file);
        return !!theirs && unchanged(theirs, now.get(file) ?? null);
      }),
    ),
  );
}

/** The files a run was run on, as Undo of another weighs them: as recorded
 *  once it has ended, and by path alone while it is under way. */
export const takenBy = (
  inputs: ReadonlyMap<string, Fingerprint | null>,
  ended: boolean,
): ReadonlyMap<string, Fingerprint | null> =>
  ended ? inputs : new Map([...inputs.keys()].map((file) => [file, null]));

/**
 * Which of what a run made are files runs were run on. One another run was
 * run on is so only while it is still the very file that run took: a file
 * made since under the name of one that has gone was never run on, so it
 * can be undone. Where that run has no record of the file it took, its path
 * alone decides, and the file is left. So it is for what the run being
 * undone was itself run on: a file of that name is never moved. And for a
 * run still under way, which may yet take whatever is there by then: its
 * files are given as having no record until it ends (see takenBy).
 */
export function originalsOf({
  made,
  now,
  own,
  others,
}: {
  /** What the run being undone made. */
  made: readonly string[];
  /** Each as it is now; null if it is gone. */
  now: ReadonlyMap<string, Fingerprint | null>;
  /** The files the run being undone was run on. */
  own: Iterable<string>;
  /** The files each other run was run on, as it took each; null for one
   *  with no record. */
  others: readonly ReadonlyMap<string, Fingerprint | null>[];
}): Set<string> {
  const mine = new Set(own);
  return new Set(
    made.filter(
      (file) =>
        mine.has(file) ||
        others.some((inputs) => {
          const taken = inputs.get(file);
          if (taken === undefined) return false;
          return taken === null || unchanged(taken, now.get(file) ?? null);
        }),
    ),
  );
}

/**
 * Which of what a run made Undo moves to the Trash, and which it leaves:
 * one never recorded, one that is a file some run was run on, one another
 * run also made, and one changed or gone since are left. Of those left,
 * `theirs` are the ones still as this run left them, left only because
 * another run made them too or was run on them: they haven't changed.
 */
export function undoPlan({
  made,
  recorded,
  now,
  originals,
  others,
}: {
  /** What the run made, as main recorded it. */
  made: readonly string[];
  /** Each as it was when the run ended. */
  recorded: ReadonlyMap<string, Fingerprint | null>;
  /** Each as it is now; null if it is gone. */
  now: ReadonlyMap<string, Fingerprint | null>;
  /** What runs were run on, and still claim: see originalsOf. */
  originals: ReadonlySet<string>;
  /** What other runs made and still claim: see claimedByOthers. */
  others: ReadonlySet<string>;
}): { trash: string[]; left: string[]; theirs: string[] } {
  const trash: string[] = [];
  const left: string[] = [];
  const theirs: string[] = [];
  for (const file of new Set(made)) {
    const was = recorded.get(file);
    const own =
      was !== undefined &&
      was !== null &&
      unchanged(was, now.get(file) ?? null);
    const claimed = originals.has(file) || others.has(file);
    (own && !claimed ? trash : left).push(file);
    if (own && claimed) theirs.push(file);
  }
  return { trash, left, theirs };
}

/**
 * What Undo says it did: "Moved 5 files to the Trash", and what it left
 * and why. Of the `left`, `also` are those left because another run made
 * them too or was run on them, which haven't changed and are never said
 * to have; the rest have changed since the run. `name` names the one file
 * that changed, and `also.name` the one that is another run's, as the
 * person knows them; a count is said otherwise.
 */
export function undoNote(
  moved: number,
  left: number,
  name?: string,
  also: { count: number; name?: string } = { count: 0 },
): string {
  const files = (count: number) => (count === 1 ? '1 file' : `${count} files`);
  if (moved === 0 && left === 0) return 'Nothing to undo';
  const theirs = Math.min(Math.max(also.count, 0), left);
  const changedCount = left - theirs;
  const what = (count: number, named?: string) =>
    count === 1 && named ? `“${named}”` : files(count);
  const why = [
    changedCount > 0
      ? `${what(changedCount, name)} ${changedCount === 1 ? 'has' : 'have'} changed since the run`
      : null,
    theirs > 0
      ? `${what(theirs, also.name)} ${theirs === 1 ? 'is' : 'are'} also another run’s`
      : null,
  ]
    .filter(Boolean)
    .join(', and ');
  if (moved === 0) return `Didn’t undo: ${why}.`;
  const said = `Moved ${files(moved)} to the Trash`;
  return left > 0
    ? `${said}. ${why}, so ${left === 1 ? 'it was' : 'they were'} left.`
    : said;
}
