// SPDX-License-Identifier: GPL-3.0-or-later
// Makes the current layout's file from the one an older Offlane kept, which
// holds every path it listed, so that an update never leaves the files view
// empty or looks through the whole home folder again to fill it. The older
// file is only read here, and keeps answering searches until the new one is
// whole; it is deleted by whoever called this, once that is so.
//
// It goes in batches, each one transaction, and notes after each how far it
// has copied, so that a core stopped part way carries on from there. A
// batch copied twice lists nothing twice. No Electron import, so unit tests
// load it.
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import { openReadOnly, META, OLDER_FILE } from './layout';
import type { IndexEntry, IndexWriter } from './writer';

/** How many paths are copied in one transaction. */
const COPY_BATCH = 1000;

export interface ConvertDeps {
  writer: IndexWriter;
  /** Whether to stop: the index turned off or deleted, or the core
   *  stopping. */
  stopped: () => boolean;
  /** Waits a moment between batches, so the core keeps answering. */
  breathe: () => Promise<void>;
  /** After each batch, how many have been copied. */
  copied?: (count: number) => void;
}

/**
 * Copies what the older file in `dir` lists into the current one, marking
 * it seen on look 0, so that the next look through everything forgets
 * what is no longer there. 'done' once all is copied and the current file
 * answers in its place; 'stopped' if told to stop first; 'unreadable' for
 * an older file that can't be read, which is then of no use.
 */
export async function convertOlder(
  dir: string,
  deps: ConvertDeps,
): Promise<'done' | 'stopped' | 'unreadable'> {
  const { writer } = deps;
  let older: DatabaseSync;
  try {
    older = openReadOnly(path.join(dir, OLDER_FILE));
    const schema = older
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string } | undefined;
    if (schema?.value !== '1') {
      older.close();
      return 'unreadable';
    }
  } catch {
    return 'unreadable';
  }
  try {
    type Row = {
      id: number;
      path: string;
      folder: number;
      mtime: number | null;
    };
    /** The next batch of the older file; null if it can't be read. A
     *  failure to write the current file is not caught here: it is said
     *  as one. */
    const read = (after: number): Row[] | null => {
      try {
        return older
          .prepare(
            'SELECT id, path, folder, mtime FROM entry WHERE id > ? ORDER BY id LIMIT ?',
          )
          .all(after, COPY_BATCH) as Row[];
      } catch (error) {
        console.warn(
          '[launcher] The older file index couldn’t be read:',
          error,
        );
        return null;
      }
    };
    let from = Number(writer.meta(META.copiedTo) ?? 0);
    if (!Number.isSafeInteger(from) || from < 0) from = 0;
    let count = 0;
    for (;;) {
      if (deps.stopped()) return 'stopped';
      const rows = read(from);
      if (rows === null) return 'unreadable';
      if (rows.length === 0) break;
      const entries: IndexEntry[] = [];
      for (const row of rows) {
        // Only what a path can be: absolute, and nothing odd in it.
        if (
          typeof row.path !== 'string' ||
          !row.path.startsWith('/') ||
          row.path.includes('\0')
        ) {
          continue;
        }
        entries.push({
          path: row.path,
          folder: row.folder === 1,
          mtime: typeof row.mtime === 'number' ? row.mtime : null,
        });
      }
      writer.put(entries, 0);
      from = rows[rows.length - 1].id;
      // Noted after the batch is written, never before: a stop in between
      // copies the batch again, which lists nothing twice.
      writer.setMeta(META.copiedTo, String(from));
      count += rows.length;
      deps.copied?.(count);
      await deps.breathe();
    }
    if (deps.stopped()) return 'stopped';
    writer.setMeta(META.complete, '1');
    writer.setMeta(META.copiedTo, null);
    return 'done';
  } finally {
    older.close();
  }
}
