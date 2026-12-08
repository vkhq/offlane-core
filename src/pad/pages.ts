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
  readPadCursor,
  sniffPicture,
  titleFromText,
} from '../../shared/launcher/pad';
import { rankScored } from '../../shared/launcher/rank';
import type { LauncherItem } from '../../shared/launcher/types';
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
    db.sql
      .prepare(
        `INSERT INTO pad_page (id, title, body, created, updated)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, db.seal(title), db.seal(text), now, now);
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
    });
    const entry: Entry = {
      ...before,
      title,
      preview: padPreview(text, title),
      updated: now,
    };
    this.entries.set(id, entry);
    this.index?.set(entry.n, `${title}\n${text}`);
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
    db.sql
      .prepare('UPDATE pad_page SET pinned = ? WHERE id = ?')
      .run(pinned ? 1 : 0, id);
    const entry = { ...before, pinned };
    this.entries.set(id, entry);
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
    db.sql
      .prepare('UPDATE pad_page SET deleted = ? WHERE id = ?')
      .run(deleted, id);
    const entry = { ...before, deleted };
    this.entries.set(id, entry);
    return summary(entry);
  }

  /** Deletes a page in the bin for good, with its pictures. */
  async purge(id: string): Promise<void> {
    const db = await this.ready(false);
    const entry = this.need(id);
    if (!db) throw new Error(PAGE_MISSING);
    if (entry.deleted === null) {
      throw new Error('Only a page in the bin can be deleted for good');
    }
    await this.purgeAll(db, [id]);
  }

  /** Deletes every page in the bin for good; how many went. */
  async emptyBin(): Promise<number> {
    const db = await this.ready(false);
    if (!db) return 0;
    const ids = [...this.entries.values()]
      .filter(({ deleted }) => deleted !== null)
      .map(({ id }) => id);
    await this.purgeAll(db, ids);
    return ids.length;
  }

  /** Deletes pages and their pictures, rows and files, and what the
   *  launcher learnt of them. */
  private async purgeAll(db: LauncherDb, ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const pictures = db.transaction(() => {
      const gone: string[] = [];
      const listPictures = db.sql.prepare(
        'SELECT id FROM pad_picture WHERE page = ?',
      );
      const removePictures = db.sql.prepare(
        'DELETE FROM pad_picture WHERE page = ?',
      );
      const removePage = db.sql.prepare('DELETE FROM pad_page WHERE id = ?');
      for (const id of ids) {
        for (const row of listPictures.all(id) as { id: string }[]) {
          gone.push(row.id);
        }
        removePictures.run(id);
        removePage.run(id);
      }
      return gone;
    });
    for (const id of ids) {
      const entry = this.entries.get(id);
      if (entry) this.index?.remove(entry.n);
      this.entries.delete(id);
      this.deps.forget?.(id);
    }
    await this.removeFiles(pictures);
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
    const unused = db.transaction(() => {
      const rows = db.sql
        .prepare(
          'SELECT id FROM pad_picture WHERE unused IS NOT NULL AND unused <= ?',
        )
        .all(now - PAD_BIN_MS) as { id: string }[];
      const remove = db.sql.prepare('DELETE FROM pad_picture WHERE id = ?');
      for (const { id } of rows) remove.run(id);
      return rows.map(({ id }) => id);
    });
    await this.removeFiles(unused);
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
    } catch (error) {
      await rm(`${file}.tmp`, { force: true });
      throw error;
    } finally {
      this.writing.delete(id);
    }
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
