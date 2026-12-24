// SPDX-License-Identifier: GPL-3.0-or-later
// The files downloads, tools and recipes saved for the person, known by what
// they are and not only by where they were saved: a person's own file that
// has taken the name of one that has gone is never taken for it. Each run and
// download notes what its files were as it finished, and keeps that with
// its record; a recipe's run notes each as it is saved, in the tools' list.
//
// Those who ask need different answers where it can't be told:
// - Folder rules and the launcher's recent results take a file edited since
//   to be Offlane's still, as long as it is the same file.
// - What is moved to the Trash must surely be what was saved, untouched
//   since: when in doubt, the file is left.
//
// No Electron import, so unit tests load it.
import { lstatSync, type Stats } from 'node:fs';

import {
  type Fingerprint,
  readFingerprint,
  stillMade,
  unchanged,
} from '../../shared/launcher/undo';
import type { Trashed } from '../../shared/results';

/** What a file was as it was saved: as Undo knows one, and when it was
 *  made, in whole milliseconds, on a disk that keeps that. */
export interface SavedPrint extends Fingerprint {
  born?: number;
}

/** What one run or download saved, or one file a recipe did. */
export interface SavedRecord {
  /** Full paths. */
  files: readonly string[];
  /** Each as it was when it was saved, in the same order; null for one that
   *  couldn't be told. None at all in a record kept from before this was
   *  noted, which has only the paths. */
  prints?: readonly (SavedPrint | null)[];
  /** When the run or download was asked for (ms). */
  since: number;
  /** When it last changed (ms), for one that says: a run's doesn't. */
  until?: number;
  /** How large its files were, all together, for one that says. */
  size?: number;
}

/** How far a file's time may be outside its run's and still fit: some disks
 *  keep times to two seconds only. */
export const TIME_SLACK_MS = 2_000;

/** How long after a run or download was asked for its files may date from,
 *  where they were never noted. A run's record doesn't say when it ended,
 *  and a download's may have changed since, as its folder moved; and a file
 *  edited or replaced later can be just as large, as pictures and sound that
 *  aren't compressed are. What took longer is left. */
export const OLD_RUN_MS = 10 * 60_000;

export const savedPrintOf = (info: Stats): SavedPrint => {
  const born = Math.round(info.birthtimeMs);
  return {
    size: info.size,
    mtimeMs: info.mtimeMs,
    ino: info.ino,
    file: info.isFile(),
    // macOS gives a time of 0 where the disk keeps none.
    ...(born > 0 && { born }),
  };
};

/** What is at a path now, not following a link; null if nothing is, or it
 *  couldn't be looked at. */
export const lookSaved = (file: string): SavedPrint | null => {
  try {
    const info = lstatSync(file, { throwIfNoEntry: false });
    return info ? savedPrintOf(info) : null;
  } catch {
    return null;
  }
};

/** A print read back from disk; null for anything not well formed. */
export const readSavedPrint = (value: unknown): SavedPrint | null => {
  const print = readFingerprint(value);
  if (!print) return null;
  const { born } = value as { born?: unknown };
  return typeof born === 'number' && born > 0 ? { ...print, born } : print;
};

/** Whether two times are one, for a disk that keeps them to the second or
 *  two, and gave them more closely while the file was new. */
const sameTime = (one: number, other: number) => {
  const apart = Math.abs(one - other);
  if (one % 1000 === 0 || other % 1000 === 0) return apart <= TIME_SLACK_MS;
  return apart <= 10;
};

/** Whether a file is as large and as old as one was. It may be that one
 *  under another number, or a copy: never said to have changed. */
const alike = (was: SavedPrint, now: SavedPrint) =>
  was.file &&
  now.file &&
  was.size === now.size &&
  sameTime(was.mtimeMs, now.mtimeMs);

/**
 * Whether the file at a path is still the one saved there, edited since or
 * not. One as large and as old is, even under another number, which some
 * network disks give a file anew. Else when it was made says: an app that
 * saves over a file by replacing it keeps that, where a file of the
 * person's own has its own. A file given an older date is made to look made
 * then, too, by macOS, and is known by its number. On a disk that doesn't
 * keep when a file was made, its number is all there is, as for Undo.
 */
export const stillSaved = (was: SavedPrint, now: SavedPrint): boolean => {
  if (!was.file || !now.file) return false;
  if (alike(was, now)) return true;
  if (was.born !== undefined && now.born !== undefined) {
    if (was.born === now.born) return true;
    return now.born < was.born && stillMade(was, now);
  }
  return stillMade(was, now);
};

/**
 * Whether the files at the paths of a record with nothing else to know them
 * by fit what it says of its run: all there, as large together as it saved,
 * and neither made nor changed before the run, nor after it as far as the
 * record says when that was (see OLD_RUN_MS). A record that doesn't say how large they were fits
 * nothing.
 */
function fits(
  { since, until = Infinity, size }: SavedRecord,
  now: readonly (SavedPrint | null)[],
): now is readonly SavedPrint[] {
  if (size === undefined) return false;
  const last = Math.min(until, since + OLD_RUN_MS) + TIME_SLACK_MS;
  const within = (at: number) => at >= since - TIME_SLACK_MS && at <= last;
  let total = 0;
  for (const print of now) {
    if (!print?.file || !within(print.mtimeMs)) return false;
    if (print.born !== undefined && !within(print.born)) return false;
    total += print.size;
  }
  return total === size;
}

