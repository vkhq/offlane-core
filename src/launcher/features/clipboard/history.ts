// What was copied, kept in the launcher's encrypted database (../../db.ts):
// each copy's content sealed, its kind and times plain, and a picture's full
// image in a sealed blob beside its thumbnail. Copying the same thing again
// moves it to the top instead of keeping it twice. A picture is also found
// by the text in it, once that has been read: its row says how far reading
// has got, so one that is waiting stays so over a restart, and the text is
// sealed as all content is. The database is shared
// (../../database.ts): turning clipboard history off lets go of it, and
// clearing it deletes only copies.
//
// Kept in memory only, instead, the same table is made in a database that
// has no file, with pictures beside it in memory too: nothing copied is
// written to disk, and all of it is gone once it is closed. A picture's text
// isn't read then, as an engine reads a file. No Electron import, so unit
// tests can load it.
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import {
  type BackupClip,
  clipKindOf,
} from '../../../../shared/launcher/backup';
import {
  type ClipKind,
  type ClipPersist,
  MAX_CLIP_BYTES,
  MAX_CLIPS,
  MAX_MEMORY_CLIP_BYTES,
  MAX_MEMORY_CLIPS,
} from '../../../../shared/launcher/clipboard';
import {
  type TextEngine,
  retryAfter,
} from '../../../../shared/launcher/screenshots';

import type { LauncherDatabase } from '../../database';
import {
  CLIP_TABLE,
  type LauncherDb,
  type SearchIndex,
  openSearchIndex,
} from '../../db';

const DAY = 86_400_000;

/** How much of a text is searched: its start, which is what is seen. */
const INDEXED = 20_000;

/** Its names as a user of the database: while it is on, and for a moment to
 *  clear it. */
const USER = 'clipboard';
const CLEARING = 'clipboard-clear';

/** What copies are kept in: the launcher's database, or its like in
 *  memory. */
type ClipStore = Pick<
  LauncherDb,
  | 'sql'
  | 'transaction'
  | 'seal'
  | 'unseal'
  | 'mac'
  | 'writeBlob'
  | 'readBlob'
  | 'removeBlobs'
  | 'blobFiles'
  | 'removeBlobFile'
  | 'compact'
>;

/**
 * Somewhere to keep copies that is never on disk. Nothing is encrypted, as
 * nothing is written; the key copies are known by is made anew each time,
 * so a hash says nothing once it is closed.
 */
