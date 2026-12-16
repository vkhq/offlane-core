// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's database as it lies on disk: its file's name, which
// carries the layout of its tables, and those tables. Both whoever reads it
// (./reader.ts) and whoever writes it (./writer.ts) know it from here.
// Nothing here writes or deletes a file, and what it opens it opens only
// for reading.
//
// Each folder's path is kept once (`folder`), and each file as its folder's
// id and its name (`entry`). A file's name is searched by runs of three
// characters of its folded name (`entry_text`), and by where it starts
// (`entry_key`); a folder's own name is searched the same way
// (`folder_text`), so that a word naming a folder finds the files inside
// it. The search tables keep no copy of the text (contentless), only what
// finds it.
//
// It isn't encrypted. It holds only what Spotlight's own index holds of the
// same files, names and paths that any app may list, and searching it on
// disk is its point: sealed, every path would have to be decrypted into
// memory each time the core starts. Its folder is the person's alone
// (0700), and so is the file. No Electron import, so unit tests load it.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SQLITE_BUSY_MS } from '../../storage/sqlite';

/** The layout of the tables this Offlane makes and reads. A new layout is
 *  a new file, made beside the old one. */
export const LAYOUT = 2;

/** The database's file, in the launcher's folder. */
export const INDEX_FILE = `file-index-${LAYOUT}.db`;

/** The file an older Offlane kept, of the first layout: the current one is
 *  made from it, as it holds every path. */
export const OLDER_FILE = 'file-index.db';

/** The parts SQLite keeps beside a database. */
const PARTS = ['', '-wal', '-shm', '-journal'] as const;

/** Every file a database is made of. */
export const partsOf = (file: string): string[] =>
  PARTS.map((part) => `${file}${part}`);

/** A file of any layout, the first's included, or one of its parts. */
const ANY_LAYOUT = /^file-index(?:-(\d{1,6}))?\.db(?:-wal|-shm|-journal)?$/;

/**
 * The files of the index found in `dir`, of every layout, with the layout
 * each holds: 1 for the first, which had no number in its name. Read from
 * the folder's list alone; no file is opened.
 */
export async function indexFiles(
  dir: string,
): Promise<{ name: string; layout: number }[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  const found: { name: string; layout: number }[] = [];
  for (const name of names) {
    const match = ANY_LAYOUT.exec(name);
    if (match) found.push({ name, layout: match[1] ? Number(match[1]) : 1 });
  }
  return found;
}

/** Whether a file is there; false for anything that can't be told. */
export async function exists(file: string): Promise<boolean> {
  return (await stat(file).catch(() => null))?.isFile() ?? false;
}

/** The space the current database takes on disk, in bytes, every part of
 *  it. */
export async function indexBytes(dir: string): Promise<number> {
  let bytes = 0;
  for (const name of partsOf(INDEX_FILE)) {
    const one = await stat(path.join(dir, name)).catch(() => null);
    if (one) bytes += one.size;
  }
  return bytes;
}

/** Keys of the `meta` table. */
export const META = {
  /** The layout the file holds. */
  layout: 'layout',
  /** '1' once the file answers in place of an older one: made from it in
   *  full, or there was none to make it from. */
  complete: 'complete',
  /** The id in the older file up to which it has been copied. */
  copiedTo: 'copiedTo',
  /** When the last look through everything ended (ms). None before the
   *  first has. */
  looked: 'looked',
  /** Where a look through everything is (LookState, as JSON). */
  look: 'look',
  /** Folders that couldn't be read on the last whole look. */
  unreadable: 'unreadable',
  /** Where it has got to in macOS's changes (EventsMark, as JSON): saved
   *  only once all it covers is written. */
  events: 'events',
  /** '1' if the last look through everything, or the one under way, had
   *  Full Disk Access and so looked inside the media apps' libraries; '0'
   *  if it didn't. None in an index an older Offlane made, which looked
   *  inside them whatever its access. */
  fullDisk: 'fullDisk',
  /** The Offlane folder whose rules what is listed follows, once all a
   *  change of it needed is written; '' for none. None in an index made
   *  before there was one, which is the same. */
  offlane: 'offlane',
} as const;

/** SQLite's page cache for the index, per connection: small and fixed,
 *  so its memory stays bounded at rest (a negative size is in KiB). */
export const CACHE_PRAGMA = 'PRAGMA cache_size = -8000;';

/** A database opened read-only, with writes refused by SQLite as well:
 *  never made, if it isn't there. */
export function openReadOnly(file: string): DatabaseSync {
  const sql = new DatabaseSync(file, { readOnly: true });
  try {
    sql.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_MS};`);
    sql.exec('PRAGMA query_only = 1;');
    sql.exec(CACHE_PRAGMA);
    return sql;
  } catch (error) {
    sql.close();
    throw error;
  }
}

/** The tables, as a new file is made. */
export const TABLES = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE folder (id INTEGER PRIMARY KEY, path TEXT NOT NULL UNIQUE);
  CREATE TABLE entry (
    id INTEGER PRIMARY KEY,
    parent INTEGER NOT NULL,
    name TEXT NOT NULL,
    key TEXT NOT NULL,
    folder INTEGER NOT NULL,
    mtime INTEGER,
    seen INTEGER NOT NULL,
    UNIQUE (parent, name)
  );
  CREATE INDEX entry_key ON entry(key);
  CREATE INDEX entry_mtime ON entry(mtime);
  CREATE VIRTUAL TABLE entry_text USING fts5(
    key, content = '', contentless_delete = 1,
    tokenize = 'trigram remove_diacritics 1'
  );
  CREATE VIRTUAL TABLE folder_text USING fts5(
    name, content = '', contentless_delete = 1,
    tokenize = 'trigram remove_diacritics 1'
  );
`;

/** The two ends of the paths inside a folder: every path that starts with
 *  "folder/" sorts between them, as "0" comes just after "/". */
export const inside = (folder: string): [string, string] =>
  folder === '/' ? ['/', '0'] : [`${folder}/`, `${folder}0`];
