// The launcher's own database, userData/launcher/launcher.db, for what it
// keeps that is private: what was copied (clipboard history), the person's
// snippets, Pad pages and recipes, the text read from their screenshots and
// what Speak to Type heard them say. Content is encrypted before it is written,
// and only metadata (times, kinds, sizes, pin flags, the app's name,
// counts) is plain, so the file says nothing of what was copied, saved or
// said. A snippet's name and keyword are sealed too, as they say as much as
// its text.
//
// Two keys are made at random the first time: one encrypts content
// (AES-256-GCM), the other gives each item a keyed hash (HMAC-SHA256) to find
// the same copy again. A bare SHA-256 would not do: a short copy could be
// guessed from it by trying every likely one. Both keys are kept in the
// database itself, wrapped by the sealer passed in, which in the app is
// Electron's safeStorage and so a key in the macOS Keychain. Without that key
// nothing here can be read.
//
// Searching encrypted text needs it decrypted, so a search index is built in
// memory (openSearchIndex) and never written to disk.
//
// Uses Node's own node:sqlite, as the History database does. No Electron
// import, so unit tests can load it.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { openSqlite, useWal } from '../storage/sqlite';
import { isAsideOf } from '../storage/kept';

/** Wraps and unwraps the database's keys. In the app, safeStorage. */
export interface KeySealer {
  encrypt(text: string): Promise<Buffer>;
  decrypt(data: Buffer): Promise<string>;
}

/** The database's file, in the launcher's folder. */
export const DB_FILE = 'launcher.db';
/** And the folder of the large items it refers to (images). */
export const BLOBS_DIR = 'blobs';
/** And Pad's pictures, apart from those: clipboard history deletes every
 *  blob it doesn't know, so no other feature's files may be among them. */
export const PAD_DIR = 'pad';
/** And the apps last shelved, sealed with the same key, in a file of their
 *  own that only the shelf writes; it goes with the database, as nothing
 *  could read it without its key. */
export const SHELF_FILE = 'shelf';
/** And where the files in the Top-Edge Tray are, sealed the same way, as
 *  their names say what the person was working on; only the tray writes
 *  it. */
export const EDGE_TRAY_FILE = 'edge-tray';
/** And the folder rules, what they have seen and done, sealed the same way,
 *  as their folders and the files they ran on say what the person works
 *  on; only the rules write it. */
export const FOLDER_RULES_FILE = 'folder-rules';
/** And the words of recordings Search Recordings finds, sealed the same
 *  way, a file to each; only its index writes them. */
export const RECORDING_WORDS_DIR = 'recording-words';
/** And the projects, sealed the same way, as their files, links and
 *  windows say what the person works on; only their store writes it. */
export const PROJECTS_FILE = 'projects';

/** Every file the database is made of, as names in the launcher's folder:
 *  SQLite keeps a write-ahead log and an index of it beside the file. */
export const DB_PATHS = [
  DB_FILE,
  `${DB_FILE}-wal`,
  `${DB_FILE}-shm`,
  `${DB_FILE}-journal`,
  BLOBS_DIR,
  PAD_DIR,
  SHELF_FILE,
  `${SHELF_FILE}.tmp`,
  EDGE_TRAY_FILE,
  `${EDGE_TRAY_FILE}.tmp`,
  FOLDER_RULES_FILE,
  `${FOLDER_RULES_FILE}.tmp`,
  RECORDING_WORDS_DIR,
  PROJECTS_FILE,
  `${PROJECTS_FILE}.tmp`,
] as const;

/** Bumped with each change to the tables. */
const SCHEMA = 9;

/** How sealed data starts, so a later format can be told apart. */
const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** A blob's name: random, so it gives nothing of its content away. */
const BLOB_NAME = /^[0-9a-f-]{36}$/;
/** A file in the blobs folder: a blob, or one half-written. */
const BLOB_FILE = /^[0-9a-f-]{36}(\.tmp)?$/;

/** Why the database couldn't be opened. Nothing was changed on disk. */
export type DbProblem =
  /** Its keys couldn't be unwrapped: the Keychain item is gone or refused. */
  | 'keys'
  /** It isn't a database SQLite can read. */
  | 'file'
  /** A newer Offlane wrote it. */
  | 'newer';

export type DbOpening =
  | { ok: true; db: LauncherDb }
  | { ok: false; problem: DbProblem; message: string };

const MESSAGES: Record<DbProblem, string> = {
  keys: 'Clipboard history and snippets are encrypted with a key in your Keychain, and that key couldn’t be read. It may have been deleted or reset.',
  file: 'The database of clipboard history and snippets couldn’t be read. It may be damaged.',
  newer:
    'Clipboard history and snippets were saved by a newer version of Offlane, and this one can’t read them.',
};

