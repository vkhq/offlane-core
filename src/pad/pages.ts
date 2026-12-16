// SPDX-License-Identifier: GPL-3.0-or-later
// Pad's pages: Markdown text with a title and dates, kept in the launcher's
// encrypted database (see launcher/db.ts) as snippets are. A page's title and
// text are sealed there; its pictures are sealed in files of their own, in a
// folder beside the database that only this owns. Titles, the start of each
// text and a search index are held in memory while the database is open for
// Pad, and never written anywhere.
//
// A page deleted goes in the bin, which keeps it for PAD_BIN_DAYS; so is a
// picture its page's text stopped showing, so that undoing in the editor
// brings it back. Both go for good once that time is over, looked at as Pad
// opens and at most hourly after, with no timer of their own.
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import {
  MAX_FOLDER_PICTURE_BYTES,
  type PadPageItem,
  type PadPictureItem,
} from '../../shared/folder/lockedItems';
import {
  binExpired,
  comparePages,
  isPadPictureType,
  MAX_PAD_LIST_PAGE,
  MAX_PAD_PAGES,
  MAX_PAD_PICTURE_BYTES,
  MAX_PAD_PICTURE_PART,
  MAX_PAD_PICTURES,
  PAD_BIN_MS,
  type PadList,
  type PadPage,
  type PadPictureType,
  type PadSummary,
  padPictureRef,
  padPreview,
  padTextProblem,
  padTitle,
  pagePart,
  pictureChanges,
  pictureRefs,
  readPadCursor,
  sniffPicture,
  titleFromText,
} from '../../shared/launcher/pad';
import { rankScored } from '../../shared/launcher/rank';
import type { LauncherItem } from '../../shared/launcher/types';
import {
  changeCount,
  countChange,
  deleteThrough,
  type FolderTold,
  tellChanged,
} from '../folder/joining';
import type { LauncherDatabase } from '../launcher/database';
import {
  type LauncherDb,
  openSearchIndex,
  PAD_DIR,
  type SearchIndex,
} from '../launcher/db';

/** Its name as a user of the database. */
const USER = 'pad';

/** How often, at most, the bin is emptied of what has been there too long. */
const SWEEP_MS = 60 * 60 * 1000;
/** The most pictures being sent at once, and how long one may take. */
const MAX_UPLOADS = 4;
const UPLOAD_MS = 10 * 60 * 1000;

/** A picture's file: its random id, or one half-written. */
const PICTURE_FILE = /^[0-9a-f]{32}(\.tmp)?$/;

export const PAGE_MISSING = 'That page isn’t there any more';
const PICTURE_MISSING = 'That picture isn’t there any more';
const UNREADABLE =
  'Pad pages couldn’t be decrypted. They may be damaged, or their key replaced. Settings › Launcher can reset them.';

/** A page as it is held in memory: never its whole text, but its number in
 *  the search index. */
interface Entry extends PadSummary {
  n: number;
}

/** A picture being sent in parts, for the caller that started it only. */
interface Upload {
  owner: string;
  page: string;
  type: PadPictureType;
  size: number;
  parts: Buffer[];
  received: number;
  started: number;
}

export interface PadDeps {
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
  /** The launcher's folder, where the database is. */
  dir: string;
  /** Forgets what the launcher learnt of a page gone for good. */
  forget?: (id: string) => void;
  now?: () => number;
}

/** What a page is saved with. Its title, if not given, comes from its text. */
export interface PageInput {
  text: string;
  title?: string;
}

export class Pad {
  private db: LauncherDb | null = null;
  private index: SearchIndex | null = null;
  private readonly entries = new Map<string, Entry>();
  private nextNumber = 1;
  /** Why the pages can't be read, if they couldn't be. */
  private problem: string | null = null;
  /** Opening under way, so callers share it. */
  private opening: Promise<LauncherDb | null> | null = null;
  private lastSweep = 0;
  private readonly uploads = new Map<string, Upload>();
  /** Pictures between their file being written and their row: a sweep
   *  leaves those alone. */
  private readonly writing = new Set<string>();
  /** Told of each change and deletion, while an Offlane folder is used. */
  private folder: FolderTold | null = null;