function memoryStore(): ClipStore & { close(): void } {
  const sql = new DatabaseSync(':memory:');
  sql.exec(CLIP_TABLE);
  const key = randomBytes(32);
  const blobs = new Map<string, Buffer>();
  return {
    sql,
    transaction<T>(fn: () => T): T {
      sql.exec('BEGIN');
      try {
        const result = fn();
        sql.exec('COMMIT');
        return result;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
    seal: (content) => Buffer.from(content),
    unseal: (sealed) => Buffer.from(sealed),
    mac: (kind, content) =>
      createHmac('sha256', key)
        .update(`${kind}\0`)
        .update(content)
        .digest('hex'),
    writeBlob: async (content) => {
      const name = randomUUID();
      blobs.set(name, Buffer.from(content));
      return name;
    },
    readBlob: async (name) => {
      const content = blobs.get(name);
      if (!content) throw new Error('That picture is gone');
      return content;
    },
    removeBlobs: async (names) => {
      for (const name of names) blobs.delete(name);
    },
    blobFiles: async () => [...blobs.keys()],
    removeBlobFile: async (name) => void blobs.delete(name),
    // There is no file to give space back to.
    compact: () => {},
    close: () => {
      blobs.clear();
      sql.close();
    },
  };
}

/** Whether clipboard history can be used, and if not, why. */
export type HistoryStatus =
  | { state: 'closed' }
  | { state: 'open' }
  | { state: 'failed'; message: string };

/** A copy as kept. Its text (or thumbnail) is decrypted only when asked. */
export interface ClipRow {
  id: number;
  kind: ClipKind;
  /** When it was first copied. */
  created: number;
  /** When it was last copied, or copied back: what it is ordered by. */
  lastUsed: number;
  pinned: boolean;
  /** Bytes: of its text, or of its image. */
  size: number;
  /** A picture's. */
  width: number | null;
  height: number | null;
  /** The app it was last copied in, if that could be told. */
  app: string | null;
}

/** A picture, with the thumbnail made of it. */
export interface CopiedImage {
  png: Buffer;
  width: number;
  height: number;
  thumbnail: Buffer;
}

type Row = {
  id: number;
  kind: string;
  created: number;
  last_used: number;
  pinned: number;
  size: number;
  width: number | null;
  height: number | null;
  source_app: string | null;
};

const COLUMNS =
  'id, kind, created, last_used, pinned, size, width, height, source_app' as const;

const rowOf = (row: Row): ClipRow => ({
  id: row.id,
  kind: row.kind as ClipKind,
  created: row.created,
  lastUsed: row.last_used,
  pinned: row.pinned === 1,
  size: row.size,
  width: row.width,
  height: row.height,
  app: row.source_app,
});

/** A picture whose text is to be read. */
export interface UnreadPicture {
  id: number;
  /** When it was first copied: an id is used again once its copy is
   *  deleted, and this tells the two apart. */
  created: number;
}

export interface HistoryDeps {
  /** The launcher's database, which opens it for clipboard history. */
  database: Pick<
    LauncherDatabase,
    'open' | 'release' | 'exists' | 'state' | 'onErase'
  >;
  /** Where copies are kept, as Settings says now; on disk if it isn't
   *  said. */
  persist?: () => ClipPersist;
  now?: () => number;
  /** Whether the text in a picture copied in this app, by its name, may
   *  be read; any may if it isn't said. Asked each time one's turn comes,
   *  so an app left alone since its picture was kept counts too. */
  readable?: (app: string | null) => boolean;
  /** Told that there may be a picture whose text is to be read. */
  unread?: () => void;
  /** The most kept, and the most space, pinned ones aside; for tests. */
  limits?: { clips: number; bytes: number };
}

export class ClipHistory {
  private db: ClipStore | null = null;
  /** What `db` is while copies are kept in memory only: closing it is the
   *  end of them. */
  private memory: (ClipStore & { close(): void }) | null = null;
  private index: SearchIndex | null = null;
  /** Why it couldn't be opened, when the database could: its copies
   *  couldn't be decrypted. */
  private problem: string | null = null;
  /** Opening under way, so two callers share it. */
  private opening: Promise<boolean> | null = null;

  constructor(private readonly deps: HistoryDeps) {
    // Erased with everything else in the database: nothing read is kept.
    deps.database.onErase(() => {
      this.problem = null;
      this.drop();
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private inMemory(): boolean {
    return this.deps.persist?.() === 'memory';
  }

  /** Whether it is open, or why it couldn't be. */
  state(): HistoryStatus {
    if (this.db) return { state: 'open' };
    // In memory, it has nothing to do with whether the database can be read.
    if (this.inMemory()) return { state: 'closed' };
    if (this.problem) return { state: 'failed', message: this.problem };
    const database = this.deps.database.state();
    return database.state === 'failed' ? database : { state: 'closed' };
  }

  /** Opens it, if it isn't, making the database if there is none; whether
   *  it is open. A database that can't be read is left as it is, and its
   *  problem kept for Settings to show. */
  open(): Promise<boolean> {
    if (this.db && (this.memory !== null) === this.inMemory()) {
      return Promise.resolve(true);
    }
    this.opening ??= this.openNow().finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  private async openNow(): Promise<boolean> {
    // Open where Settings no longer says: that is let go of first, and what
    // was in memory with it.
    this.close();
    if (this.inMemory()) {
      this.memory = memoryStore();
      this.db = this.memory;
      this.index = openSearchIndex([]);
      this.problem = null;
      return true;
    }
    const db = await this.deps.database.open(USER, { create: true });
    if (!db) return false;
    try {
      this.index = openSearchIndex(this.texts(db));
    } catch (error) {
      console.error('[launcher] Clipboard history couldn’t be read:', error);
      this.deps.database.release(USER);
      this.problem =
        'Clipboard history couldn’t be decrypted. It may be damaged, or its key replaced.';
      return false;
    }
    this.problem = null;
    this.db = db;
    await this.removeOrphans(db);
    // Pictures kept before it was closed may still wait to be read.
    this.deps.unread?.();
    return true;
  }

  /** Every text kept, decrypted, for the search index: a picture's is the
   *  text read from it, if any has been. */
  private *texts(db: ClipStore): Generator<{ id: number; text: string }> {
    const rows = db.sql
      .prepare(
        `SELECT id, kind, body, text FROM clip
           WHERE kind != 'image' OR text IS NOT NULL`,
      )
      .iterate() as Iterable<{
      id: number;
      kind: string;
      body: Uint8Array;
      text: Uint8Array | null;
    }>;
    for (const { id, kind, body, text } of rows) {
      const sealed = kind === 'image' ? text : body;
      if (!sealed) continue;
      yield { id, text: db.unseal(sealed).toString().slice(0, INDEXED) };
    }
  }

  /** Blobs no row refers to: written just before a crash, or whose row was
   *  deleted just before one. */
  private async removeOrphans(db: ClipStore): Promise<void> {
    const used = new Set(
      (
        db.sql
          .prepare('SELECT blob FROM clip WHERE blob IS NOT NULL')
          .all() as { blob: string }[]
      ).map(({ blob }) => blob),
    );
    for (const name of await db.blobFiles()) {
      if (!used.has(name)) await db.removeBlobFile(name);
    }
  }

  /** Whether there is somewhere copies may be kept, open or not: the
   *  database, or in memory only what is open now. */
  exists(): Promise<boolean> {
    return this.inMemory()
      ? Promise.resolve(this.memory !== null)
      : this.deps.database.exists();
  }

  /** Lets go of the database; it stays open while another feature uses it.
   *  Copies kept in memory only are gone with this. */
  close(): void {
    if (this.db && !this.memory) this.deps.database.release(USER);
    this.drop();
  }

  /** Forgets what was read, and the database with it. */
  private drop(): void {
    this.index?.close();
    this.index = null;
    this.db = null;
    this.memory?.close();
    this.memory = null;
  }

  /**
   * Deletes every copy, pinned ones too, and every picture, and gives their
   * space back: those in memory, and those in the database whichever way
   * copies are kept now. Whatever else the database keeps, and its keys,
   * stay. Throws if the database is there and can't be read. How many went.
   */
  async clear(): Promise<number> {
    await this.opening?.catch(() => false);
    const forgotten = this.memory ? await this.removeAll() : 0;
    return forgotten + (await this.clearSaved());
  }

  /**
   * Deletes every copy and picture in the database, as `clear` does, and
   * leaves what is in memory. Opens it for this if it is there but closed,
   * without making one; throws if it can't be read. How many went.
   */
  clearSaved(): Promise<number> {
    return this.inDatabase(0, async (db, held) => {
      const gone = await this.removeWhere(
        db,
        () => db.sql.prepare('SELECT id, blob FROM clip').all(),
        held,
      );
      // Pictures no row refers to, and any half-written, go too.
      for (const name of await db.blobFiles()) await db.removeBlobFile(name);
      if (held) this.index?.clear();
      db.compact();
      // What couldn't be decrypted is gone: it can be opened again.
      this.problem = null;
      return gone;
    });
  }

  /** How many copies the database keeps, opened for this as `clearSaved`
   *  opens it; throws if it can't be read. */
  saved(): Promise<number> {
    return this.inDatabase(0, (db) => {
      const row = db.sql.prepare('SELECT count(*) AS n FROM clip').get() as {
        n: number;
      };
      return row.n;
    });
  }

  /** Does something in the database: the one held, or opened for a moment
   *  without making one. `none` if there is no database. */
  private async inDatabase<T>(
    none: T,
    work: (db: ClipStore, held: boolean) => T | Promise<T>,
  ): Promise<T> {
    await this.opening?.catch(() => false);
    const held = this.memory ? null : this.db;
    if (!held && !(await this.deps.database.exists())) return none;
    const db =
      held ?? (await this.deps.database.open(CLEARING, { create: false }));
    if (!db) {
      const status = this.deps.database.state();
      throw new Error(
        status.state === 'failed'
          ? `${status.message} Settings › Launcher can reset it.`
          : 'Clipboard history couldn’t be opened. Try again.',
      );
    }
    try {
      return await work(db, held !== null);
    } finally {
      if (!held) this.deps.database.release(CLEARING);
    }
  }

  /** The keyed hash content is known by, or null while closed. */
  mac(kind: 'text' | 'image', content: Buffer | string): string | null {
    return this.db?.mac(kind, content) ?? null;
  }

  /** Whether something with this hash is kept. */
  has(hash: string): boolean {
    return !!this.db?.sql
      .prepare('SELECT 1 FROM clip WHERE hash = ?')
      .get(hash);
  }

  /** Keeps copied text, or moves it to the top if it is kept; its id. */
  addText(
    text: string,
    kind: Exclude<ClipKind, 'image'>,
    hash: string,
    app: string | null = null,
  ): number | null {
    const db = this.db;
    if (!db) return null;
    const now = this.now();
    const id = db.transaction(() => {
      const known = this.touchHash(db, hash, now, app);
      if (known !== null) return known;
      return Number(
        db.sql
          .prepare(
            `INSERT INTO clip
               (kind, created, last_used, size, hash, body, source_app)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            kind,
            now,
            now,
            Buffer.byteLength(text),
            hash,
            db.seal(text),
            app,
          ).lastInsertRowid,
      );
    });
    this.index?.set(id, text.slice(0, INDEXED));
    this.trim();
    return id;
  }

  /** Keeps a copied picture, or moves it to the top if it is kept; its id.
   *  The image goes in a blob, written before its row. */
  async addImage(
    image: CopiedImage,
    hash: string,
    app: string | null = null,
  ): Promise<number | null> {
    const db = this.db;
    if (!db) return null;
    const known = db.transaction(() =>
      this.touchHash(db, hash, this.now(), app),
    );
    if (known !== null) return known;
    const blob = await db.writeBlob(image.png);
    // Closed meanwhile, or the same picture kept by another: the blob goes.
    if (this.db !== db || this.has(hash)) {
      await db.removeBlobs([blob]);
      return this.db === db ? this.touch(hash) : null;
    }
    const now = this.now();
    try {
      const id = Number(
        db.sql
          .prepare(
            `INSERT INTO clip
               (kind, created, last_used, size, width, height, hash, body, blob,
                source_app, text_state)
             VALUES ('image', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            now,
            now,
            image.png.length,
            image.width,
            image.height,
            hash,
            db.seal(image.thumbnail),
            blob,
            app,
            // In memory only, its text is never read: that needs a file.
            this.memory ? null : 'waiting',
          ).lastInsertRowid,
      );
      this.trim();
      if (!this.memory) this.deps.unread?.();
      return id;
    } catch (error) {
      await db.removeBlobs([blob]);
      throw error;
    }
  }

  /** Moves what has this hash to the top; its id, or null. */
  touch(hash: string): number | null {
    const db = this.db;
    return db
      ? db.transaction(() => this.touchHash(db, hash, this.now()))
      : null;
  }

  private touchHash(
    db: ClipStore,
    hash: string,
    now: number,
    /** Where it was copied now; null when Offlane copied it back. */
    app: string | null = null,
  ): number | null {
    const row = db.sql
      .prepare('SELECT id FROM clip WHERE hash = ?')
      .get(hash) as { id: number } | undefined;
    if (!row) return null;
    db.sql
      .prepare(
        'UPDATE clip SET last_used = ?, source_app = coalesce(?, source_app) WHERE id = ?',
      )
      .run(now, app, row.id);
    return row.id;
  }

  /** Every text kept, decrypted, the latest first: for a backup. Pictures
   *  aren't given. Empty while closed. */
  exportTexts(): BackupClip[] {
    const db = this.db;
    if (!db) return [];
    const rows = db.sql
      .prepare(
        `SELECT created, last_used, pinned, body, source_app FROM clip
           WHERE kind != 'image' ORDER BY last_used DESC, id DESC`,
      )
      .all() as {
      created: number;
      last_used: number;
      pinned: number;
      body: Uint8Array;
      source_app: string | null;
    }[];
    return rows.map((row) => ({
      text: db.unseal(row.body).toString(),
      created: row.created,
      lastUsed: row.last_used,
      pinned: row.pinned === 1,
      ...(row.source_app && { app: row.source_app }),
    }));
  }

  /** Keeps a backup's copies, with the times they had, leaving out those
   *  kept already; how many were added. Nothing while closed. What is past
   *  the limits, or older than is kept, goes as it would have. */
  restoreTexts(clips: readonly BackupClip[]): number {
    const db = this.db;
    if (!db) return 0;
    const added = db.transaction(() => {
      const insert = db.sql.prepare(
        `INSERT INTO clip
           (kind, created, last_used, pinned, size, hash, body, source_app)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const made: { id: number; text: string }[] = [];
      // The oldest first, as they were copied: of two used at the same
      // moment, the later one's row is the later one again.
      const oldestFirst = [...clips]
        .reverse()
        .sort((a, b) => a.lastUsed - b.lastUsed);
      for (const clip of oldestFirst) {
        const hash = db.mac('text', clip.text);
        if (this.has(hash)) continue;
        const { lastInsertRowid } = insert.run(
          clipKindOf(clip.text),
          clip.created,
          clip.lastUsed,
          clip.pinned ? 1 : 0,
          Buffer.byteLength(clip.text),
          hash,
          db.seal(clip.text),
          clip.app ?? null,
        );
        made.push({ id: Number(lastInsertRowid), text: clip.text });
      }
      return made;
    });
    for (const { id, text } of added) {
      this.index?.set(id, text.slice(0, INDEXED));
    }
    if (added.length > 0) this.trim();
    return added.length;
  }

  /** One copy's row, if it is kept. */
  get(id: number): ClipRow | null {
    const row = this.db?.sql
      .prepare(`SELECT ${COLUMNS} FROM clip WHERE id = ?`)
      .get(id) as Row | undefined;
    return row ? rowOf(row) : null;
  }

  /**
   * Copies, newest first: pinned ones or the rest, of some kinds, matching
   * what was typed (by the in-memory index), at most `limit`.
   */
  list({
    pinned,
    kinds,
    text = '',
    limit,
  }: {
    pinned: boolean;
    kinds?: readonly ClipKind[];
    text?: string;
    limit: number;
  }): ClipRow[] {
    const db = this.db;
    if (!db) return [];
    const matching = this.index?.search(text) ?? null;
    // Nothing found: no row is read.
    if (matching?.size === 0) return [];
    const rows = db.sql
      .prepare(
        `SELECT ${COLUMNS} FROM clip WHERE pinned = ?
           ORDER BY last_used DESC, id DESC`,
      )
      .all(pinned ? 1 : 0) as Row[];
    const found: ClipRow[] = [];
    for (const row of rows) {
      if (found.length >= limit) break;
      if (kinds && !kinds.includes(row.kind as ClipKind)) continue;
      if (matching && !matching.has(row.id)) continue;
      found.push(rowOf(row));
    }
    return found;
  }

  /** A copy's text, or a picture's thumbnail, decrypted; null if gone. */
  body(id: number): Buffer | null {
    const db = this.db;
    const row = db?.sql.prepare('SELECT body FROM clip WHERE id = ?').get(id) as
      | { body: Uint8Array }
      | undefined;
    return db && row ? db.unseal(row.body) : null;
  }

  /** A picture's full image, decrypted; null if it isn't one. */
  async image(id: number): Promise<Buffer | null> {
    const db = this.db;
    const row = db?.sql.prepare('SELECT blob FROM clip WHERE id = ?').get(id) as
      | { blob: string | null }
      | undefined;
    return db && row?.blob ? db.readBlob(row.blob) : null;
  }

  /** The pictures waiting to have their text read, the last copied first,
   *  as that is the likeliest to be looked for. None in memory only, and
   *  none copied in an app whose copies aren't to be read. */
  private unreadPictures(db: ClipStore): {
    id: number;
    created: number;
    text_retry_at: number;
  }[] {
    if (this.memory) return [];
    const rows = db.sql
      .prepare(
        `SELECT id, created, source_app, text_retry_at FROM clip
           WHERE kind = 'image' AND text_state = 'waiting'
           ORDER BY last_used DESC, id DESC`,
      )
      .all() as {
      id: number;
      created: number;
      source_app: string | null;
      text_retry_at: number;
    }[];
    const readable = this.deps.readable;
    return readable ? rows.filter((row) => readable(row.source_app)) : rows;
  }

  /** The picture whose text to read next, if one's turn has come. */
  nextUnread(now: number): UnreadPicture | null {
    const db = this.db;
    if (!db) return null;
    const row = this.unreadPictures(db).find((one) => one.text_retry_at <= now);
    return row ? { id: row.id, created: row.created } : null;
  }

  /** When the first picture held back comes due; null if none waits. */
  unreadDue(): number | null {
    const db = this.db;
    if (!db) return null;
    const dues = this.unreadPictures(db).map((one) => one.text_retry_at);
    return dues.length > 0 ? Math.min(...dues) : null;
  }

  /** A picture's text was read: it is found by it from now on. Nothing is
   *  kept if the picture was deleted meanwhile. */
  setImageText(
    { id, created }: UnreadPicture,
    text: string,
    engine: TextEngine,
  ): void {
    const db = this.db;
    if (!db || this.memory) return;
    const kept = text.slice(0, INDEXED);
    const { changes } = db.sql
      .prepare(
        `UPDATE clip SET text_state = 'read', text_engine = ?, text = ?
           WHERE id = ? AND created = ? AND text_state = 'waiting'`,
      )
      .run(engine, db.seal(kept), id, created);
    if (Number(changes) > 0) this.index?.set(id, kept);
  }

  /** A picture couldn't be read: it waits longer each time, and after the
   *  last try is given up on. */
  imageUnread({ id, created }: UnreadPicture, now: number): void {
    const db = this.db;
    if (!db || this.memory) return;
    const row = db.sql
      .prepare(
        `SELECT text_tries FROM clip
           WHERE id = ? AND created = ? AND text_state = 'waiting'`,
      )
      .get(id, created) as { text_tries: number } | undefined;
    if (!row) return;
    const tries = row.text_tries + 1;
    const wait = retryAfter(tries);
    db.sql
      .prepare(
        `UPDATE clip SET text_tries = ?, text_state = ?, text_retry_at = ?
           WHERE id = ?`,
      )
      .run(
        tries,
        wait === null ? 'failed' : 'waiting',
        wait === null ? 0 : now + wait,
        id,
      );
  }

  /** The text read from a picture; null for none, or for what isn't one. */
  imageText(id: number): string | null {
    const db = this.db;
    const row = db?.sql
      .prepare("SELECT text FROM clip WHERE id = ? AND kind = 'image'")
      .get(id) as { text: Uint8Array | null } | undefined;
    return db && row?.text ? db.unseal(row.text).toString() : null;
  }

  /** The hash a copy is known by. */
  hashOf(id: number): string | null {
    const row = this.db?.sql
      .prepare('SELECT hash FROM clip WHERE id = ?')
      .get(id) as { hash: string } | undefined;
    return row?.hash ?? null;
  }

  /** Pins or unpins one; whether it is kept. Pinned, it never expires. */
  setPinned(id: number, pinned: boolean): boolean {
    const { changes } =
      this.db?.sql
        .prepare('UPDATE clip SET pinned = ? WHERE id = ?')
        .run(pinned ? 1 : 0, id) ?? {};
    return Number(changes) > 0;
  }

  /** Deletes one; whether it was kept. */
  async remove(id: number): Promise<boolean> {
    const db = this.db;
    if (!db) return false;
    const gone = await this.removeWhere(db, () =>
      db.sql.prepare('SELECT id, blob FROM clip WHERE id = ?').all(id),
    );
    return gone > 0;
  }

  /** Deletes every one, pinned ones too, and gives the space back. */
  async removeAll(): Promise<number> {
    const db = this.db;
    if (!db) return 0;
    const gone = await this.removeWhere(db, () =>
      db.sql.prepare('SELECT id, blob FROM clip').all(),
    );
    db.compact();
    return gone;
  }

  /** How many are kept. */
  count(): number {
    const row = this.db?.sql.prepare('SELECT count(*) AS n FROM clip').get() as
      | { n: number }
      | undefined;
    return row?.n ?? 0;
  }

  /**
   * Forgets what is older than `days`, then the oldest until the limits are
   * kept: 5,000 copies and 500 MB. Pinned ones never go, nor count. How many
   * went.
   */
  async sweep(days: number): Promise<number> {
    const db = this.db;
    if (!db) return 0;
    const before = this.now() - days * DAY;
    return this.removeWhere(db, () =>
      db.sql
        .prepare(`SELECT id, blob FROM clip WHERE pinned = 0 AND last_used < ?`)
        .all(before),
    ).then(async (old) => old + (await this.limit()));
  }

  /** Keeps the limits after an addition, without holding it up. */
  private trim(): void {
    this.limit().catch((error) =>
      console.error(
        '[launcher] Clipboard history couldn’t keep its limits:',
        error,
      ),
    );
  }

  /** Forgets the oldest unpinned copies beyond the limits. */
  private async limit(): Promise<number> {
    const db = this.db;
    if (!db) return 0;
    const limits =
      this.deps.limits ??
      (this.memory
        ? { clips: MAX_MEMORY_CLIPS, bytes: MAX_MEMORY_CLIP_BYTES }
        : { clips: MAX_CLIPS, bytes: MAX_CLIP_BYTES });
    return this.removeWhere(db, () => {
      // Newest first: those after the limits are reached go.
      const rows = db.sql
        .prepare(
          `SELECT id, blob, size FROM clip WHERE pinned = 0
             ORDER BY last_used DESC, id DESC`,
        )
        .all() as { id: number; blob: string | null; size: number }[];
      let bytes = 0;
      return rows.filter((row, place) => {
        bytes += row.size;
        return place >= limits.clips || bytes > limits.bytes;
      });
    });
  }

  /** Deletes the rows `pick` chooses, in one transaction, then their blobs
   *  and, where `db` is the one the index is of, their text in it. How
   *  many. */
  private async removeWhere(
    db: ClipStore,
    pick: () => unknown[],
    indexed = true,
  ): Promise<number> {
    const gone = db.transaction(() => {
      const rows = pick() as { id: number; blob: string | null }[];
      const remove = db.sql.prepare('DELETE FROM clip WHERE id = ?');
      for (const { id } of rows) remove.run(id);
      return rows;
    });
    if (indexed) for (const { id } of gone) this.index?.remove(id);
    // After the rows: a blob left by a crash here is found at the next open.
    await db.removeBlobs(gone.flatMap(({ blob }) => (blob ? [blob] : [])));
    return gone.length;
  }
}
