// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's database, userData/launcher/file-index.db: each file and
// folder listed, by its path, with when it last changed, and an FTS5 table
// of its name and the folders above it to find it by. It is a database of
// its own, apart from launcher.db, so that turning the index off deletes it
// whole and never touches anything else.
//
// Unlike launcher.db it isn't encrypted. It holds only what Spotlight's own
// index holds of the same files, names and paths that any app may list, and
// searching it on disk is its point: sealed, every path would have to be
// decrypted into memory each time the core starts, hundreds of thousands of
// them. Its folder is the person's alone (0700), and so is the file.
//
// The FTS5 table keeps no copy of the text (contentless), only what finds
// it, and runs of three characters (trigram), so that part of a name finds
// it, as with Spotlight. No Electron import, so unit tests can load it.
import { chmod, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import {
  hasShortWords,
  indexQuery,
  indexText,
} from '../../../shared/launcher/fileIndex';
import { openSqlite, useWal } from '../../storage/sqlite';

/** The database's file, in the launcher's folder. */
export const INDEX_FILE = 'file-index.db';

/** Every file the database is made of. */
export const INDEX_PATHS = [
  INDEX_FILE,
  `${INDEX_FILE}-wal`,
  `${INDEX_FILE}-shm`,
  `${INDEX_FILE}-journal`,
] as const;

/** Bumped with each change to the tables. A file of another version is
 *  started afresh: everything in it can be found again by looking. */
const SCHEMA = 1;

/** How many found files are read from the index for one search, best
 *  first: far more than are shown, so that ranking has room. */
export const INDEX_READ = 500;

/** One file or folder as the index keeps it. */
export interface IndexEntry {
  path: string;
  folder: boolean;
  /** When it last changed (ms); null if that couldn't be read. */
  mtime: number | null;
}

/** The two ends of the paths inside a folder: every path that starts with
 *  "folder/" sorts between them, as "0" comes just after "/". */
const inside = (folder: string): [string, string] =>
  folder === '/' ? ['/', '0'] : [`${folder}/`, `${folder}0`];

/** A file's name, and the folder it is in, as they are searched. */
const searchText = (filePath: string) => ({
  name: indexText(path.basename(filePath)),
  dir: indexText(path.dirname(filePath)),
});

function createTables(sql: DatabaseSync): void {
  sql.exec(`
    CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE entry (
      id INTEGER PRIMARY KEY,
      path TEXT NOT NULL UNIQUE,
      folder INTEGER NOT NULL,
      mtime INTEGER,
      seen INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE entry_text USING fts5(
      name, dir,
      content = '', contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    );
    INSERT INTO meta (key, value) VALUES ('schema', '${SCHEMA}');
  `);
}

/** The schema version; 0 for a file with no tables yet, and -1 for one
 *  that isn't the index's own. */
function schemaOf(sql: DatabaseSync): number {
  const meta = sql
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    )
    .get();
  if (!meta) {
    return sql.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get() ? -1 : 0;
  }
  const row = sql
    .prepare("SELECT value FROM meta WHERE key = 'schema'")
    .get() as { value: string } | undefined;
  const version = Number(row?.value);
  return Number.isSafeInteger(version) ? version : -1;
}

/** Deletes the database, every part of it. It must be closed first. */
export async function eraseFileIndex(dir: string): Promise<void> {
  for (const name of INDEX_PATHS) {
    await rm(path.join(dir, name), { force: true });
  }
}

/** The space the database takes on disk, in bytes, every part of it. */
export async function fileIndexBytes(dir: string): Promise<number> {
  let bytes = 0;
  for (const name of INDEX_PATHS) {
    const one = await stat(path.join(dir, name)).catch(() => null);
    if (one) bytes += one.size;
  }
  return bytes;
}

/**
 * Opens the index in `dir`, or makes it. A file it can't read, or of
 * another version, is deleted and made afresh: it holds nothing that can't
 * be found again on disk.
 */
