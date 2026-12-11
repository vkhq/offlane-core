// SPDX-License-Identifier: GPL-3.0-or-later
// Writes the file index (./layout.ts): the one connection that changes it,
// held by whatever keeps it up to date (./indexer.ts). Nothing else opens
// it for writing, makes it or deletes it.
//
// Every write is one transaction: a core stopped at any moment leaves the
// file as it was before the batch, or after it. Files are added or brought
// up to date in place ("upserts"), so reading a folder twice lists nothing
// twice. No Electron import, so unit tests load it.
import { chmod, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { foldName } from '../../../shared/launcher/fileRank';
import { openSqlite, useWal } from '../../storage/sqlite';
import {
  CACHE_PRAGMA,
  INDEX_FILE,
  indexFiles,
  inside,
  LAYOUT,
  META,
  OLDER_FILE,
  partsOf,
  TABLES,
} from './layout';

/** One file or folder as it is listed. */
export interface IndexEntry {
  path: string;
  folder: boolean;
  /** When it last changed (ms); null if that couldn't be read. */
  mtime: number | null;
}

/** The most folder ids kept in memory to save asking the database. */
const FOLDER_IDS = 50_000;

/** Deletes every file of the index in `dir`, of every layout, newer ones
 *  too: the person asked for it all to go. Each must be closed first. */
export async function eraseIndex(dir: string): Promise<void> {
  for (const { name } of await indexFiles(dir)) {
    await rm(path.join(dir, name), { force: true });
  }
}

/** Deletes the file an older Offlane kept, every part of it, once the
 *  current one no longer needs it. A newer layout's file is never
 *  touched here: an older Offlane run again leaves the newer one be. */
export async function eraseOlder(dir: string): Promise<void> {
  for (const name of partsOf(OLDER_FILE)) {
    await rm(path.join(dir, name), { force: true });
  }
}

/** Whether the file has the current layout's tables; false for one with
 *  none yet. Throws for one that isn't the index's own, or another layout. */
function hasTables(sql: DatabaseSync): boolean {
  const meta = sql
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    )
    .get();
  if (!meta) {
    if (sql.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get()) {
      throw new Error('Not the index’s own file');
    }
    return false;
  }
  const row = sql
    .prepare('SELECT value FROM meta WHERE key = ?')
    .get(META.layout) as { value: string } | undefined;
  if (row?.value !== String(LAYOUT)) throw new Error('Another layout');
  return true;
}

/**
 * Opens the current layout's file in `dir` for writing, or makes it. One
 * that can't be read, or isn't the index's own, is deleted and made afresh:
 * it holds nothing that can't be found again on disk. `older` says whether
 * there is an older file it is to be made from: until it is, it doesn't
 * answer in that file's place.
 */
export async function openIndexWriter(
  dir: string,
  older: boolean,
): Promise<IndexWriter> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, INDEX_FILE);
  const tryOpen = () => {
    const sql = openSqlite(file);
    try {
      useWal(sql);
      sql.exec('PRAGMA synchronous = NORMAL;');
      sql.exec(CACHE_PRAGMA);
      if (!hasTables(sql)) {
        sql.exec('BEGIN IMMEDIATE');
        try {
          sql.exec(TABLES);
          const meta = sql.prepare(
            'INSERT INTO meta (key, value) VALUES (?, ?)',
          );
          meta.run(META.layout, String(LAYOUT));
          meta.run(META.complete, older ? '0' : '1');
          sql.exec('COMMIT');
        } catch (error) {
          sql.exec('ROLLBACK');
          throw error;
        }
      }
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
    for (const name of partsOf(INDEX_FILE)) {
      await rm(path.join(dir, name), { force: true });
    }
    sql = tryOpen();
  }
  await chmod(file, 0o600).catch(() => {});
  return new IndexWriter(sql);
}

/**
 * Prepares `text`; a statement that writes reads its numbers as big ones.
 * A write to a search table can leave SQLite's last row number at one of
 * its own, past what a JavaScript number holds, which Node then refuses to
 * hand back.
 */
function prepare(sql: DatabaseSync, text: string): StatementSync {
  const one = sql.prepare(text);
  if (/^\s*(INSERT|UPDATE|DELETE)\b/i.test(text)) one.setReadBigInts(true);
  return one;
}

/** A path's folder and name. */
const split = (filePath: string) => ({
  dir: path.dirname(filePath),
  name: path.basename(filePath),
});

/** Folders within `folder`, or it, as SQL on a folder table's `path`. */
const IN_TREE = '(path = ? OR (path >= ? AND path < ?))';
const treeParams = (folder: string) => [folder, ...inside(folder)];

