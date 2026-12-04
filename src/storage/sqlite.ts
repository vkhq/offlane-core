// SPDX-License-Identifier: GPL-3.0-or-later
// Opens the core's SQLite files. Two cores can open one at the same moment:
// two apps starting together each start a core, and both put themselves
// together before one finds the other holding the socket and stops. Setting
// up a file (its journal, its tables) takes a lock for a moment, so the
// second waits for it rather than failing with "database is locked", which
// would stop that core from starting.
//
// Uses Node's own node:sqlite, so there is no native module to rebuild.

import { DatabaseSync } from 'node:sqlite';

/** How long an open, or a write, waits for another process's lock. */
export const SQLITE_BUSY_MS = 5000;

/** SQLite's "busy" and "locked" codes. */
const lockedCodes = new Set([5, 6]);

const isLocked = (error: unknown) =>
  lockedCodes.has((error as { errcode?: unknown } | null)?.errcode as number);

/** Waits `ms` without returning to the event loop: only while a file is
 *  opened, which is done in one go. */
const pause = (ms: number) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** The SQLite file `file`, opened, waiting for another's lock when needed. */
export function openSqlite(file: string): DatabaseSync {
  const db = new DatabaseSync(file);
  try {
    db.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_MS};`);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Puts `db` in write-ahead mode: readers never wait on the writer, and a
 * crash never half-writes. SQLite answers a change of mode at once with
 * "busy" while another process is setting up the same file, without
 * waiting as other statements do, so it is tried again for a while.
 */
export function useWal(db: DatabaseSync): void {
  const until = Date.now() + SQLITE_BUSY_MS;
  for (;;) {
    try {
      db.exec('PRAGMA journal_mode = WAL;');
      return;
    } catch (error) {
      if (!isLocked(error) || Date.now() > until) throw error;
      pause(20);
    }
  }
}
