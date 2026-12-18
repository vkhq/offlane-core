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
 * Which of what a run made Undo moves to the Trash, and which it leaves:
 * one never recorded, one that is a file some run was run on, one another
 * run also made, and one changed or gone since are left.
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
  /** Every file any run was run on. */
  originals: ReadonlySet<string>;
  /** What other runs made. */
  others: ReadonlySet<string>;
}): { trash: string[]; left: string[] } {
  const trash: string[] = [];
  const left: string[] = [];
  for (const file of new Set(made)) {
    const was = recorded.get(file);
    const ok =
      was !== undefined &&
      was !== null &&
      !originals.has(file) &&
      !others.has(file) &&
      unchanged(was, now.get(file) ?? null);
    (ok ? trash : left).push(file);
  }
  return { trash, left };
}

/**
 * What Undo says it did: "Moved 5 files to the Trash", and what it left
 * and why. `left` is a name to say when one file was left, as the person
 * knows it; the count is said otherwise.
 */
export function undoNote(moved: number, left: number, name?: string): string {
  const files = (count: number) => (count === 1 ? '1 file' : `${count} files`);
  if (moved === 0 && left === 0) return 'Nothing to undo';
  const what = left === 1 && name ? `“${name}”` : files(left);
  const changed = `${what} ${left === 1 ? 'has' : 'have'} changed since the run`;
  if (moved === 0) return `Didn’t undo: ${changed}.`;
  const said = `Moved ${files(moved)} to the Trash`;
  return left > 0
    ? `${said}. ${changed}, so ${left === 1 ? 'it was' : 'they were'} left.`
    : said;
}