export class IndexWriter {
  private closed = false;
  private readonly statements = new Map<string, StatementSync>();
  /** Folder ids by path, so that a batch asks the database once each. */
  private readonly folderIds = new Map<string, number>();
  /** The folders looked in: their own names are never searched, as each
   *  holds everything listed. */
  private roots = new Set<string>();
  /** How many files and folders are listed: counted once as it opens,
   *  then kept as they are added and removed. */
  private listed: number;

  constructor(private readonly sql: DatabaseSync) {
    const row = sql.prepare('SELECT count(*) AS n FROM entry').get() as {
      n: number;
    };
    this.listed = row.n;
  }

  private prepared(text: string): StatementSync {
    let one = this.statements.get(text);
    if (!one) {
      one = prepare(this.sql, text);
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
      // What was kept in memory may name rows that were rolled back.
      this.folderIds.clear();
      this.listed = this.countRows();
      throw error;
    }
  }

  private countRows(): number {
    return (
      this.prepared('SELECT count(*) AS n FROM entry').get() as { n: number }
    ).n;
  }

  /** How many files and folders are listed. */
  count(): number {
    return this.listed;
  }

  /** The folders looked in. */
  setRoots(roots: readonly string[]): void {
    this.roots = new Set(roots);
  }

  /** A value kept in `meta`; null when there is none. */
  meta(key: string): string | null {
    if (this.closed) return null;
    const row = this.prepared('SELECT value FROM meta WHERE key = ?').get(
      key,
    ) as { value: string } | undefined;
    return row?.value ?? null;
  }

