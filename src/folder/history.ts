// SPDX-License-Identifier: GPL-3.0-or-later
// History as a kind of the Offlane folder: one locked file for each day,
// with the sessions that began that day and the files they name. It joins
// the folder through FolderInStep, like every kind, and writes nothing in
// the folder itself: the folder's one owner does (./saver.ts).
//
// The working copy is History's own database (src/storage/sessions.ts),
// which counts its changes and says which days each touched. History has
// no search list of its own: its pages read the database, so its "list"
// is the days the database holds, and putting it in place tells the pages
// to read History again.
//
// A day is compared as a whole: before the owner writes a day this Mac has,
// the sessions the folder's copy of it holds and the working copy lacks
// are taken in, so a day is never written over with fewer than it held.
//
// A session removed by the person is noted in the database, in the same
// write that removes it, and never taken back in from the folder; the note
// goes once the folder's copy no longer holds it. A removal never deletes a
// day by itself: it is a change of the day, which the owner saves like any
// other, compared as a whole first. Only when nothing is left of the day
// after that, here or in the folder's copy, is it deleted through
// FolderInStep, so a day still holding sessions this Mac hasn't taken in
// yet is never deleted for a removal. Removals are kept out of the folder
// in use only: they are let go of with it.
//
// Clearing History while a folder is in use deletes every day this Mac
// has, and the database keeps when it was cleared, with that folder's id:
// a session from before then is never taken back in from that folder, and
// a day file there still holding one is cleared at the next comparison.
// The database also keeps which of that folder's days may still hold one,
// and lets go of the time once none may: each day's file is gone, or was
// read and holds nothing from before. It never applies to another folder,
// and none is kept when no folder is in use, so a folder let go of first
// keeps its days, here too once it is used again.
//
// No picture is ever made from a path a folder's day file names: a
// session taken in shows the folder's own picture, or none (see
// SessionStore.takeIn).
//
// No Electron import: everything is passed in, so tests run under Node.
import { lstat } from 'node:fs/promises';
import path from 'node:path';

import {
  CLEARED_IN_FOLDER,
  checkDay,
  type DayFile,
  type DaySession,
  dayToSave,
  isUuid,
  pathHere,
} from '../../shared/folder/history';
import type { Fields } from '../../shared/folder/envelope';
import type { Kind } from '../../shared/folder/kinds';
import type { PlaceRoots } from '../../shared/folder/places';
import { checkMeta } from '../methods/sessions';
import type { HistoryChange, SessionStore } from '../storage/sessions';
import type { FolderInStep, ListedKind, SearchList } from './inStep';
import { checkFolder } from './place';
import { DeletionNotNoted, filePath, type WorkingItem } from './saver';

const KIND = 'history' satisfies Kind;

export interface HistoryInFolderDeps {
  store: Pick<
    SessionStore,
    | 'listen'
    | 'changeCount'
    | 'days'
    | 'dayOfSession'
    | 'countInDay'
    | 'inDay'
    | 'removeInDay'
    | 'removedIn'
    | 'forgetRemoved'
    | 'forgetAllRemoved'
    | 'clearedAt'
    | 'clearedDays'
    | 'clearedDay'
    | 'takeIn'
    | 'remove'
    | 'clear'
  >;
  /** The home folder, for paths saved as inside it. */
  home: string;
  /** Told when History changed in a way its pages didn't hear of: taken in
   *  from the folder, or cleared. */
  changed: () => void;
  log?: (line: string) => void;
}

/** How History joins a folder in use. */
export interface HistoryJoin {
  inStep: Pick<FolderInStep, 'join' | 'changed' | 'deleted'>;
  /** The Offlane folder, for paths saved as inside it. */
  folder: string;
  /** The folder's own id, which never changes when it is moved. */
  folderId: string;
  /** Saves what waits of History now: a run of it ended. */
  runEnded?: () => void;
}

/** What clearing History said. */
export interface Cleared {
  /** What to tell the person, when there is more to say than that it was
   *  cleared. */
  note?: string;
}

export class HistoryInFolder implements ListedKind {
  readonly kind = KIND;
  readonly search: SearchList;
  readonly #deps: HistoryInFolderDeps;
  #joined: HistoryJoin | null = null;
  /** The days in what History's pages were last told of. */
  #listed = new Set<string>();
  /** Deletions of days from the folder under way: clearing it, after the
   *  database was cleared, and days left with nothing by removals. */
  #deleting: Promise<void> = Promise.resolve();
  /** Days whose comparison with the folder's copy failed just now: never
   *  written or deleted until one has been made. */
  #unmerged = new Set<string>();
  /** Days whose file the owner read just now, before reading this Mac's:
   *  one it didn't had never been written to the folder. */
  #seen = new Set<string>();