/**
 * Opens the database in `dir`, or makes it. Never throws, and never changes
 * a database it can't read: it says why instead, so the person can choose to
 * reset it (eraseLauncherDb).
 */
export async function openLauncherDb(
  dir: string,
  sealer: KeySealer,
): Promise<DbOpening> {
  const failed = (problem: DbProblem): DbOpening => ({
    ok: false,
    problem,
    message: MESSAGES[problem],
  });
  let sql: DatabaseSync | null = null;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    sql = openSqlite(path.join(dir, DB_FILE));
    // Readers never wait on the writer, and a crash never half-writes.
    // Deleted rows are overwritten, not just let go of.
    useWal(sql);
    sql.exec(`
      PRAGMA synchronous = NORMAL;
      PRAGMA secure_delete = ON;
    `);
    const version = schemaOf(sql);
    if (version > SCHEMA) {
      sql.close();
      return failed('newer');
    }
    if (version === 0) createTables(sql);
    else if (version < SCHEMA) migrate(sql, version);
  } catch (error) {
    console.error('[launcher] The database couldn’t be opened:', error);
    sql?.close();
    return failed('file');
  }
  const keys = await unwrapKeys(sql, sealer);
  if (!keys) {
    sql.close();
    return failed('keys');
  }
  return { ok: true, db: new LauncherDb(sql, dir, keys) };
}

/** Deletes the database and its blobs. It must be closed first. Copies of
 *  its sealed files set aside as they couldn't be read go too: nothing
 *  could read them without its key. */
export async function eraseLauncherDb(dir: string): Promise<void> {
  for (const name of DB_PATHS) {
    await rm(path.join(dir, name), { recursive: true, force: true });
  }
  const sealed = [SHELF_FILE, EDGE_TRAY_FILE, FOLDER_RULES_FILE, PROJECTS_FILE];
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (sealed.some((base) => isAsideOf(name, base))) {
      await rm(path.join(dir, name), { force: true });
    }
  }
}

/** The schema version, or 0 for a database with no tables yet. */
function schemaOf(sql: DatabaseSync): number {
  const table = sql
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
    )
    .get();
  if (!table) {
    // Tables other than ours: not a database of ours, so it isn't touched.
    const other = sql.prepare('SELECT 1 FROM sqlite_master LIMIT 1').get();
    if (other) throw new Error('Not the launcher’s database');
    return 0;
  }
  const row = sql
    .prepare("SELECT value FROM meta WHERE key = 'schema'")
    .get() as { value: string } | undefined;
  const version = Number(row?.value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new Error('The database has no schema version');
  }
  return version;
}