  constructor(private readonly deps: PadDeps) {
    // Erased with everything else in the database, its pictures too:
    // nothing read is kept.
    deps.database.onErase(() => this.drop());
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private get pictures(): string {
    return path.join(this.deps.dir, PAD_DIR);
  }

  private pictureFile(id: string): string {
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(PICTURE_MISSING);
    return path.join(this.pictures, id);
  }

  // ---- Opening and letting go

  /** Reads the pages, if there are any: for main search, as the launcher
   *  turns on. Nothing is made for this. */
  async start(): Promise<void> {
    await this.ready(false).catch((error) =>
      console.error('[pad] Pad pages couldn’t be read:', error),
    );
  }

  /** Lets go of the database and forgets what was read, and any picture
   *  half-sent. The next call opens it again. */
  stop(): void {
    if (this.db) this.deps.database.release(USER);
    this.drop();
  }

  private drop(): void {
    this.db = null;
    this.index?.close();
    this.index = null;
    this.entries.clear();
    this.uploads.clear();
    this.problem = null;
  }

  /** Whether the pages are read, so main search can find them. */
  isOpen(): boolean {
    return this.db !== null;
  }

  /**
   * The database, open with every page read; made only with `create`. Null
   * where there is none and none is to be made. Throws where it can't be
   * read, saying why.
   */
  private async ready(
    create: boolean,
    again = false,
  ): Promise<LauncherDb | null> {
    if (this.db) return this.db;
    if (this.problem) throw new Error(this.problem);
    const db = await (this.opening ??= this.load(create).finally(() => {
      this.opening = null;
    }));
    if (db) return db;
    if (this.problem) throw new Error(this.problem);
    const status = this.deps.database.state();
    if (status.state === 'failed') {
      throw new Error(`${status.message} Settings › Launcher can reset it.`);
    }
    // One that opened without making the database while this wanted it
    // made, or the database erased as it opened: once more, making it.
    if (create && !again) return this.ready(true, true);
    return null;
  }

  private async load(create: boolean): Promise<LauncherDb | null> {
    const db = await this.deps.database.open(USER, { create });
    if (!db) return null;
    const entries: Entry[] = [];
    const texts: { id: number; text: string }[] = [];
    try {
      const rows = db.sql
        .prepare(
          'SELECT id, title, body, created, updated, pinned, deleted FROM pad_page',
        )
        .all() as {
        id: string;
        title: Uint8Array;
        body: Uint8Array;
        created: number;
        updated: number;
        pinned: number;
        deleted: number | null;
      }[];
      for (const row of rows) {
        const title = db.unseal(row.title).toString();
        const text = db.unseal(row.body).toString();
        const n = this.nextNumber++;
        entries.push({
          id: row.id,
          n,
          title,
          preview: padPreview(text, title),
          created: row.created,
          updated: row.updated,
          pinned: row.pinned === 1,
          deleted: row.deleted,
        });
        texts.push({ id: n, text: `${title}\n${text}` });
      }
    } catch (error) {
      console.error('[pad] Pad pages couldn’t be decrypted:', error);
      this.deps.database.release(USER);
      this.problem = UNREADABLE;
      return null;
    }
    this.entries.clear();
    for (const entry of entries) this.entries.set(entry.id, entry);
    this.index = openSearchIndex(texts);
    this.db = db;
    await this.sweep(db);
    return db;
  }

  // ---- Reading

  /** One part of the pages, or of those in the bin, in their order. */
  async list({
    bin = false,
    cursor = null,
    limit,
  }: {
    bin?: boolean;
    cursor?: string | null;
    limit: number;
  }): Promise<PadList> {
    const after = cursor === null ? null : readPadCursor(cursor);
    if (cursor !== null && !after) throw new Error('Invalid request');
    const db = await this.ready(false);
    if (!db) return { pages: [], next: null };
    await this.sweepDue(db);
    return pagePart([...this.entries.values()].map(summary), {
      bin,
      cursor: after,
      limit: Math.min(limit, MAX_PAD_LIST_PAGE),
    });
  }

  /**
   * The pages out of the bin that match what is typed: first those whose
   * title does, best first, then those whose text has every word, in their
   * order. `cursor` is how many were given already.
   */
  async search(
    query: string,
    { cursor = null, limit }: { cursor?: string | null; limit: number },
  ): Promise<PadList> {
    const from = cursor === null ? 0 : Number(cursor);
    if (
      cursor !== null &&
      (!/^\d{1,6}$/.test(cursor) || !Number.isSafeInteger(from))
    ) {
      throw new Error('Invalid request');
    }
    const db = await this.ready(false);
    if (!db) return { pages: [], next: null };
    await this.sweepDue(db);
    const found = this.matching(query, MAX_PAD_PAGES).map(summary);
    const part = found.slice(from, from + Math.min(limit, MAX_PAD_LIST_PAGE));
    const end = from + part.length;
    return { pages: part, next: end < found.length ? String(end) : null };
  }

  /** The pages out of the bin matching `query`, best first. */
  matching(query: string, limit: number): Entry[] {
    const live = [...this.entries.values()].filter(
      ({ deleted }) => deleted === null,
    );
    const byTitle = rankScored(
      query,
      live.map((entry): LauncherItem => this.item(entry)),
      undefined,
      limit,
    ).flatMap(({ item }) => this.entries.get(item.id) ?? []);
    const named = new Set(byTitle.map(({ id }) => id));
    const inText = this.inText(query);
    const byText = live
      .filter(({ id, n }) => !named.has(id) && inText.has(n))
      .sort(comparePages);
    return [...byTitle, ...byText].slice(0, limit);
  }

  /** The numbers of the pages whose title or text has every word typed. */
  private inText(query: string): Set<number> {
    return this.index?.search(query) ?? new Set();
  }

  /** The pages out of the bin whose title or text has every word typed,
   *  in their order. */
  foundInText(query: string): PadSummary[] {
    const found = this.inText(query);
    return [...this.entries.values()]
      .filter(({ n, deleted }) => deleted === null && found.has(n))
      .sort(comparePages)
      .map(summary);
  }

  /** A page as ranking needs it, by its own id. */
  private item(entry: Entry): LauncherItem {
    return { id: entry.id, source: 'pad', title: entry.title, actions: [] };
  }

  /** The pages held in memory, as summaries, out of the bin: for main
   *  search, which ranks them itself. */
  live(): PadSummary[] {
    return [...this.entries.values()]
      .filter(({ deleted }) => deleted === null)
      .map(summary);
  }

  /** A page, with its text. */
  async get(id: string): Promise<PadPage> {
    const db = await this.ready(false);
    const entry = this.need(id);
    if (!db) throw new Error(PAGE_MISSING);
    return { ...summary(entry), text: this.body(db, id) };
  }

  private body(db: LauncherDb, id: string): string {
    const row = db.sql
      .prepare('SELECT body FROM pad_page WHERE id = ?')
      .get(id) as { body: Uint8Array } | undefined;
    if (!row) throw new Error(PAGE_MISSING);
    return db.unseal(row.body).toString();
  }

  private need(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(PAGE_MISSING);
    return entry;
  }

  // ---- Writing

  /** Makes a page. */
  async create(input: PageInput): Promise<PadPage> {
    const { text, title } = checked(input);
    const db = await this.ready(true);
    if (!db) throw new Error('Pad couldn’t be opened. Try again.');
    if (this.entries.size >= MAX_PAD_PAGES) {
      throw new Error(
        `There can be ${MAX_PAD_PAGES.toLocaleString('en-GB')} pages at most, the bin’s among them`,
      );
    }
    const now = this.now();
    const id = randomBytes(16).toString('hex');
    db.transaction(() => {
      db.sql
        .prepare(
          `INSERT INTO pad_page (id, title, body, created, updated)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(id, db.seal(title), db.seal(text), now, now);
      countChange(db.sql, 'pad');
    });
    const entry: Entry = {
      id,
      n: this.nextNumber++,
      title,
      preview: padPreview(text, title),
      created: now,
      updated: now,
      pinned: false,
      deleted: null,
    };
    this.entries.set(id, entry);
    this.index?.set(entry.n, `${title}\n${text}`);
    tellChanged(this.folder, 'pad', [id]);
    return { ...summary(entry), text };
  }

  /**
   * Saves a page's text, and its title. With `updated`, only if the page is
   * as the caller last had it: a page changed elsewhere meanwhile is never
   * written over.
   */
  async update(
    id: string,
    input: PageInput & { updated?: number },
  ): Promise<PadSummary> {
    const { text, title } = checked(input);
    const db = await this.ready(false);
    const before = this.need(id);
    if (!db) throw new Error(PAGE_MISSING);
    if (before.deleted !== null) {
      throw new Error('That page is in the bin. Put it back to change it.');
    }
    if (input.updated !== undefined && input.updated !== before.updated) {
      throw new Error('This page was changed elsewhere. Open it again.');
    }
    // Never before what it was changed at last, whatever the clock says.
    const now = Math.max(this.now(), before.updated + 1);
    db.transaction(() => {
      db.sql
        .prepare(
          'UPDATE pad_page SET title = ?, body = ?, updated = ? WHERE id = ?',
        )
        .run(db.seal(title), db.seal(text), now, id);
      const pictures = db.sql
        .prepare('SELECT id, unused FROM pad_picture WHERE page = ?')
        .all(id) as { id: string; unused: number | null }[];
      const { unused, used } = pictureChanges(pictures, text);
      const mark = db.sql.prepare(
        'UPDATE pad_picture SET unused = ? WHERE id = ?',
      );
      for (const picture of unused) mark.run(now, picture);
      for (const picture of used) mark.run(null, picture);
      countChange(db.sql, 'pad');
    });
    const entry: Entry = {
      ...before,
      title,
      preview: padPreview(text, title),
      updated: now,
    };
    this.entries.set(id, entry);
    this.index?.set(entry.n, `${title}\n${text}`);
    tellChanged(this.folder, 'pad', [id]);
    return summary(entry);
  }

  /** Pins a page to the top of the list, or unpins it. */
  async pin(id: string, pinned: boolean): Promise<PadSummary> {
    const db = await this.ready(false);
    const before = this.need(id);
    if (!db) throw new Error(PAGE_MISSING);
    if (before.deleted !== null) {
      throw new Error('That page is in the bin. Put it back to pin it.');
    }
    // A change like any other, so the time saved with it says so.
    const now = Math.max(this.now(), before.updated + 1);
    db.transaction(() => {
      db.sql
        .prepare('UPDATE pad_page SET pinned = ?, updated = ? WHERE id = ?')
        .run(pinned ? 1 : 0, now, id);
      countChange(db.sql, 'pad');
    });
    const entry = { ...before, pinned, updated: now };
    this.entries.set(id, entry);
    tellChanged(this.folder, 'pad', [id]);
    return summary(entry);
  }

  /** Puts a page in the bin. */
  async remove(id: string): Promise<PadSummary> {
    return this.binned(id, this.now());
  }

  /** Takes a page out of the bin, as it was. */
  async restore(id: string): Promise<PadSummary> {
    return this.binned(id, null);
  }

  private async binned(id: string, deleted: number | null) {
    const db = await this.ready(false);
    const before = this.need(id);
    if (!db) throw new Error(PAGE_MISSING);
    const now = Math.max(this.now(), before.updated + 1);
    db.transaction(() => {
      db.sql
        .prepare('UPDATE pad_page SET deleted = ?, updated = ? WHERE id = ?')
        .run(deleted, now, id);
      countChange(db.sql, 'pad');
    });
    const entry = { ...before, deleted, updated: now };
    this.entries.set(id, entry);
    tellChanged(this.folder, 'pad', [id]);
    return summary(entry);
  }

  /** Deletes a page in the bin for good, with its pictures; what the
   *  person is told where it couldn't be noted for the Offlane folder. */
  async purge(id: string): Promise<string | null> {
    const db = await this.ready(false);
    const entry = this.need(id);
    if (!db) throw new Error(PAGE_MISSING);
    if (entry.deleted === null) {
      throw new Error('Only a page in the bin can be deleted for good');
    }
    return this.purgeAll(db, [id]);
  }

  /** Deletes every page in the bin for good: how many went, and what the
   *  person is told where one couldn't be noted for the Offlane folder. */
  async emptyBin(): Promise<{ deleted: number; note: string | null }> {
    const db = await this.ready(false);
    if (!db) return { deleted: 0, note: null };
    const ids = [...this.entries.values()]
      .filter(({ deleted }) => deleted !== null)
      .map(({ id }) => id);
    const note = await this.purgeAll(db, ids);
    return { deleted: ids.length, note };
  }

  /**
   * Deletes pages and their pictures, rows and files, and what the
   * launcher learnt of them: each through the Offlane folder, while one is
   * used, so it is noted there before it goes here; its pictures first.
   * Gives what the person is told where one couldn't be noted: the same
   * for each, so once.
   */
  private async purgeAll(
    db: LauncherDb,
    ids: string[],
  ): Promise<string | null> {
    let note: string | null = null;
    for (const id of ids) {
      const pictures = db.sql
        .prepare('SELECT id FROM pad_picture WHERE page = ?')
        .all(id) as { id: string }[];
      for (const picture of pictures) {
        note =
          (await deleteThrough(this.folder, 'padPicture', picture.id, () =>
            this.removePicture(db, picture.id),
          )) ?? note;
      }
      note =
        (await deleteThrough(this.folder, 'pad', id, () =>
          this.removePage(db, id),
        )) ?? note;
    }
    return note;
  }

  /** Deletes one page's row, and what is held and learnt of it; one gone
   *  already is no matter. Counted as a change. */
  private removePage(db: LauncherDb, id: string): void {
    db.transaction(() => {
      const gone = db.sql.prepare('DELETE FROM pad_page WHERE id = ?').run(id);
      if (Number(gone.changes) > 0) countChange(db.sql, 'pad');
    });
    const entry = this.entries.get(id);
    if (entry) this.index?.remove(entry.n);
    this.entries.delete(id);
    this.deps.forget?.(id);
  }

  /** Deletes one picture's row, then its file. Counted as a change. */
  private async removePicture(db: LauncherDb, id: string): Promise<void> {
    db.transaction(() => {
      const gone = db.sql
        .prepare('DELETE FROM pad_picture WHERE id = ?')
        .run(id);
      if (Number(gone.changes) > 0) countChange(db.sql, 'padPicture');
    });
    await this.removeFiles([id]);
  }

  private async removeFiles(ids: Iterable<string>): Promise<void> {
    for (const id of ids) await rm(this.pictureFile(id), { force: true });
  }

  // ---- Keeping it tidy

  /** Sweeps at most hourly. */
  private async sweepDue(db: LauncherDb): Promise<void> {
    if (this.now() - this.lastSweep >= SWEEP_MS) await this.sweep(db);
  }

  /**
   * Deletes for good the pages that have been in the bin too long, the
   * pictures no page has shown for as long, and picture files with no row:
   * written just before a crash, or whose row went just before one.
   */
  private async sweep(db: LauncherDb): Promise<void> {
    const now = this.now();
    this.lastSweep = now;
    const expired = [...this.entries.values()]
      .filter(({ deleted }) => binExpired(deleted, now))
      .map(({ id }) => id);
    await this.purgeAll(db, expired);
    const unused = db.sql
      .prepare(
        'SELECT id FROM pad_picture WHERE unused IS NOT NULL AND unused <= ?',
      )
      .all(now - PAD_BIN_MS) as { id: string }[];
    for (const { id } of unused) {
      await deleteThrough(this.folder, 'padPicture', id, () =>
        this.removePicture(db, id),
      );
    }
    const known = new Set(
      (
        db.sql.prepare('SELECT id FROM pad_picture').all() as { id: string }[]
      ).map(({ id }) => id),
    );
    const files = await readdir(this.pictures).catch(() => [] as string[]);
    for (const name of files) {
      if (!PICTURE_FILE.test(name)) continue;
      const id = name.slice(0, 32);
      if (this.writing.has(id)) continue;
      if (name.endsWith('.tmp') || !known.has(id)) {
        await rm(path.join(this.pictures, name), { force: true });
      }
    }
  }

  // ---- The Offlane folder

  /** Tells `told` of each change and deletion from now on; null stops. */
  tellFolder(told: FolderTold | null): void {
    this.folder = told;
  }

  /** The database for the folder's work: the one open for Pad, or Pad
   *  opened. Open already, it is used as it is, never waiting for an
   *  opening under way: a deletion made as Pad opens comes this way. */
  private async folderDb(create: boolean): Promise<LauncherDb | null> {
    return this.db ?? (await this.ready(create));
  }

  /** The ids of every page, the bin's too, or of every picture small
   *  enough for the folder: a larger one stays on this Mac only. */
  async folderIds(kind: 'pad' | 'padPicture'): Promise<string[]> {
    const db = await this.folderDb(false);
    if (!db) return [];
    const rows = (
      kind === 'pad'
        ? db.sql.prepare('SELECT id FROM pad_page').all()
        : db.sql
            .prepare('SELECT id FROM pad_picture WHERE size <= ?')
            .all(MAX_FOLDER_PICTURE_BYTES)
    ) as { id: string }[];
    return rows.map(({ id }) => id);
  }

  /** Whether a picture small enough for the folder is here. */
  async folderHasPicture(id: string): Promise<boolean> {
    const db = await this.folderDb(false);
    return (
      db?.sql
        .prepare('SELECT 1 FROM pad_picture WHERE id = ? AND size <= ?')
        .get(id, MAX_FOLDER_PICTURE_BYTES) !== undefined
    );
  }

  /** How many changes were made here to pages, or to pictures. */
  async folderChanges(kind: 'pad' | 'padPicture'): Promise<number> {
    const db = await this.folderDb(false);
    return db ? changeCount(db.sql, kind) : 0;
  }

  /** One page as the folder keeps it, and when it last changed. */
  async folderPage(
    id: string,
  ): Promise<{ item: PadPageItem; changed: number } | null> {
    const db = await this.folderDb(false);
    const row = db?.sql
      .prepare(
        'SELECT title, body, created, updated, pinned, deleted FROM pad_page WHERE id = ?',
      )
      .get(id) as
      | {
          title: Uint8Array;
          body: Uint8Array;
          created: number;
          updated: number;
          pinned: number;
          deleted: number | null;
        }
      | undefined;
    if (!db || !row) return null;
    return {
      item: {
        title: db.unseal(row.title).toString(),
        text: db.unseal(row.body).toString(),
        created: row.created,
        pinned: row.pinned === 1,
        binned: row.deleted,
      },
      changed: row.updated,
    };
  }

  /** One picture as the folder keeps it; null where it isn't here, or is
   *  too large for the folder. */
  async folderPicture(
    id: string,
  ): Promise<{ item: PadPictureItem; changed: number } | null> {
    const db = await this.folderDb(false);
    const row = db?.sql
      .prepare('SELECT page, type, size, created FROM pad_picture WHERE id = ?')
      .get(id) as
      | { page: string; type: string; size: number; created: number }
      | undefined;
    if (!db || !row || !isPadPictureType(row.type)) return null;
    if (row.size > MAX_FOLDER_PICTURE_BYTES) return null;
    const sealed = await readFile(this.pictureFile(id)).catch(() => null);
    if (!sealed) return null;
    const bytes = db.unseal(sealed);
    if (bytes.length > MAX_FOLDER_PICTURE_BYTES) return null;
    return {
      item: {
        page: row.page,
        type: row.type,
        bytes: bytes.toString('base64'),
        created: row.created,
      },
      changed: row.created,
    };
  }

  /**
   * Keeps a page taken in from the Offlane folder, checked already, in the
   * database only: Pad's list is made from it when everything taken in is
   * put in place at once. Which of its pictures its text shows is worked
   * out again here. Not counted as a change made here.
   */
  async folderTakePage(
    id: string,
    item: PadPageItem,
    changed: number,
  ): Promise<void> {
    const db = await this.folderDb(true);
    if (!db) throw new Error('Pad couldn’t be opened.');
    const now = this.now();
    db.transaction(() => {
      const was = db.sql.prepare('SELECT 1 FROM pad_page WHERE id = ?').get(id);
      if (!was) {
        const count = db.sql
          .prepare('SELECT count(*) AS n FROM pad_page')
          .get() as { n: number };
        if (count.n >= MAX_PAD_PAGES) throw new Error('Pad is full.');
        db.sql
          .prepare(
            `INSERT INTO pad_page
               (id, title, body, created, updated, pinned, deleted)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            db.seal(item.title),
            db.seal(item.text),
            item.created || changed,
            changed,
            item.pinned ? 1 : 0,
            item.binned,
          );
      } else {
        db.sql
          .prepare(
            `UPDATE pad_page SET title = ?, body = ?, updated = ?, pinned = ?,
               deleted = ? WHERE id = ?`,
          )
          .run(
            db.seal(item.title),
            db.seal(item.text),
            changed,
            item.pinned ? 1 : 0,
            item.binned,
            id,
          );
      }
      const pictures = db.sql
        .prepare('SELECT id, unused FROM pad_picture WHERE page = ?')
        .all(id) as { id: string; unused: number | null }[];
      const { unused, used } = pictureChanges(pictures, item.text);
      const mark = db.sql.prepare(
        'UPDATE pad_picture SET unused = ? WHERE id = ?',
      );
      for (const picture of unused) mark.run(now, picture);
      for (const picture of used) mark.run(null, picture);
    });
  }