/**
 * The record of one download among all of them: told by its file and its
 * times, as a record has no id. Of two that are alike, one that noted what
 * its file was.
 */
export const recordAmong = (
  records: readonly SavedRecord[],
  one: { file: string; since: number; until: number },
): SavedRecord | undefined => {
  const alike = records.filter(
    ({ files, since, until }) =>
      files[0] === one.file && since === one.since && until === one.until,
  );
  return alike.find(({ prints }) => prints?.[0]) ?? alike[0];
};

export class SavedFiles {
  constructor(
    /** Every finished run and download still listed. */
    private readonly records: () => readonly SavedRecord[],
    /** A fake in tests. */
    private readonly look: (file: string) => SavedPrint | null = lookSaved,
  ) {}

  /** The files saved that are still there, for a list of recent results. One
   *  whose record has only its path is taken to be there if a file is. */
  there(): string[] {
    const found = new Set<string>();
    for (const { files, prints } of this.records()) {
      files.forEach((file, at) => {
        if (found.has(file)) return;
        const now = this.look(file);
        const was = prints?.[at];
        if (now?.file && (!was || stillSaved(was, now))) found.add(file);
      });
    }
    return [...found];
  }

  /**
   * Whether the file now at a path is one that was saved there, for folder
   * rules, which never take one: asked of many files at once, so what is
   * listed is gone through once. Where only the path is known, any file
   * there is passed over, as that is the safe side for a rule.
   */
  known(): (file: string, now: SavedPrint) => boolean {
    const saved = new Map<string, (SavedPrint | null)[]>();
    for (const { files, prints } of this.records()) {
      files.forEach((file, at) => {
        const was = prints?.[at] ?? null;
        const others = saved.get(file);
        if (others) others.push(was);
        else saved.set(file, [was]);
      });
    }
    return (file, now) =>
      saved.get(file)?.some((was) => !was || stillSaved(was, now)) ?? false;
  }

  /** The files that are surely as they were saved, untouched since: all that
   *  may be moved to the Trash together. */
  untouched(): string[] {
    return [...this.sure().keys()];
  }

  /**
   * Moves the files that are surely as they were saved to the Trash, and
   * says which went. Each is looked at again right before it goes: one
   * replaced, edited or gone since they were listed is left.
   */
  async moveToTrash(trash: (file: string) => Promise<void>): Promise<string[]> {
    const moved: string[] = [];
    for (const [file, was] of this.sure()) {
      if (!unchanged(was, this.look(file))) continue;
      await trash(file);
      moved.push(file);
    }
    return moved;
  }

  /**
   * Moves those of `files` that are surely as they were saved to the Trash,
   * as moveToTrash does, and says what became of each; one that is gone is
   * passed over. `record` is the run or download that saved them. Its own
   * note of a file decides; where it has none, as for a download that found
   * its file there already, another's that is surely of that file does.
   *
   * `left` is whether any of the record's own files is still there: one
   * edited since is, and so is one that can't be told, but not another file
   * that has taken its name.
   */
  async moveOf(
    record: SavedRecord,
    files: readonly string[],
    trash: (file: string) => Promise<void>,
  ): Promise<Trashed & { left: boolean }> {
    const prints = new Map<string, SavedPrint>();
    record.files.forEach((file, at) => {
      const was = record.prints?.[at];
      if (was) prints.set(file, was);
    });
    if (record.files.some((file) => !prints.has(file))) {
      const sure = this.sure();
      for (const file of record.files) {
        const was = prints.get(file) ?? sure.get(file);
        if (was) prints.set(file, was);
      }
    }
    const said: Trashed = { moved: 0, changed: 0, unknown: 0 };
    for (const file of new Set(files)) {
      const now = this.look(file);
      if (!now) continue;
      const was = prints.get(file);
      if (was && unchanged(was, now)) {
        await trash(file);
        said.moved += 1;
      } else if (was && !alike(was, now)) said.changed += 1;
      else said.unknown += 1;
    }
    const left = record.files.some((file) => {
      const now = this.look(file);
      const was = prints.get(file);
      return now !== null && (!was || stillSaved(was, now));
    });
    return { ...said, left };
  }

  /** As moveOf, for a file known only by where it was saved, whichever run
   *  or download that was: a row of the launcher's recent results. */
  async moveOne(
    file: string,
    trash: (file: string) => Promise<void>,
  ): Promise<Trashed> {
    const was =
      this.sure().get(file) ??
      this.records()
        .flatMap(({ files, prints }) => prints?.[files.indexOf(file)] ?? [])
        .at(-1);
    const { moved, changed, unknown } = await this.moveOf(
      { files: [file], ...(was && { prints: [was] }), since: 0 },
      [file],
      trash,
    );
    return { moved, changed, unknown };
  }

  /** Each file surely as it was saved, with what it is. */
  private sure(): Map<string, SavedPrint> {
    const sure = new Map<string, SavedPrint>();
    for (const record of this.records()) {
      const now = record.files.map((file) => this.look(file));
      if (!record.prints && !fits(record, now)) continue;
      record.files.forEach((file, at) => {
        const print = now[at];
        const was = record.prints ? record.prints[at] : print;
        if (print && was && unchanged(was, print)) sure.set(file, print);
      });
    }
    return sure;
  }
}