  constructor(deps: HistoryInFolderDeps) {
    this.#deps = deps;
    this.search = {
      prepare: async (ids) => {
        const { store } = this.#deps;
        const days =
          ids === null
            ? new Set(store.days())
            : new Set([...ids].filter((day) => store.countInDay(day) > 0));
        return () => {
          // Pages are told only when the days they show changed: a change
          // within a day was told to them as it was made.
          let moved = false;
          if (ids === null) {
            moved =
              days.size !== this.#listed.size ||
              [...days].some((day) => !this.#listed.has(day));
            this.#listed = days;
          } else {
            for (const day of ids) {
              const had = this.#listed.has(day);
              if (days.has(day) === had) continue;
              moved = true;
              if (had) this.#listed.delete(day);
              else this.#listed.add(day);
            }
          }
          if (moved) this.#tellPages();
        };
      },
      drop: (day) => {
        this.#listed.delete(day);
      },
      ids: () => this.#listed,
    };
    deps.store.listen((change) => this.#heard(change));
  }

  /** Joins the folder in use: through `inStep`, which joins the owner. */
  join(how: HistoryJoin): void {
    if (this.#joined) throw new Error('History has joined.');
    how.inStep.join(this);
    this.#joined = how;
  }

  /**
   * The folder was let go of: nothing more is told to it, and clearing
   * History no longer says the folder's copy goes too. Another folder may
   * be joined after.
   */
  leave(): void {
    this.#joined = null;
    this.#unmerged.clear();
    this.#seen.clear();
    // Kept out of that folder only: another must keep what it holds.
    this.#deps.store.forgetAllRemoved();
  }

  /**
   * Removes one session the person removed. It goes from the database at
   * once, noted in the same write; the database tells the folder its day
   * changed, as with any change. The day is then saved again without it,
   * compared as a whole first, and deleted only when nothing else is left
   * of it, here or in the folder's copy.
   */
  removeSession(id: string): Promise<void> {
    this.#deps.store.remove(id);
    return Promise.resolve();
  }

  /**
   * Clears History, and its copy in the folder in use. The database is
   * cleared at once; the days in the folder follow, one by one, as the
   * database keeps when it was cleared with that folder, and nothing from
   * before is taken back in from it meanwhile.
   */
  clear(): Cleared {
    const { store } = this.#deps;
    const joined = this.#joined;
    const days = store.days();
    store.clear(joined?.folderId ?? null);
    this.#deps.changed();
    // Said only while the folder is in use: one let go of keeps its copy.
    if (!joined) return {};
    // After any deletion still under way, so a day is never deleted twice
    // at once.
    this.#deleting = this.#deleting
      .then(() => this.#deleteDays(joined, days))
      .catch(() => {
        this.#log('History couldn’t be cleared from the Offlane folder yet.');
      });
    return { note: CLEARED_IN_FOLDER };
  }

  /** Settles once the folder's copy has been told of every deletion. */
  idle(): Promise<void> {
    return this.#deleting;
  }

  // ---- As a kind of the folder

  async list(): Promise<readonly string[]> {
    // Listed at each comparison: a day deleted from the folder since is
    // cleared there.
    await this.#tidyCleared();
    return this.#deps.store.days();
  }

  async read(day: string): Promise<WorkingItem | null> {
    // The owner reads this Mac's day just after comparing it. When that
    // comparison failed, the day can't be read as a whole: the folder's
    // file, whose sessions weren't taken in, is never written over without
    // them, and the next start compares History again.
    if (this.#unmerged.delete(day)) {
      throw new Error('A day of History wasn’t compared with the folder.');
    }
    const { sessions, files } = this.#deps.store.inDay(day);
    if (sessions.length === 0) {
      this.#emptied(day);
      return null;
    }
    const saved = dayToSave(sessions, files, this.#roots());
    if (!saved) return null;
    if (saved.leftOut > 0) {
      this.#log(
        `${saved.leftOut} of a day’s sessions are too large for the Offlane folder, and stay on this Mac only.`,
      );
    }
    return { value: saved.value, changed: saved.changed };
  }

  /**
   * A day read from the folder, checked. A day is compared as a whole: when
   * this Mac has the day too, or removed sessions of it, the sessions the
   * folder holds and the working copy lacks, that the person didn't
   * remove, are taken in now, before the owner writes the day from the
   * working copy or finds nothing left of it, so none is lost. Removals the
   * folder's copy no longer holds are let go.
   */
  check(day: string, value: Readonly<Fields>): Fields | null {
    const checked = checkDay(day, value, checkMeta);
    const { store } = this.#deps;
    this.#unmerged.delete(day);
    this.#seen.add(day);
    this.#noteCleared(day, checked);
    if (
      !checked ||
      !this.#joined ||
      (store.countInDay(day) === 0 && store.removedIn(day).length === 0)
    ) {
      // A day this Mac hasn't, and removed nothing of, is taken in whole,
      // after a snapshot.
      return checked;
    }
    try {
      const { sessions, files } = this.#fromFolder(checked);
      store.forgetRemoved(
        day,
        sessions.map((session) => session.id),
      );
      const { added } = store.takeIn(sessions, files, this.#joined.folderId);
      if (added > 0) {
        this.#tellPages();
        // Saved again with them, after the write under way.
        this.#joined.inStep.changed(KIND, day).catch(() => {
          this.#log('A change to History couldn’t be noted for the folder.');
        });
      }
    } catch {
      // Not taken in now: the day's file is left as it is, as damaged, and
      // tried again at the next comparison. It is never deleted meanwhile,
      // as what it holds wasn't seen.
      this.#unmerged.add(day);
      this.#log('A day of History couldn’t be compared with the folder.');
      return null;
    }
    return checked;
  }

  async takeIn(day: string, value: Fields, _changed: number): Promise<void> {
    const { sessions, files } = this.#fromFolder(value);
    const joined = this.#joined;
    if (!joined) return;
    const { added, removed } = this.#deps.store.takeIn(
      sessions,
      files,
      joined.folderId,
    );
    if (removed === 0) return;
    // The file holds History the person removed or cleared: it is saved
    // again without it, or deleted when nothing else is left of its day.
    // Not waited for, as this runs within the owner's own work.
    const fix =
      added > 0 || this.#deps.store.countInDay(day) > 0
        ? joined.inStep.changed(KIND, day)
        : joined.inStep.deleted(KIND, day);
    fix.catch(() => {
      this.#log('Removed History couldn’t be taken out of the Offlane folder.');
    });
  }

  /** A checked day's sessions and files, with paths made this Mac's. */
  #fromFolder(value: Readonly<Fields>): {
    sessions: DaySession[];
    files: DayFile[];
  } {
    const roots = this.#roots();
    const files: DayFile[] = [];
    for (const raw of (value.files ?? []) as Fields[]) {
      const path = pathHere(raw.path, roots);
      if (path === null || !isUuid(raw.token)) continue;
      files.push({
        token: raw.token,
        path,
        name: String(raw.name),
        size: Number(raw.size),
        type: String(raw.type),
      });
    }
    const sessions: DaySession[] = [];
    for (const raw of (value.sessions ?? []) as Fields[]) {
      const results: Record<string, string[]> = {};
      for (const [job, places] of Object.entries(
        (raw.results ?? {}) as Record<string, unknown[]>,
      )) {
        const paths = places
          .map((place) => pathHere(place, roots))
          .filter((path): path is string => path !== null);
        if (paths.length > 0) results[job] = paths;
      }
      sessions.push({
        id: String(raw.id),
        toolId: String(raw.toolId),
        title: String(raw.title),
        summary: String(raw.summary),
        meta: raw.meta as Record<string, unknown>,
        state: String(raw.state),
        createdAt: Number(raw.createdAt),
        updatedAt: Number(raw.updatedAt),
        results,
      });
    }
    return { sessions, files };
  }

  async changes(): Promise<number> {
    return this.#deps.store.changeCount();
  }

  /** Deletes a day: any of its sessions the person removed and still
   *  here, and any from before History was cleared. Never one made since. */
  async remove(day: string): Promise<void> {
    this.#deps.store.removeInDay(day, this.#joined?.folderId ?? null);
  }

  // ---- Within

  #roots(): PlaceRoots {
    return { home: this.#deps.home, folder: this.#joined?.folder ?? null };
  }

  /** A change made here: its days are saved to the folder in a moment,
   *  and at once when a run of theirs ended. */
  #heard(change: HistoryChange): void {
    const joined = this.#joined;
    if (!joined) return;
    for (const day of change.days) {
      joined.inStep.changed(KIND, day).catch(() => {
        this.#log('A change to History couldn’t be noted for the folder.');
      });
    }
    if (change.ended) {
      try {
        joined.runEnded?.();
      } catch {
        // Saved after its wait all the same.
      }
    }
  }

