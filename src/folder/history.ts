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
// goes once the folder's copy no longer holds it. When it was the day's
// last, it is noted before the day is deleted through FolderInStep, so a
// stop at any point is finished at the next start, which takes out exactly
// the sessions noted. Clearing
// History deletes every day, and the database keeps when it was cleared:
// a session from before that is never taken back in, and a day file still
// holding one, say one the folder held while its disk was away, is
// cleared at the next comparison.
//
// No Electron import: everything is passed in, so tests run under Node.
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
import { DeletionNotNoted, type WorkingItem } from './saver';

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
    | 'markRemoving'
    | 'forgetRemoved'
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
  /** Clearing the folder's copy, after the database was cleared. */
  #clearing: Promise<void> = Promise.resolve();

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
   * Removes one session the person removed. Its day's file is saved again
   * without it, or deleted when it was the day's last.
   */
  async removeSession(id: string): Promise<void> {
    const { store } = this.#deps;
    const joined = this.#joined;
    const day = store.dayOfSession(id);
    if (!joined || day === null || store.countInDay(day) > 1) {
      // Told to the folder by the database, as any change is.
      store.remove(id);
      return;
    }
    // Noted with the working copy before the day's deletion is: a stop
    // after it is finished at the next start, which then knows which
    // sessions to take out.
    store.markRemoving(id);
    try {
      await joined.inStep.deleted(KIND, day);
    } catch (error) {
      // It is still deleted from the folder in a moment: only a stop before
      // then would keep it there. Any other fault is left noted on this
      // Mac, and finished at the next start.
      if (!(error instanceof DeletionNotNoted)) throw error;
      this.#log('A removal from History couldn’t be noted on this Mac.');
    }
    // Passed by, as the folder's work had stopped: the person still asked
    // for it to go.
    if (store.dayOfSession(id) !== null) store.remove(id);
    this.#keepIfMadeSince(joined, day);
  }

  /**
   * Clears History, and its copy in the folder in use. The database is
   * cleared at once; the days in the folder follow, one by one, as the
   * database keeps when it was cleared and nothing from before is taken
   * back in meanwhile.
   */
  clear(): Cleared {
    const { store } = this.#deps;
    const days = store.days();
    store.clear();
    this.#deps.changed();
    const joined = this.#joined;
    if (!joined) return {};
    // After any clearing still under way, so a day is never deleted twice
    // at once.
    this.#clearing = this.#clearing
      .then(() => this.#deleteDays(joined, days))
      .catch(() => {
        this.#log('History couldn’t be cleared from the Offlane folder yet.');
      });
    return { note: CLEARED_IN_FOLDER };
  }

  /** Settles once the folder's copy has been told of every clearing. */
  idle(): Promise<void> {
    return this.#clearing;
  }

  // ---- As a kind of the folder

  async list(): Promise<readonly string[]> {
    return this.#deps.store.days();
  }

  async read(day: string): Promise<WorkingItem | null> {
    const { sessions, files } = this.#deps.store.inDay(day);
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
   * this Mac has the day too, the sessions the folder holds and the working
   * copy lacks, that the person didn't remove, are taken in now, before the
   * owner writes the day from the working copy, so none is lost. Removals
   * the folder's copy no longer holds are let go.
   */
  check(day: string, value: Readonly<Fields>): Fields | null {
    const checked = checkDay(day, value, checkMeta);
    const { store } = this.#deps;
    if (!checked || !this.#joined || store.countInDay(day) === 0) {
      // A day this Mac hasn't is taken in whole, after a snapshot.
      return checked;
    }
    try {
      const { sessions, files } = this.#fromFolder(checked);
      store.forgetRemoved(
        day,
        sessions.map((session) => session.id),
      );
      const { added } = store.takeIn(sessions, files);
      if (added > 0) {
        this.#tellPages();
        // Saved again with them, should the owner be deleting the day.
        this.#joined.inStep.changed(KIND, day).catch(() => {
          this.#log('A change to History couldn’t be noted for the folder.');
        });
      }
    } catch {
      // Not taken in now: the day's file is left as it is, as damaged, and
      // tried again at the next comparison.
      this.#log('A day of History couldn’t be compared with the folder.');
      return null;
    }
    return checked;
  }

  async takeIn(day: string, value: Fields, _changed: number): Promise<void> {
    const { sessions, files } = this.#fromFolder(value);
    const { added, removed } = this.#deps.store.takeIn(sessions, files);
    if (removed === 0) return;
    // The file holds History the person removed or cleared: it is saved
    // again without it, or deleted when nothing else is left of its day.
    // Not waited for, as this runs within the owner's own work.
    const joined = this.#joined;
    if (!joined) return;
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

  /** Deletes a day: the sessions the person removed as its last, noted in
   *  the database, and any from before History was cleared. Never one
   *  made since. */
  async remove(day: string): Promise<void> {
    this.#deps.store.removeInDay(day);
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

  async #deleteDays(joined: HistoryJoin, days: readonly string[]) {
    for (const day of days) {
      try {
        await joined.inStep.deleted(KIND, day);
      } catch (error) {
        // Not noted: the day is still cleared from the folder in a moment,
        // and if a stop comes first, the next comparison clears it, as the
        // database keeps when History was cleared.
        if (!(error instanceof DeletionNotNoted)) {
          this.#log('A day of History couldn’t be cleared from the folder.');
        }
      }
      this.#keepIfMadeSince(joined, day);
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