  /**
   * Keeps a picture taken in from the Offlane folder, checked already: its
   * bytes must be what it says, sealed in a file of its own, then its row.
   * One its page doesn't show, or whose page isn't here, is kept as one
   * its page stopped showing, and goes after the bin's time.
   */
  async folderTakePicture(
    id: string,
    item: PadPictureItem,
    changed: number,
  ): Promise<void> {
    const bytes = Buffer.from(item.bytes, 'base64');
    if (
      bytes.length > MAX_PAD_PICTURE_BYTES ||
      sniffPicture(bytes) !== item.type
    ) {
      throw new Error('That isn’t a picture Pad can keep');
    }
    const db = await this.folderDb(true);
    if (!db) throw new Error('Pad couldn’t be opened.');
    const page = db.sql
      .prepare('SELECT body FROM pad_page WHERE id = ?')
      .get(item.page) as { body: Uint8Array } | undefined;
    const shown =
      page !== undefined &&
      pictureRefs(db.unseal(page.body).toString()).has(id);
    const was = db.sql
      .prepare('SELECT 1 FROM pad_picture WHERE id = ?')
      .get(id);
    if (!was) {
      const count = db.sql
        .prepare('SELECT count(*) AS n FROM pad_picture WHERE page = ?')
        .get(item.page) as { n: number };
      if (count.n >= MAX_PAD_PICTURES) {
        throw new Error(`A page can have ${MAX_PAD_PICTURES} pictures at most`);
      }
    }
    const file = this.pictureFile(id);
    this.writing.add(id);
    try {
      await mkdir(this.pictures, { recursive: true, mode: 0o700 });
      await writeFile(`${file}.tmp`, db.seal(bytes), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      db.sql
        .prepare(
          `INSERT INTO pad_picture (id, page, type, size, created, unused)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET page = excluded.page,
             type = excluded.type, size = excluded.size,
             created = excluded.created, unused = excluded.unused`,
        )
        .run(
          id,
          item.page,
          item.type,
          bytes.length,
          item.created || changed,
          shown ? null : this.now(),
        );
    } catch (error) {
      await rm(`${file}.tmp`, { force: true });
      throw error;
    } finally {
      this.writing.delete(id);
    }
  }

  /** Deletes one page or picture here; one that isn't here is no matter.
   *  A page's pictures are each deleted as a picture of their own. */
  async folderRemove(kind: 'pad' | 'padPicture', id: string): Promise<void> {
    const db = await this.folderDb(false);
    if (!db) return;
    if (kind === 'pad') this.removePage(db, id);
    else await this.removePicture(db, id);
  }

  /** The pages Pad's list is to hold now: none while it is closed, as it
   *  holds none then. */
  async folderWanted(): Promise<string[]> {
    const db = this.db;
    if (!db) return [];
    return (
      db.sql.prepare('SELECT id FROM pad_page').all() as { id: string }[]
    ).map(({ id }) => id);
  }

  /**
   * Pad's list of `ids`, or of every page for null, made from the database
   * to one side: what puts it in place neither fails nor waits. Nothing is
   * made while Pad isn't open, as nothing is held then.
   */
  async folderList(ids: ReadonlySet<string> | null): Promise<() => void> {
    const db = this.db;
    if (!db) return () => {};
    const select =
      'SELECT id, title, body, created, updated, pinned, deleted FROM pad_page';
    const rows = (
      ids === null
        ? db.sql.prepare(select).all()
        : [...ids].flatMap((id) =>
            db.sql.prepare(`${select} WHERE id = ?`).all(id),
          )
    ) as {
      id: string;
      title: Uint8Array;
      body: Uint8Array;
      created: number;
      updated: number;
      pinned: number;
      deleted: number | null;
    }[];
    const made = rows.map((row) => {
      const title = db.unseal(row.title).toString();
      const text = db.unseal(row.body).toString();
      const entry: Entry = {
        id: row.id,
        n: this.nextNumber++,
        title,
        preview: padPreview(text, title),
        created: row.created,
        updated: row.updated,
        pinned: row.pinned === 1,
        deleted: row.deleted,
      };
      return { entry, text: `${title}\n${text}` };
    });
    return () => {
      // Let go of, or opened again, meanwhile: nothing is put back.
      if (this.db !== db) return;
      const gone = ids === null ? [...this.entries.keys()] : [...ids];
      for (const id of gone) {
        const entry = this.entries.get(id);
        if (entry) this.index?.remove(entry.n);
        this.entries.delete(id);
      }
      for (const { entry, text } of made) {
        this.entries.set(entry.id, entry);
        this.index?.set(entry.n, text);
      }
    };
  }

  /** Takes one page out of Pad's list at once. */
  folderDrop(id: string): void {
    const entry = this.entries.get(id);
    if (entry) this.index?.remove(entry.n);
    this.entries.delete(id);
  }

  /** The ids Pad's list holds now. */
  folderListed(): ReadonlySet<string> {
    return new Set(this.entries.keys());
  }

  // ---- Pictures

  /**
   * Starts a picture for a page, sent in parts by the caller (`owner`) that
   * starts it: a picture is larger than one message may be. Its id is
   * random, and only that caller can add to it.
   */
  async startPicture(
    owner: string,
    { page, type, size }: { page: string; type: unknown; size: number },
  ): Promise<string> {
    if (!isPadPictureType(type)) {
      throw new Error('Pad keeps PNG, JPEG, GIF, WebP and HEIC pictures');
    }
    if (size > MAX_PAD_PICTURE_BYTES) {
      throw new Error(
        `That picture is too big: Pad keeps pictures of up to ${MAX_PAD_PICTURE_BYTES / 1024 / 1024} MB`,
      );
    }
    const db = await this.ready(false);
    const entry = this.need(page);
    if (!db) throw new Error(PAGE_MISSING);
    if (entry.deleted !== null) {
      throw new Error('That page is in the bin. Put it back to change it.');
    }
    const count = db.sql
      .prepare('SELECT count(*) AS n FROM pad_picture WHERE page = ?')
      .get(page) as { n: number };
    if (count.n >= MAX_PAD_PICTURES) {
      throw new Error(`A page can have ${MAX_PAD_PICTURES} pictures at most`);
    }
    this.dropStale();
    if (this.uploads.size >= MAX_UPLOADS) {
      throw new Error('Too many pictures are being added at once');
    }
    const upload = randomBytes(16).toString('hex');
    this.uploads.set(upload, {
      owner,
      page,
      type,
      size,
      parts: [],
      received: 0,
      started: this.now(),
    });
    return upload;
  }

  /** Adds a part to a picture being sent; how much of it has come. */
  addPicturePart(owner: string, upload: string, part: Buffer): number {
    const sending = this.upload(owner, upload);
    if (part.length > MAX_PAD_PICTURE_PART) throw new Error('Invalid request');
    if (sending.received + part.length > sending.size) {
      this.uploads.delete(upload);
      throw new Error('That picture is larger than it was said to be');
    }
    sending.parts.push(part);
    sending.received += part.length;
    return sending.received;
  }

  /**
   * Keeps a picture whose parts have all come, sealed in a file of its own,
   * once its bytes are found to be the kind it was said to be. Its id, and
   * how the page's text shows it.
   */
  async finishPicture(
    owner: string,
    upload: string,
  ): Promise<{ id: string; ref: string }> {
    const sending = this.upload(owner, upload);
    this.uploads.delete(upload);
    if (sending.received !== sending.size) {
      throw new Error('Not all of that picture came. Try again.');
    }
    const bytes = Buffer.concat(sending.parts);
    if (sniffPicture(bytes) !== sending.type) {
      throw new Error('That isn’t a picture Pad can keep');
    }
    const db = await this.ready(false);
    const entry = this.need(sending.page);
    if (!db) throw new Error(PAGE_MISSING);
    if (entry.deleted !== null) {
      throw new Error('That page is in the bin. Put it back to change it.');
    }
    const id = randomBytes(16).toString('hex');
    const file = this.pictureFile(id);
    this.writing.add(id);
    try {
      await mkdir(this.pictures, { recursive: true, mode: 0o700 });
      await writeFile(`${file}.tmp`, db.seal(bytes), { mode: 0o600 });
      await rename(`${file}.tmp`, file);
      // Erased, or let go of, while it was written: nothing is kept.
      if (this.db !== db) {
        await rm(file, { force: true });
        throw new Error(PAGE_MISSING);
      }
      // Not shown by the page until its text is saved with it: until then
      // it is as one the page stopped showing.
      db.transaction(() => {
        db.sql
          .prepare(
            `INSERT INTO pad_picture (id, page, type, size, created, unused)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            sending.page,
            sending.type,
            bytes.length,
            this.now(),
            this.now(),
          );
        countChange(db.sql, 'padPicture');
      });
    } catch (error) {
      await rm(`${file}.tmp`, { force: true });
      throw error;
    } finally {
      this.writing.delete(id);
    }
    tellChanged(this.folder, 'padPicture', [id]);
    return { id, ref: padPictureRef(id) };
  }

  /** Forgets a picture being sent, as its caller gave up on it. */
  cancelPicture(owner: string, upload: string): void {
    this.upload(owner, upload);
    this.uploads.delete(upload);
  }

  private upload(owner: string, upload: string): Upload {
    this.dropStale();
    const sending = this.uploads.get(upload);
    // Another caller's is as none: its id says nothing to this one.
    if (!sending || sending.owner !== owner) {
      throw new Error('That picture isn’t being added');
    }
    return sending;
  }

  /** Pictures that took too long to send are let go of. */
  private dropStale(): void {
    const now = this.now();
    for (const [id, sending] of this.uploads) {
      if (now - sending.started > UPLOAD_MS) this.uploads.delete(id);
    }
  }

  /** A picture's bytes, decrypted, and its kind. */
  async picture(id: string): Promise<{ type: PadPictureType; bytes: Buffer }> {
    const db = await this.ready(false);
    if (!db) throw new Error(PICTURE_MISSING);
    const row = db.sql
      .prepare('SELECT type FROM pad_picture WHERE id = ?')
      .get(id) as { type: string } | undefined;
    if (!row || !isPadPictureType(row.type)) throw new Error(PICTURE_MISSING);
    const sealed = await readFile(this.pictureFile(id)).catch(() => null);
    if (!sealed) throw new Error(PICTURE_MISSING);
    return { type: row.type, bytes: db.unseal(sealed) };
  }
}

/** What is sent to the caller of a page: all but its index number. */
const summary = (entry: Entry): PadSummary => ({
  id: entry.id,
  title: entry.title,
  preview: entry.preview,
  created: entry.created,
  updated: entry.updated,
  pinned: entry.pinned,
  deleted: entry.deleted,
});

/** A page's text and title as kept, or why they can't be. */
function checked(input: PageInput): { text: string; title: string } {
  const problem = padTextProblem(input.text);
  if (problem) throw new Error(problem);
  const title =
    (input.title !== undefined && padTitle(input.title)) ||
    titleFromText(input.text);
  return { text: input.text, title };
}
