// SPDX-License-Identifier: GPL-3.0-or-later
// Reads the file index for the files view, and never writes it: the
// database is opened read-only, with writes refused by SQLite as well, so
// that whatever keeps it up to date (./indexer.ts) is its one writer. In
// write-ahead mode a reader never waits for the writer.
//
// What answers is the current layout's file (./layout.ts) once it is whole;
// while it is still being made from the file an older Offlane kept, that
// older file answers instead. Neither is ever made here: with no file,
// there is nothing to read. No Electron import, so unit tests load it.
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import {
  CANDIDATE_CAP,
  type FileCandidate,
  foldName,
  ftsQuery,
  longWords,
  queryWords,
} from '../../../shared/launcher/fileRank';
import { INDEX_FILE, inside, META, OLDER_FILE, openReadOnly } from './layout';

/** How many names that start with what was typed are read. */
const STARTS_READ = 500;
/** How many folders a word may name before it is no use for narrowing. */
const FOLDERS_READ = 100;

/** What a search of the index found: at most CANDIDATE_CAP candidates,
 *  unranked, and whether there were more. */
export interface IndexFound {
  found: FileCandidate[];
  capped: boolean;
}

/** The index, open for reading. */
export interface IndexReading {
  /** Which file answers: the current layout's, or an older Offlane's. */
  readonly answers: 'current' | 'older';
  /** The files and folders that may match what was typed, only inside
   *  `within` when it is given. Ranking is left to the caller. */
  search(text: string, within: string | null): IndexFound;
  /** The newest files, never a folder, newest first. */
  newest(limit: number, within: string | null): FileCandidate[];
  close(): void;
}

const joinPath = (dir: string, name: string) =>
  dir === '/' ? `/${name}` : `${dir}/${name}`;

/** A folder's path and the two ends of those inside it, for a range. */
const withinParams = (within: string) => [within, ...inside(within)];

class Statements {
  private readonly made = new Map<string, StatementSync>();
  constructor(private readonly sql: DatabaseSync) {}
  get(text: string): StatementSync {
    let one = this.made.get(text);
    if (!one) {
      one = this.sql.prepare(text);
      this.made.set(text, one);
    }
    return one;
  }
  clear(): void {
    this.made.clear();
  }
}

type Row = {
  id: number;
  name: string;
  key: string;
  folder: number;
  mtime: number | null;
  dir: string;
};

const candidateOf = (row: Row): FileCandidate => ({
  path: joinPath(row.dir, row.name),
  name: row.name,
  key: row.key,
  dir: row.dir,
  folder: row.folder === 1,
  mtime: row.mtime,
});

/** The current layout: folders and names. */
class CurrentReader implements IndexReading {
  readonly answers = 'current' as const;
  private readonly statements: Statements;
  private closed = false;

  constructor(private readonly sql: DatabaseSync) {
    this.statements = new Statements(sql);
  }

  search(text: string, within: string | null): IndexFound {
    if (this.closed) return { found: [], capped: false };
    const words = queryWords(text);
    if (words.length === 0) return { found: [], capped: false };
    const phrase = words.join(' ');
    const ids = new Set<number>();
    const add = (rows: unknown[]) => {
      for (const row of rows as { id: number }[]) ids.add(row.id);
    };
    const join = within ? 'JOIN folder p ON p.id = e.parent' : '';
    const where = within
      ? 'AND (p.path = ? OR (p.path >= ? AND p.path < ?))'
      : '';
    const range = within ? withinParams(within) : [];

    // Names that start with what was typed: a range on the folded name.
    add(
      this.statements
        .get(
          `SELECT e.id FROM entry e ${join}
           WHERE e.key >= ? AND e.key < ? ${where}
           ORDER BY e.key LIMIT ${STARTS_READ}`,
        )
        .all(phrase, `${phrase}\u{10FFFF}`, ...range),
    );

    // Names with every long word somewhere in them, ids only, capped.
    const long = longWords(words);
    let capped = false;
    const match = ftsQuery(long);
    if (match) {
      const rows = this.statements
        .get(
          `SELECT e.id FROM entry_text
           JOIN entry e ON e.id = entry_text.rowid ${join}
           WHERE entry_text MATCH ? ${where}
           LIMIT ?`,
        )
        .all(match, ...range, CANDIDATE_CAP + 1);
      if (rows.length > CANDIDATE_CAP) capped = true;
      add(rows.slice(0, CANDIDATE_CAP));
    }

    // A word that names a folder ("offlane plan", with a folder called
    // Offlane) finds what is inside it whose name has the other words.
    if (words.length > 1) {
      for (const word of long) {
        const budget = CANDIDATE_CAP - ids.size;
        if (budget <= 0) {
          capped = true;
          break;
        }
        const folders = this.statements
          .get(
            `SELECT rowid AS id FROM folder_text WHERE folder_text MATCH ?
             LIMIT ${FOLDERS_READ}`,
          )
          .all(ftsQuery([word])) as { id: number }[];
        if (folders.length === 0) continue;
        const named = JSON.stringify(folders.map((one) => one.id));
        const under = `EXISTS (
            SELECT 1 FROM folder f
            WHERE f.id IN (SELECT value FROM json_each(?))
              AND (q.path = f.path OR (q.path >= f.path || '/' AND q.path < f.path || '0')))`;
        const rest = ftsQuery(long.filter((one) => one !== word));
        const rows = rest
          ? this.statements
              .get(
                `SELECT e.id FROM entry_text
                 JOIN entry e ON e.id = entry_text.rowid
                 JOIN folder q ON q.id = e.parent ${join}
                 WHERE entry_text MATCH ? AND ${under} ${where}
                 LIMIT ?`,
              )
              .all(rest, named, ...range, budget + 1)
          : this.statements
              .get(
                `SELECT e.id FROM entry e
                 JOIN folder q ON q.id = e.parent ${join}
                 WHERE ${under} ${where}
                 LIMIT ?`,
              )
              .all(named, ...range, budget + 1);
        if (rows.length > budget) capped = true;
        add(rows.slice(0, budget));
      }
    }
    return { found: this.details([...ids]), capped };
  }