function createTables(sql: DatabaseSync): void {
  inTransaction(sql, () =>
    sql.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      ${CLIP_TABLE}
      ${SNIPPET_TABLE}
      ${SNIPPET_EXTRAS}
      ${SCREENSHOT_TABLE}
      ${PAD_TABLES}
      ${SPEECH_TABLES}
      ${RECIPE_TABLE}
      INSERT INTO meta (key, value) VALUES ('schema', '${SCHEMA}');
    `),
  );
}

/**
 * What was copied. Only body is content, and it is sealed: text as itself,
 * an image as its thumbnail, with the image itself in a blob. The text read
 * from an image is sealed too (text), and how far reading it has got is
 * plain (text_state, text_tries, text_retry_at, text_engine); text_state is
 * NULL for what has no text to be read. Exported for clipboard history kept
 * in memory only, which makes the same table there.
 */
export const CLIP_TABLE = `
  CREATE TABLE clip (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,
    created INTEGER NOT NULL,
    last_used INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    size INTEGER NOT NULL,
    width INTEGER,
    height INTEGER,
    hash TEXT NOT NULL UNIQUE,
    body BLOB NOT NULL,
    blob TEXT,
    source_app TEXT,
    text BLOB,
    text_state TEXT,
    text_tries INTEGER NOT NULL DEFAULT 0,
    text_retry_at INTEGER NOT NULL DEFAULT 0,
    text_engine TEXT
  );
  CREATE INDEX clip_by_use ON clip (pinned, last_used DESC);`;

/**
 * Saved text to insert. Its name, keyword and text are sealed; a keyword is
 * kept unique by its keyed hash (keyword_mac), of the form it is matched by,
 * so that uniqueness can be checked without it being plain. Its id is random.
 */
const SNIPPET_TABLE = `
  CREATE TABLE snippet (
    id TEXT PRIMARY KEY,
    name BLOB NOT NULL,
    keyword BLOB,
    keyword_mac TEXT UNIQUE,
    body BLOB NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );`;

/**
 * What snippets gained later: their tags, sealed as a JSON list, and how
 * their text is read ('markdown' for formatted; plain if null), which says
 * nothing of what they hold.
 */
const SNIPPET_EXTRAS = `
  ALTER TABLE snippet ADD COLUMN tags BLOB;
  ALTER TABLE snippet ADD COLUMN format TEXT;`;

/**
 * Screenshots and screen recordings found on this Mac. A capture's path and
 * the text read from it are sealed; its path is kept unique by its keyed
 * hash (path_mac). What is plain says only that there is a capture, of what
 * kind, how large and from when, and how far reading its text has got.
 */
const SCREENSHOT_TABLE = `
  CREATE TABLE screenshot (
    id INTEGER PRIMARY KEY,
    path BLOB NOT NULL,
    path_mac TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    created INTEGER NOT NULL,
    modified INTEGER NOT NULL,
    size INTEGER NOT NULL,
    state TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    retry_at INTEGER NOT NULL DEFAULT 0,
    engine TEXT,
    body BLOB
  );
  CREATE INDEX screenshot_by_date ON screenshot (created DESC, id DESC);
  CREATE INDEX screenshot_queue ON screenshot (state, retry_at);`;

/**
 * Pad's pages and their pictures. A page's title and text are sealed; what
 * is plain says only that there is a page, when it was made and changed,
 * whether it is pinned, and when it went in the bin. A picture is sealed in
 * a file of its own in PAD_DIR, named by its random id; its row says whose
 * it is, its kind and size, and since when its page's text hasn't shown it.
 */
const PAD_TABLES = `
  CREATE TABLE pad_page (
    id TEXT PRIMARY KEY,
    title BLOB NOT NULL,
    body BLOB NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    pinned INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER
  );
  CREATE TABLE pad_picture (
    id TEXT PRIMARY KEY,
    page TEXT NOT NULL,
    type TEXT NOT NULL,
    size INTEGER NOT NULL,
    created INTEGER NOT NULL,
    unused INTEGER
  );
  CREATE INDEX pad_picture_by_page ON pad_picture (page);`;

/**
 * What Speak to Type typed, and how much was spoken each day. What was said
 * is sealed whole, with the app it went to and the engine that wrote it;
 * what is plain says only that something was said, when, for how long and
 * in how many words. A day's counts are plain, as they say nothing of what
 * was said, and are kept apart so that the history can be turned off while
 * they go on.
 */
const SPEECH_TABLES = `
  CREATE TABLE speech (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    ms INTEGER NOT NULL,
    words INTEGER NOT NULL,
    body BLOB NOT NULL
  );
  CREATE TABLE speech_day (
    day INTEGER PRIMARY KEY,
    words INTEGER NOT NULL,
    goes INTEGER NOT NULL,
    ms INTEGER NOT NULL
  );`;

/**
 * Recipes: steps saved to be run again. A recipe is sealed whole, as its
 * name, tools and folder say what the person works on; what is plain says
 * only that there is one, when it was made and changed, and how often it
 * was run. Its id is random.
 */
const RECIPE_TABLE = `
  CREATE TABLE recipe (
    id TEXT PRIMARY KEY,
    body BLOB NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    used INTEGER NOT NULL DEFAULT 0
  );`;

/** Brings a database of an older version up to this one, keeping all it
 *  holds, in one transaction: all of it is done, or none. */
function migrate(sql: DatabaseSync, version: number): void {
  inTransaction(sql, () => {
    // Version 2: the app each was copied in, by name.
    if (version < 2) sql.exec('ALTER TABLE clip ADD COLUMN source_app TEXT;');
    // Version 3: snippets.
    if (version < 3) sql.exec(SNIPPET_TABLE);
    // Version 4: screenshots and the text read from them.
    if (version < 4) sql.exec(SCREENSHOT_TABLE);
    // Version 5: the text read from copied pictures. Those kept already
    // wait to be read.
    if (version < 5) {
      sql.exec(`
        ALTER TABLE clip ADD COLUMN text BLOB;
        ALTER TABLE clip ADD COLUMN text_state TEXT;
        ALTER TABLE clip ADD COLUMN text_tries INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE clip ADD COLUMN text_retry_at INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE clip ADD COLUMN text_engine TEXT;
        UPDATE clip SET text_state = 'waiting' WHERE kind = 'image';
      `);
    }
    // Version 6: Pad.
    if (version < 6) sql.exec(PAD_TABLES);
    // Version 7: snippets' tags and format.
    if (version < 7) sql.exec(SNIPPET_EXTRAS);
    // Version 8: Speak to Type's history and statistics.
    if (version < 8) sql.exec(SPEECH_TABLES);
    // Version 9: recipes.
    if (version < 9) sql.exec(RECIPE_TABLE);
    sql
      .prepare("UPDATE meta SET value = ? WHERE key = 'schema'")
      .run(String(SCHEMA));
  });
}

interface Keys {
  data: Buffer;
  mac: Buffer;
}

/**
 * The keys, unwrapped; made the first time. Null if they can't be had: then
 * the database is left as it is. Keys missing from a database that has
 * content are as good as lost, and aren't made again over it.
 */
async function unwrapKeys(
  sql: DatabaseSync,
  sealer: KeySealer,
): Promise<Keys | null> {
  const row = sql.prepare("SELECT value FROM meta WHERE key = 'keys'").get() as
    | { value: string }
    | undefined;
  if (row) {
    try {
      const text = await sealer.decrypt(Buffer.from(row.value, 'base64'));
      const { data, mac } = JSON.parse(text) as Record<string, unknown>;
      if (typeof data !== 'string' || typeof mac !== 'string') return null;
      const keys = {
        data: Buffer.from(data, 'base64'),
        mac: Buffer.from(mac, 'base64'),
      };
      if (keys.data.length !== KEY_BYTES || keys.mac.length !== KEY_BYTES) {
        return null;
      }
      return keys;
    } catch (error) {
      console.error('[launcher] The database’s keys couldn’t be read:', error);
      return null;
    }
  }
  if (
    sql.prepare('SELECT 1 FROM clip LIMIT 1').get() ||
    sql.prepare('SELECT 1 FROM snippet LIMIT 1').get() ||
    sql.prepare('SELECT 1 FROM screenshot LIMIT 1').get() ||
    sql.prepare('SELECT 1 FROM pad_page LIMIT 1').get() ||
    sql.prepare('SELECT 1 FROM speech LIMIT 1').get() ||
    sql.prepare('SELECT 1 FROM recipe LIMIT 1').get()
  ) {
    return null;
  }
  const keys = { data: randomBytes(KEY_BYTES), mac: randomBytes(KEY_BYTES) };
  try {
    const wrapped = await sealer.encrypt(
      JSON.stringify({
        data: keys.data.toString('base64'),
        mac: keys.mac.toString('base64'),
      }),
    );
    sql
      .prepare("INSERT INTO meta (key, value) VALUES ('keys', ?)")
      .run(wrapped.toString('base64'));
    return keys;
  } catch (error) {
    console.error('[launcher] The database’s keys couldn’t be made:', error);
    return null;
  }
}

/** Runs `fn` in one transaction: all of it is written, or none. */
function inTransaction<T>(sql: DatabaseSync, fn: () => T): T {
  sql.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    sql.exec('COMMIT');
    return result;
  } catch (error) {
    sql.exec('ROLLBACK');
    throw error;
  }
}

/** The open database, with what encrypts what goes in it. */
export class LauncherDb {
  private closed = false;

  constructor(
    /** Its tables, for the features that keep things in them. */
    readonly sql: DatabaseSync,
    private readonly dir: string,
    private readonly keys: Keys,
  ) {}

  /** Runs `fn` in one transaction: all of it is written, or none. */
  transaction<T>(fn: () => T): T {
    return inTransaction(this.sql, fn);
  }

  /** Encrypts content for a column or a blob. */
  seal(content: Buffer | string): Buffer {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.keys.data, iv);
    const body = Buffer.concat([cipher.update(content), cipher.final()]);
    return Buffer.concat([Buffer.of(FORMAT), iv, cipher.getAuthTag(), body]);
  }

  /** Decrypts it; throws if it was changed, or sealed with another key. */
  unseal(sealed: Uint8Array): Buffer {
    const data = Buffer.from(sealed);
    if (data.length < 1 + IV_BYTES + TAG_BYTES || data[0] !== FORMAT) {
      throw new Error('Not sealed content');
    }
    const iv = data.subarray(1, 1 + IV_BYTES);
    const tag = data.subarray(1 + IV_BYTES, 1 + IV_BYTES + TAG_BYTES);
    // The tag's length is said, though it is always cut at 16 bytes, so
    // that a shorter tag could never be taken.
    const decipher = createDecipheriv('aes-256-gcm', this.keys.data, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(data.subarray(1 + IV_BYTES + TAG_BYTES)),
      decipher.final(),
    ]);
  }

  /** A keyed hash of content, to know it again: `kind` keeps a text and an
   *  image with the same bytes apart. */
  mac(kind: string, content: Buffer | string): string {
    return createHmac('sha256', this.keys.mac)
      .update(`${kind}\0`)
      .update(content)
      .digest('hex');
  }

  private get blobsDir(): string {
    return path.join(this.dir, BLOBS_DIR);
  }

  private blobPath(name: string): string {
    if (!BLOB_NAME.test(name)) throw new Error('Not a blob’s name');
    return path.join(this.blobsDir, name);
  }

  /** Keeps something large, sealed, in a file of its own; its name. Written
   *  whole or not at all. */
  async writeBlob(content: Buffer): Promise<string> {
    await mkdir(this.blobsDir, { recursive: true, mode: 0o700 });
    const name = randomUUID();
    const file = this.blobPath(name);
    await writeFile(`${file}.tmp`, this.seal(content), { mode: 0o600 });
    await rename(`${file}.tmp`, file);
    return name;
  }

  async readBlob(name: string): Promise<Buffer> {
    return this.unseal(await readFile(this.blobPath(name)));
  }

  /** Deletes blobs; one already gone is no matter. */
  async removeBlobs(names: Iterable<string>): Promise<void> {
    for (const name of names) {
      await rm(this.blobPath(name), { force: true });
    }
  }

  /** Every file in the blobs folder, by name, to find those nothing refers
   *  to any more (a crash between writing one and its row). */
  async blobFiles(): Promise<string[]> {
    const names = await readdir(this.blobsDir).catch(() => []);
    return names.filter((name) => BLOB_FILE.test(name));
  }

  /** Deletes a file in the blobs folder by its listed name, a half-written
   *  one too. */
  async removeBlobFile(name: string): Promise<void> {
    if (!BLOB_FILE.test(name)) throw new Error('Not a blob’s file');
    await rm(path.join(this.blobsDir, name), { force: true });
  }

  /** Gives the space of deleted rows back to the disk. */
  compact(): void {
    // In WAL mode the compacted pages land in the -wal file first, so it is
    // checkpointed and truncated too.
    this.sql.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.sql.close();
  }
}

/**
 * Text search over content that is encrypted on disk: an FTS5 table in
 * memory, made from the decrypted text and kept up to date as it changes.
 * It is never written anywhere, so it undoes none of the encryption.
 */
export class SearchIndex {
  private readonly sql = new DatabaseSync(':memory:');

  constructor(rows: Iterable<{ id: number; text: string }>) {
    // Accents don't matter: "cafe" finds "café".
    this.sql.exec(
      "CREATE VIRTUAL TABLE body USING fts5(text, tokenize = 'unicode61 remove_diacritics 2')",
    );
    const insert = this.sql.prepare(
      'INSERT INTO body (rowid, text) VALUES (?, ?)',
    );
    inTransaction(this.sql, () => {
      for (const { id, text } of rows) insert.run(id, text);
    });
  }

  /** Adds an item's text, or replaces it. */
  set(id: number, text: string): void {
    this.remove(id);
    this.sql
      .prepare('INSERT INTO body (rowid, text) VALUES (?, ?)')
      .run(id, text);
  }

  remove(id: number): void {
    this.sql.prepare('DELETE FROM body WHERE rowid = ?').run(id);
  }

  clear(): void {
    this.sql.exec('DELETE FROM body');
  }

  /** The ids whose text has every word typed at the start of one of its
   *  words; null when nothing searchable was typed. */
  search(text: string): Set<number> | null {
    const query = matchQuery(text);
    if (query === null) return null;
    const rows = this.sql
      .prepare('SELECT rowid FROM body WHERE body MATCH ?')
      .all(query) as { rowid: number }[];
    return new Set(rows.map(({ rowid }) => rowid));
  }

  close(): void {
    this.sql.close();
  }
}

/** Builds the search index from rows of decrypted text. */
export function openSearchIndex(
  rows: Iterable<{ id: number; text: string }>,
): SearchIndex {
  return new SearchIndex(rows);
}

/** What was typed as an FTS5 query: each word a prefix, all of them needed.
 *  Each is quoted, so nothing typed is taken for FTS5's own syntax. */
export function matchQuery(text: string): string | null {
  const words = text
    .normalize('NFKC')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
    .slice(0, 16);
  if (words.length === 0) return null;
  return words.map((word) => `"${word}"*`).join(' AND ');
}