  /**
   * The owner found nothing here of a day it was saving, once compared
   * with the folder's copy. When the person removed sessions of it, the
   * day truly is empty now, and is deleted from the folder; otherwise it
   * was never this Mac's to delete. A day whose file was never written
   * has nothing to delete, and nothing there to keep out, so its notes of
   * removals go. Not waited for, as this runs within the owner's own work.
   */
  #emptied(day: string): void {
    const seen = this.#seen.delete(day);
    const joined = this.#joined;
    const { store } = this.#deps;
    if (!joined || store.removedIn(day).length === 0) return;
    if (!seen) {
      store.forgetRemoved(day, []);
      return;
    }
    this.#deleting = this.#deleting
      .then(async () => {
        // Made again meanwhile: saved, not deleted.
        if (store.countInDay(day) > 0) return;
        try {
          await joined.inStep.deleted(KIND, day);
        } catch (error) {
          // Not noted: it is still deleted in a moment, and a stop first
          // leaves the day changed, which the next comparison settles.
          if (!(error instanceof DeletionNotNoted)) {
            this.#log('A day of History couldn’t be deleted from the folder.');
          }
        }
        this.#keepIfMadeSince(joined, day);
      })
      .catch(() => {
        this.#log('A day of History couldn’t be deleted from the folder.');
      });
  }

  async #deleteDays(joined: HistoryJoin, days: readonly string[]) {
    for (const day of days) {
      try {
        await joined.inStep.deleted(KIND, day);
      } catch (error) {
        // Not noted: the day is still cleared from the folder in a moment,
        // and if a stop comes first, the next comparison clears it, as the
        // database keeps when History was cleared with this folder.
        if (!(error instanceof DeletionNotNoted)) {
          this.#log('A day of History couldn’t be cleared from the folder.');
        }
      }
      this.#keepIfMadeSince(joined, day);
    }
  }

  /** Notes, as the folder's copy of a day is read, whether it still holds
   *  a session from before History was cleared with this folder in use. */
  #noteCleared(day: string, checked: Readonly<Fields> | null): void {
    const joined = this.#joined;
    if (!joined) return;
    const { store } = this.#deps;
    try {
      const at = store.clearedAt(joined.folderId);
      if (at === null) return;
      // A day that can't be read is held as it may: it is never let go of
      // for one.
      const holds =
        checked === null ||
        ((checked.sessions ?? []) as Fields[]).some(
          (session) => Number(session.createdAt) <= at,
        );
      store.clearedDay(joined.folderId, day, holds);
    } catch {
      this.#log('A cleared day of History couldn’t be noted.');
    }
  }

  /** Lets go of each cleared day whose file is gone from the folder. */
  async #tidyCleared(): Promise<void> {
    const joined = this.#joined;
    if (!joined) return;
    const { store } = this.#deps;
    try {
      if (store.clearedAt(joined.folderId) === null) return;
      // A file is gone only from a folder that is there and is the same
      // one: with its disk unplugged, or another in its place, every file
      // looks gone, and the days it still holds would come back.
      if (!(await isThere(joined))) return;
      const gone: string[] = [];
      for (const day of store.clearedDays(joined.folderId)) {
        const relative = filePath(KIND, day);
        if (!relative) continue;
        const missing = await lstat(
          path.join(joined.folder, ...relative.split('/')),
        )
          .then(() => false)
          .catch((error: NodeJS.ErrnoException) => error.code === 'ENOENT');
        if (missing) gone.push(day);
      }
      // Asked again, so a folder lost while looking lets go of nothing.
      if (gone.length === 0 || !(await isThere(joined))) return;
      for (const day of gone) store.clearedDay(joined.folderId, day, false);
    } catch {
      this.#log('A cleared day of History couldn’t be noted.');
    }
  }

  /** A day deleted from the folder that has a session again, made while it
   *  was being deleted, is saved again: the deletion was only of what was
   *  there before. */
  #keepIfMadeSince(joined: HistoryJoin, day: string): void {
    if (this.#deps.store.countInDay(day) === 0) return;
    joined.inStep.changed(KIND, day).catch(() => {
      this.#log('A change to History couldn’t be noted for the folder.');
    });
  }

  #tellPages(): void {
    try {
      this.#deps.changed();
    } catch {
      // Pages read History again when next shown.
    }
  }

  #log(line: string): void {
    try {
      this.#deps.log?.(line);
    } catch {
      // A log that fails is never History's problem.
    }
  }
}

/** Whether the folder joined is where it was, and is the same folder. */
async function isThere(joined: HistoryJoin): Promise<boolean> {
  const found = await checkFolder(joined.folder);
  return found.state === 'ready' && found.id === joined.folderId;
}