export async function openFileIndex(dir: string): Promise<FileIndexDb> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, INDEX_FILE);
  const tryOpen = () => {
    const sql = openSqlite(file);
    try {
      useWal(sql);
      sql.exec('PRAGMA synchronous = NORMAL;');
      const version = schemaOf(sql);
      if (version === 0) createTables(sql);
      else if (version !== SCHEMA) throw new Error('Another version');
      return sql;
    } catch (error) {
      sql.close();
      throw error;
    }
  };
  let sql: DatabaseSync;
  try {
    sql = tryOpen();
  } catch {
    await eraseFileIndex(dir);
    sql = tryOpen();
  }
  await chmod(file, 0o600).catch(() => {});
  return new FileIndexDb(sql);
}

/**
 * Prepares `text`; a statement that writes reads its numbers as big ones.
 * A write to the search table can leave SQLite's last row number at one of
 * its own, past what a JavaScript number holds, which Node then refuses to
 * hand back.
 */
function writer(sql: DatabaseSync, text: string): StatementSync {
  const one = sql.prepare(text);
  if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) one.setReadBigInts(true);
  return one;
}

export class FileIndexDb {
  private closed = false;
  private readonly statements = new Map<string, StatementSync>();

  constructor(private readonly sql: DatabaseSync) {}

  private prepared(text: string): StatementSync {
    let one = this.statements.get(text);
    if (!one) {
      one = writer(this.sql, text);
      this.statements.set(text, one);
    }
    return one;
  }