  /** What ranking needs of each found, by id. */
  private details(ids: number[]): FileCandidate[] {
    if (ids.length === 0) return [];
    const rows = this.statements
      .get(
        `SELECT e.id, e.name, e.key, e.folder, e.mtime, p.path AS dir
         FROM entry e JOIN folder p ON p.id = e.parent
         WHERE e.id IN (SELECT value FROM json_each(?))`,
      )
      .all(JSON.stringify(ids)) as Row[];
    return rows.map(candidateOf);
  }

  newest(limit: number, within: string | null): FileCandidate[] {
    if (this.closed || limit <= 0) return [];
    const where = within
      ? 'AND (p.path = ? OR (p.path >= ? AND p.path < ?))'
      : '';
    const rows = this.statements
      .get(
        `SELECT e.id, e.name, e.key, e.folder, e.mtime, p.path AS dir
         FROM entry e JOIN folder p ON p.id = e.parent
         WHERE e.folder = 0 AND e.mtime IS NOT NULL ${where}
         ORDER BY e.mtime DESC LIMIT ?`,
      )
      .all(...(within ? withinParams(within) : []), limit) as Row[];
    return rows.map(candidateOf);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.sql.close();
  }
}

/**
 * The first layout, as an older Offlane kept it: whole paths, searched by
 * their name and folders together. It answers only while the current file
 * is being made from it, a few seconds, so it is read as it is, with no
 * search for names that start with what was typed.
 */
class OlderReader implements IndexReading {
  readonly answers = 'older' as const;
  private readonly statements: Statements;
  private closed = false;

  constructor(private readonly sql: DatabaseSync) {
    this.statements = new Statements(sql);
    // Only a file of that layout is read.
    const row = sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string } | undefined;
    if (row?.value !== '1') throw new Error('Not the first layout');
  }

  private rows(rows: unknown[]): FileCandidate[] {
    return (
      rows as { path: string; folder: number; mtime: number | null }[]
    ).map((row) => {
      const name = path.basename(row.path);
      return {
        path: row.path,
        name,
        key: foldName(name),
        dir: path.dirname(row.path),
        folder: row.folder === 1,
        mtime: row.mtime,
      };
    });
  }

  search(text: string, within: string | null): IndexFound {
    if (this.closed) return { found: [], capped: false };
    const match = ftsQuery(longWords(queryWords(text)));
    if (!match) return { found: [], capped: false };
    const [from, to] = within ? inside(within) : ['', '\u{10FFFF}'];
    const rows = this.statements
      .get(
        `SELECT e.path, e.folder, e.mtime
         FROM entry_text JOIN entry e ON e.id = entry_text.rowid
         WHERE entry_text MATCH ? AND e.path >= ? AND e.path < ?
         LIMIT ?`,
      )
      .all(match, from, to, CANDIDATE_CAP + 1);
    return {
      found: this.rows(rows.slice(0, CANDIDATE_CAP)),
      capped: rows.length > CANDIDATE_CAP,
    };
  }

  newest(limit: number, within: string | null): FileCandidate[] {
    if (this.closed || limit <= 0) return [];
    const [from, to] = within ? inside(within) : ['', '\u{10FFFF}'];
    return this.rows(
      this.statements
        .get(
          `SELECT path, folder, mtime FROM entry
           WHERE folder = 0 AND mtime IS NOT NULL AND path >= ? AND path < ?
           ORDER BY mtime DESC LIMIT ?`,
        )
        .all(from, to, limit),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.statements.clear();
    this.sql.close();
  }
}

/** Whether the current file is whole: made in full from an older one, or
 *  made with none to make it from. */
function isComplete(sql: DatabaseSync): boolean {
  const row = sql
    .prepare('SELECT value FROM meta WHERE key = ?')
    .get(META.complete) as { value: string } | undefined;
  return row?.value === '1';
}

/**
 * The index in `dir`, open for reading: the current file once it is whole,
 * or while there is no older one; else the older one. Null when there is
 * neither, or none can be read. Nothing is made or changed.
 */
export function openIndexReader(dir: string): IndexReading | null {
  const current = path.join(dir, INDEX_FILE);
  const older = path.join(dir, OLDER_FILE);
  const hasOlder = existsSync(older);
  if (existsSync(current)) {
    let sql: DatabaseSync | null = null;
    try {
      sql = openReadOnly(current);
      if (!hasOlder || isComplete(sql)) return new CurrentReader(sql);
      sql.close();
      sql = null;
    } catch (error) {
      sql?.close();
      // Not made yet, half made, or not the index's own: the older file,
      // if there is one, still answers.
      if (!hasOlder) {
        console.warn('[launcher] The file index couldn’t be read:', error);
        return null;
      }
    }
  }
  if (!hasOlder) return null;
  let sql: DatabaseSync | null = null;
  try {
    sql = openReadOnly(older);
    return new OlderReader(sql);
  } catch {
    sql?.close();
    return null;
  }
}