  /** Keeps a value in `meta`, or takes it out with null. */
  setMeta(key: string, value: string | null): void {
    if (this.closed) return;
    if (value === null) {
      this.prepared('DELETE FROM meta WHERE key = ?').run(key);
    } else {
      this.prepared(
        'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      ).run(key, value);
    }
  }

  /** The id of a folder, made if it isn't listed yet; null with `make`
   *  false for one that isn't. */
  private folderId(folder: string, make: boolean): number | null {
    const known = this.folderIds.get(folder);
    if (known !== undefined) return known;
    const row = this.prepared('SELECT id FROM folder WHERE path = ?').get(
      folder,
    ) as { id: number } | undefined;
    let id = row?.id ?? null;
    if (id === null) {
      if (!make) return null;
      const made = this.prepared('INSERT INTO folder (path) VALUES (?)').run(
        folder,
      );
      id = Number(made.lastInsertRowid);
      // A folder looked in is never found by its own name.
      if (!this.roots.has(folder)) {
        this.prepared(
          'INSERT INTO folder_text (rowid, name) VALUES (?, ?)',
        ).run(id, foldName(path.basename(folder)));
      }
    }
    if (this.folderIds.size >= FOLDER_IDS) this.folderIds.clear();
    this.folderIds.set(folder, id);
    return id;
  }

  /**
   * Lists files and folders, or brings those listed up to date, noting
   * that they were seen on look `seen`: one transaction for them all. A
   * name never changes for a path, so only a new one is added to the
   * search.
   */
  put(entries: readonly IndexEntry[], seen: number): void {
    if (this.closed || entries.length === 0) return;
    const add = this.prepared(
      `INSERT INTO entry (parent, name, key, folder, mtime, seen)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (parent, name) DO NOTHING`,
    );
    const update = this.prepared(
      'UPDATE entry SET folder = ?, mtime = ?, seen = ? WHERE parent = ? AND name = ?',
    );
    const text = this.prepared(
      'INSERT INTO entry_text (rowid, key) VALUES (?, ?)',
    );
    let added = 0;
    this.transaction(() => {
      for (const entry of entries) {
        const { dir, name } = split(entry.path);
        const parent = this.folderId(dir, true) as number;
        const folder = entry.folder ? 1 : 0;
        const mtime = entry.mtime === null ? null : Math.round(entry.mtime);
        const key = foldName(name);
        const made = add.run(parent, name, key, folder, mtime, seen);
        if (Number(made.changes) === 1) {
          text.run(made.lastInsertRowid, key);
          added += 1;
        } else {
          update.run(folder, mtime, seen, parent, name);
        }
      }
    });
    this.listed += added;
  }

  /** Whether a path is listed, and as a folder or not. */
  get(filePath: string): IndexEntry | null {
    if (this.closed) return null;
    const { dir, name } = split(filePath);
    const parent = this.folderId(dir, false);
    if (parent === null) return null;
    const row = this.prepared(
      'SELECT folder, mtime FROM entry WHERE parent = ? AND name = ?',
    ).get(parent, name) as { folder: number; mtime: number | null } | undefined;
    return row
      ? { path: filePath, folder: row.folder === 1, mtime: row.mtime }
      : null;
  }

  /** Forgets the folders matched by `where` (on `folder.path`), and every
   *  file and folder listed in them. Inside a transaction. */
  private dropFolders(where: string, params: readonly string[]): void {
    const ids = `SELECT id FROM folder WHERE ${where}`;
    this.prepared(
      `DELETE FROM entry_text WHERE rowid IN (
         SELECT id FROM entry WHERE parent IN (${ids}))`,
    ).run(...params);
    const gone = this.prepared(
      `DELETE FROM entry WHERE parent IN (${ids})`,
    ).run(...params);
    this.listed -= Number(gone.changes);
    this.prepared(`DELETE FROM folder_text WHERE rowid IN (${ids})`).run(
      ...params,
    );
    this.prepared(`DELETE FROM folder WHERE ${where}`).run(...params);
    this.folderIds.clear();
  }

  /** Forgets one listed file or folder by its folder's id and name. */
  private dropEntry(parent: number, name: string): void {
    this.prepared(
      `DELETE FROM entry_text WHERE rowid IN (
         SELECT id FROM entry WHERE parent = ? AND name = ?)`,
    ).run(parent, name);
    const gone = this.prepared(
      'DELETE FROM entry WHERE parent = ? AND name = ?',
    ).run(parent, name);
    this.listed -= Number(gone.changes);
  }

  /** Forgets a path and, if it was a folder, all inside it. */
  removeTree(filePath: string): void {
    if (this.closed) return;
    this.transaction(() => {
      this.dropFolders(IN_TREE, treeParams(filePath));
      const { dir, name } = split(filePath);
      const parent = this.folderId(dir, false);
      if (parent !== null) this.dropEntry(parent, name);
    });
  }

  /** Forgets all listed inside a folder, but not the folder itself: it is
   *  a file now, or a folder never looked into. */
  removeInside(folder: string): void {
    if (this.closed) return;
    this.transaction(() => this.dropFolders(IN_TREE, treeParams(folder)));
  }

  /** Notes that all listed inside a folder was seen on look `seen`: one
   *  that couldn't be looked into this time keeps what it had. */
  keepTree(folder: string, seen: number): void {
    if (this.closed) return;
    this.prepared(
      `UPDATE entry SET seen = ? WHERE parent IN (
         SELECT id FROM folder WHERE ${IN_TREE})`,
    ).run(seen, ...treeParams(folder));
  }

  /** Forgets what is inside `root` and wasn't seen on look `seen`: it is
   *  no longer there, or is now left out. Folders left with nothing
   *  listed in them go too. What is inside `apart`, folders looked in on
   *  their own though inside `root`, is left to their own looks. */
  sweep(root: string, seen: number, apart: readonly string[] = []): number {
    if (this.closed) return 0;
    const before = this.listed;
    const notApart = apart.map(() => ` AND NOT ${IN_TREE}`).join('');
    const params = [...treeParams(root), ...apart.flatMap(treeParams)];
    this.transaction(() => {
      const stale = `SELECT id FROM entry WHERE seen <> ? AND parent IN (
          SELECT id FROM folder WHERE ${IN_TREE}${notApart})`;
      this.prepared(`DELETE FROM entry_text WHERE rowid IN (${stale})`).run(
        seen,
        ...params,
      );
      const gone = this.prepared(
        `DELETE FROM entry WHERE id IN (${stale})`,
      ).run(seen, ...params);
      this.listed -= Number(gone.changes);
      const empty = `SELECT id FROM folder f WHERE (path >= ? AND path < ?)${notApart}
          AND NOT EXISTS (SELECT 1 FROM entry e WHERE e.parent = f.id)`;
      const below = [...inside(root), ...apart.flatMap(treeParams)];
      this.prepared(`DELETE FROM folder_text WHERE rowid IN (${empty})`).run(
        ...below,
      );
      this.prepared(`DELETE FROM folder WHERE id IN (${empty})`).run(...below);
      this.folderIds.clear();
    });
    return before - this.listed;
  }

  /** Forgets everything outside the folders looked in: one the person
   *  took off the list. */
  keepOnly(roots: readonly string[]): void {
    if (this.closed) return;
    const where = roots.length
      ? roots.map(() => `NOT ${IN_TREE}`).join(' AND ')
      : '1';
    const params = roots.flatMap(treeParams);
    // One statement for each number of folders: there are few.
    this.transaction(() => this.dropFolders(where, params));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.folderIds.clear();
    this.sql.close();
  }
}