  /** Runs `fn` in one transaction: all of it is written, or none. */
  private transaction<T>(fn: () => T): T {
    this.sql.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.sql.exec('COMMIT');
      return result;
    } catch (error) {
      this.sql.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Lists files and folders, or brings those listed up to date, noting
   * that they were seen on look `seen`. A name never changes for a path,
   * so only a new one is added to the search.
   */
  put(entries: readonly IndexEntry[], seen: number): void {
    if (this.closed || entries.length === 0) return;
    const find = this.prepared('SELECT id FROM entry WHERE path = ?');
    const update = this.prepared(
      'UPDATE entry SET folder = ?, mtime = ?, seen = ? WHERE id = ?',
    );
    const insert = this.prepared(
      'INSERT INTO entry (path, folder, mtime, seen) VALUES (?, ?, ?, ?)',
    );
    const text = this.prepared(
      'INSERT INTO entry_text (rowid, name, dir) VALUES (?, ?, ?)',
    );
    this.transaction(() => {
      for (const entry of entries) {
        const folder = entry.folder ? 1 : 0;
        const mtime = entry.mtime === null ? null : Math.round(entry.mtime);
        const known = find.get(entry.path) as { id: number } | undefined;
        if (known) {
          update.run(folder, mtime, seen, known.id);
          continue;
        }
        const { lastInsertRowid } = insert.run(entry.path, folder, mtime, seen);
        const { name, dir } = searchText(entry.path);
        text.run(lastInsertRowid, name, dir);
      }
    });
  }

  /** Whether a path is listed, and as a folder or not. */
  get(filePath: string): IndexEntry | null {
    if (this.closed) return null;
    const row = this.prepared(
      'SELECT path, folder, mtime FROM entry WHERE path = ?',
    ).get(filePath) as
      | { path: string; folder: number; mtime: number | null }
      | undefined;
    return row
      ? { path: row.path, folder: row.folder === 1, mtime: row.mtime }
      : null;
  }

  /** Forgets a path and, if it was a folder, all inside it. */
  removeTree(filePath: string): void {
    if (this.closed) return;
    const [from, to] = inside(filePath);
    this.transaction(() => {
      this.prepared(
        `DELETE FROM entry_text WHERE rowid IN (
           SELECT id FROM entry WHERE path = ? OR (path >= ? AND path < ?))`,
      ).run(filePath, from, to);
      this.prepared(
        'DELETE FROM entry WHERE path = ? OR (path >= ? AND path < ?)',
      ).run(filePath, from, to);
    });
  }

  /** Forgets all listed inside a folder, but not the folder itself: it is
   *  a file now, or a folder never looked into. */
  removeInside(folder: string): void {
    if (this.closed) return;
    const [from, to] = inside(folder);
    this.transaction(() => {
      this.prepared(
        `DELETE FROM entry_text WHERE rowid IN (
           SELECT id FROM entry WHERE path >= ? AND path < ?)`,
      ).run(from, to);
      this.prepared('DELETE FROM entry WHERE path >= ? AND path < ?').run(
        from,
        to,
      );
    });
  }

  /** Notes that all listed inside a folder was seen on look `seen`: one
   *  that couldn't be looked into this time keeps what it had. */
  keepTree(folder: string, seen: number): void {
    if (this.closed) return;
    const [from, to] = inside(folder);
    this.prepared('UPDATE entry SET seen = ? WHERE path >= ? AND path < ?').run(
      seen,
      from,
      to,
    );
  }

  /** Forgets what is inside `root` (or is `root`) and wasn't seen on look
   *  `seen`: it is no longer there, or is now left out. */
  sweep(root: string, seen: number): number {
    if (this.closed) return 0;
    const [from, to] = inside(root);
    const where = '(path = ? OR (path >= ? AND path < ?)) AND seen <> ?';
    return this.transaction(() => {
      this.prepared(
        `DELETE FROM entry_text WHERE rowid IN (SELECT id FROM entry WHERE ${where})`,
      ).run(root, from, to, seen);
      return Number(
        this.prepared(`DELETE FROM entry WHERE ${where}`).run(
          root,
          from,
          to,
          seen,
        ).changes,
      );
    });
  }

  /** Forgets everything outside the folders looked in: one the person
   *  took off the list. */
  keepOnly(roots: readonly string[]): void {
    if (this.closed) return;
    const where = roots.length
      ? roots
          .map(() => 'NOT (path = ? OR (path >= ? AND path < ?))')
          .join(' AND ')
      : '1';
    const params = roots.flatMap((root) => [root, ...inside(root)]);
    this.transaction(() => {
      writer(
        this.sql,
        `DELETE FROM entry_text WHERE rowid IN (SELECT id FROM entry WHERE ${where})`,
      ).run(...params);
      writer(this.sql, `DELETE FROM entry WHERE ${where}`).run(...params);
    });
  }

  /**
   * The files and folders whose name, or the folders above them, have
   * every word typed, best first: at most `limit`, and only inside
   * `within` when it is given. None when no word is long enough to look
   * for.
   */
  search(
    text: string,
    within: string | null,
    limit: number = INDEX_READ,
  ): IndexEntry[] {
    if (this.closed) return [];
    const query = indexQuery(text);
    if (!query) return [];
    const [from, to] = within ? inside(within) : ['', '\u{10FFFF}'];
    // A match in the name counts far more than one in the folders above.
    const rows = this.prepared(
      `SELECT e.path, e.folder, e.mtime
       FROM entry_text JOIN entry e ON e.id = entry_text.rowid
       WHERE entry_text MATCH ? AND e.path >= ? AND e.path < ?
       ORDER BY bm25(entry_text, 8.0, 1.0)
       LIMIT ?`,
    ).all(query.match, from, to, limit * 2) as {
      path: string;
      folder: number;
      mtime: number | null;
    }[];
    const found: IndexEntry[] = [];
    for (const row of rows) {
      if (!hasShortWords(row.path, query.narrow)) continue;
      found.push({
        path: row.path,
        folder: row.folder === 1,
        mtime: row.mtime,
      });
      if (found.length === limit) break;
    }
    return found;
  }

  /** How many files and folders are listed. */
  count(): number {
    if (this.closed) return 0;
    const row = this.prepared('SELECT count(*) AS n FROM entry').get() as {
      n: number;
    };
    return row.n;
  }

  /** Gives the space of what was forgotten back to the disk. */
  compact(): void {
    if (this.closed) return;
    this.sql.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.sql.close();
  }
}
