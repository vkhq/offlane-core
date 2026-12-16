// SPDX-License-Identifier: GPL-3.0-or-later
// What a part that keeps things needs to join the Offlane folder through
// the one mechanism that keeps it in step (./inStep.ts): how it tells of a
// change or a deletion, how it counts its changes in the launcher's
// database, and a list for a kind that has no search list of its own. The
// folder is still written by its one owner only (./saver.ts).
//
// No Electron import: everything is passed in, so tests run under Node.
import type { DatabaseSync } from 'node:sqlite';

import type { Kind } from '../../shared/folder/kinds';
import type { SearchList } from './inStep';
import { DeletionNotNoted } from './saver';

/** What a part tells as the person changes or deletes one of its things:
 *  the folder's in-step mechanism, once a folder is in use. */
export interface FolderTold {
  /** An item changed in the working copy. */
  changed(kind: Kind, id: string): Promise<void>;
  /** The person deleted an item: it is noted on this Mac, then taken out
   *  of its list, the working copy and the folder, in that order. */
  deleted(kind: Kind, id: string): Promise<void>;
  /** Deletions about to be made together, noted before the change that
   *  makes them; each is then finished with `deleted`. */
  deleting(kind: Kind, ids: readonly string[]): Promise<void>;
  /** Deletions noted with `deleting` that weren't made after all. */
  notDeleted(kind: Kind, ids: readonly string[]): Promise<void>;
}

/** Tells of a change, without waiting: a failure is the folder's, never
 *  the change's, which is made already. */
export function tellChanged(
  told: FolderTold | null,
  kind: Kind,
  ids: Iterable<string>,
): void {
  if (!told) return;
  for (const id of ids) {
    told.changed(kind, id).catch(() => {
      // The next comparison finds whatever wasn't saved.
    });
  }
}

/**
 * Deletes one item as the person asked: through the folder, which notes it
 * before the working copy loses it, so a stop at any moment can't bring it
 * back from there; then `direct` is run all the same, as the folder does
 * nothing for a kind it isn't keeping, and deleting what is gone already is
 * no matter. Gives what the person should be told where the deletion
 * couldn't be noted, which is still made.
 */
export async function deleteThrough(
  told: FolderTold | null,
  kind: Kind,
  id: string,
  direct: () => Promise<void> | void,
): Promise<string | null> {
  let note: string | null = null;
  if (told) {
    try {
      await told.deleted(kind, id);
    } catch (error) {
      if (!(error instanceof DeletionNotNoted)) throw error;
      note = error.message;
    }
  }
  await direct();
  return note;
}

// ---- Counting changes in the launcher's database

/** The key in the database's own table of a kind's count of changes. The
 *  table holds a key and a value, so this adds no column, and an older
 *  Offlane passes the row by. */
const countKey = (kind: Kind) => `folder-changes:${kind}`;

/** Raises a kind's count of changes by one: called in the same transaction
 *  as the change, so the two are written together or not at all. */
export function countChange(sql: DatabaseSync, kind: Kind): void {
  sql
    .prepare(
      `INSERT INTO meta (key, value) VALUES (?, '1')
       ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`,
    )
    .run(countKey(kind));
}

/** A kind's count of changes; 0 where none was counted yet. */
export function changeCount(sql: DatabaseSync, kind: Kind): number {
  const row = sql
    .prepare('SELECT value FROM meta WHERE key = ?')
    .get(countKey(kind)) as { value: string } | undefined;
  const count = Number(row?.value ?? 0);
  return Number.isSafeInteger(count) && count >= 0 ? count : 0;
}

// ---- A list for a kind that has none of its own

/**
 * The ids a kind's working copy has, for a kind that shows nothing in
 * search of its own (Pad's pictures), or whose own list is its working
 * copy in memory (recipes, rules, signatures): made from the working copy
 * as the mechanism asks, so Check Folder finds it whole.
 */
export class WorkingIds implements SearchList {
  #ids = new Set<string>();

  constructor(
    private readonly working: {
      list(): Promise<readonly string[]>;
      has(id: string): Promise<boolean>;
      /** Told as items are put in place, all of them for null: one taken
       *  in shows then, with the rest taken in, never before. */
      shown?(ids: ReadonlySet<string> | null): void;
    },
  ) {}

  async prepare(ids: ReadonlySet<string> | null): Promise<() => void> {
    const { working } = this;
    if (ids === null) {
      const all = new Set(await working.list());
      return () => {
        this.#ids = all;
        working.shown?.(null);
      };
    }
    const here = new Map<string, boolean>();
    for (const id of ids) here.set(id, await working.has(id));
    return () => {
      for (const [id, has] of here) {
        if (has) this.#ids.add(id);
        else this.#ids.delete(id);
      }
      working.shown?.(ids);
    };
  }

  drop(id: string): void {
    this.#ids.delete(id);
  }

  ids(): ReadonlySet<string> {
    return this.#ids;
  }
}
