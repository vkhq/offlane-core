// SPDX-License-Identifier: GPL-3.0-or-later
// The index of screenshots and screen recordings, kept in the launcher's
// encrypted database (../db.ts): each capture's path and the text read from
// it sealed, and only its kind, size, times and how far reading has got
// plain. Searching sealed text needs it decrypted, so the full-text index
// (FTS5) is built in memory as this opens and never written to disk, as
// clipboard history's is. A capture is found by the words in its picture or
// in its name; a recording only by its name.
//
// The rows also are the queue of pictures still to be read: one that is
// waiting stays so over a restart. No Electron import, so unit tests can
// load it.
import {
  type CaptureItem,
  type CaptureKind,
  type CapturePage,
  type CapturePageRequest,
  type CaptureState,
  type FoundCapture,
  type KnownCapture,
  MAX_TEXT,
  type ScanChanges,
  type TextEngine,
  captureName,
  checkPageRequest,
  pageCursor,
  retryAfter,
} from '../../../shared/launcher/screenshots';
import { type LauncherDb, type SearchIndex, openSearchIndex } from '../db';

import type { QueueItem, QueueSource } from './queue';

/** What the index needs of the database. */
export type CaptureDb = Pick<
  LauncherDb,
  'sql' | 'transaction' | 'seal' | 'unseal' | 'mac'
>;

/** How many captures there are, and how far reading them has got. */
export interface CaptureCounts {
  pictures: number;
  recordings: number;
  /** Pictures whose text is still to be read. */
  waiting: number;
  /** Pictures that couldn't be read, and won't be tried again as they
   *  are. */
  failed: number;
}

interface Row {
  id: number;
  path: Uint8Array;
  kind: CaptureKind;
  created: number;
  modified: number;
  size: number;
  state: CaptureState;
  body: Uint8Array | null;
}

/** What a path is hashed as, apart from anything else in the database. */
const PATH = 'screenshot-path';

/** What of a capture is searched: its name, and its text below it. */
const searched = (path: string, text: string) =>
  text ? `${captureName(path)}\n${text}` : captureName(path);

export class ScreenshotIndex implements QueueSource {
  private readonly search: SearchIndex;
  /** Closed, it reads and writes nothing more: the database may have been
   *  closed too, and a picture still being read finds nothing to tell. */
  private closed = false;

  constructor(private readonly db: CaptureDb) {
    this.search = openSearchIndex(this.searchRows());
  }

  private *searchRows(): Iterable<{ id: number; text: string }> {
    const rows = this.db.sql
      .prepare('SELECT id, path, body FROM screenshot')
      .iterate() as Iterable<Pick<Row, 'id' | 'path' | 'body'>>;
    for (const row of rows) {
      try {
        const text = row.body ? this.db.unseal(row.body).toString() : '';
        yield {
          id: row.id,
          text: searched(this.db.unseal(row.path).toString(), text),
        };
      } catch {
        // A row that can't be unsealed is found by nothing; the next look
        // at the disk doesn't know its path, and lists its file afresh.
      }
    }
  }

  /** Every capture kept, to compare with what is on disk. One whose path
   *  can't be unsealed is deleted: nothing could ever show it. */
  known(): KnownCapture[] {
    const rows = this.db.sql
      .prepare('SELECT id, path, kind, created, modified, size FROM screenshot')
      .all() as unknown as Row[];
    const known: KnownCapture[] = [];
    for (const row of rows) {
      try {
        known.push({
          id: row.id,
          path: this.db.unseal(row.path).toString(),
          kind: row.kind,
          created: row.created,
          modified: row.modified,
          size: row.size,
        });
      } catch {
        this.remove(row.id);
      }
    }
    return known;
  }

  /** Makes the index match a look at the disk, all of it or none. */
  apply(changes: ScanChanges): void {
    this.db.transaction(() => {
      for (const id of changes.removed) this.remove(id);
      for (const { id, to } of changes.moved) this.move(id, to);
      for (const { id, now } of changes.changed) this.reset(id, now);
      for (const one of changes.added) this.add(one);
    });
  }

  /** Keeps a capture found on disk: a picture to be read, a recording
   *  searchable by its name at once. One already kept at that path is left
   *  as it is. */
  private add(found: FoundCapture): void {
    const { lastInsertRowid, changes } = this.db.sql
      .prepare(
        `INSERT OR IGNORE INTO screenshot
           (path, path_mac, kind, created, modified, size, state)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        this.db.seal(found.path),
        this.db.mac(PATH, found.path),
        found.kind,
        found.created,
        found.modified,
        found.size,
        found.kind === 'picture' ? 'waiting' : 'read',
      );
    if (changes === 0) return;
    this.search.set(Number(lastInsertRowid), searched(found.path, ''));
  }

  /** The same capture is at another path now: its text is kept. */
  private move(id: number, to: FoundCapture): void {
    const mac = this.db.mac(PATH, to.path);
    // Another row may hold that path from before the file was replaced.
    const other = this.db.sql
      .prepare('SELECT id FROM screenshot WHERE path_mac = ? AND id <> ?')
      .get(mac, id) as { id: number } | undefined;
    if (other) this.remove(other.id);
    this.db.sql
      .prepare(
        'UPDATE screenshot SET path = ?, path_mac = ?, modified = ? WHERE id = ?',
      )
      .run(this.db.seal(to.path), mac, to.modified, id);
    this.search.set(id, searched(to.path, this.text(id) ?? ''));
  }

  /** The file was written again: what was read from it no longer holds. */
  private reset(id: number, now: FoundCapture): void {
    this.db.sql
      .prepare(
        `UPDATE screenshot
         SET modified = ?, size = ?, created = ?, state = ?, attempts = 0,
             retry_at = 0, engine = NULL, body = NULL
         WHERE id = ?`,
      )
      .run(
        now.modified,
        now.size,
        now.created,
        now.kind === 'picture' ? 'waiting' : 'read',
        id,
      );
    this.search.set(id, searched(now.path, ''));
  }

  private remove(id: number): void {
    this.db.sql.prepare('DELETE FROM screenshot WHERE id = ?').run(id);
    this.search.remove(id);
  }

  /** The picture to read next: the newest that is waiting and whose time
   *  to be tried has come, as the newest is the likeliest to be looked
   *  for. */
  next(now: number): QueueItem | null {
    if (this.closed) return null;
    for (;;) {
      const row = this.db.sql
        .prepare(
          `SELECT id, path, modified FROM screenshot
           WHERE state = 'waiting' AND retry_at <= ?
           ORDER BY created DESC, id DESC LIMIT 1`,
        )
        .get(now) as Pick<Row, 'id' | 'path' | 'modified'> | undefined;
      if (!row) return null;
      try {
        return {
          id: row.id,
          file: this.db.unseal(row.path).toString(),
          stamp: row.modified,
        };
      } catch {
        this.remove(row.id);
      }
    }
  }

  /** When the next picture held back comes due; null if none waits. */
  nextDue(): number | null {
    if (this.closed) return null;
    const row = this.db.sql
      .prepare(
        "SELECT min(retry_at) AS due FROM screenshot WHERE state = 'waiting'",
      )
      .get() as { due: number | null };
    return row.due;
  }

  /** A picture's text was read. Nothing is kept if the picture was
   *  deleted or written again meanwhile: it isn't that picture's text. */
  done(item: QueueItem, text: string, engine: TextEngine): void {
    if (this.closed) return;
    const kept = text.length > MAX_TEXT ? text.slice(0, MAX_TEXT) : text;
    const { changes } = this.db.sql
      .prepare(
        `UPDATE screenshot SET state = 'read', engine = ?, body = ?
         WHERE id = ? AND modified = ? AND state = 'waiting'`,
      )
      .run(engine, this.db.seal(kept), item.id, item.stamp);
    if (changes > 0) this.search.set(item.id, searched(item.file, kept));
  }

  /** A picture couldn't be read: it waits longer each time, and after the
   *  last try is given up on until its file changes. */
  failed(item: QueueItem, now: number): void {
    if (this.closed) return;
    const row = this.db.sql
      .prepare(
        "SELECT attempts FROM screenshot WHERE id = ? AND modified = ? AND state = 'waiting'",
      )
      .get(item.id, item.stamp) as { attempts: number } | undefined;
    if (!row) return;
    const tries = row.attempts + 1;
    const wait = retryAfter(tries);
    this.db.sql
      .prepare(
        'UPDATE screenshot SET attempts = ?, state = ?, retry_at = ? WHERE id = ?',
      )
      .run(
        tries,
        wait === null ? 'failed' : 'waiting',
        wait === null ? 0 : now + wait,
        item.id,
      );
  }

  /**
   * A page of captures, newest first: all of them, or those whose text or
   * name has every word of the search. The request is checked here, as
   * whoever asks is untrusted.
   */
  page(raw: CapturePageRequest | unknown): CapturePage {
    const { query, kind, since, before, after, limit } = checkPageRequest(raw);
    const matches = this.search.search(query);
    if (matches?.size === 0) return { items: [], next: null };
    const rows = this.db.sql
      .prepare(
        `SELECT id, path, kind, created, size, state FROM screenshot
         WHERE (? IS NULL OR kind = ?)
           AND (? IS NULL OR created >= ?)
           AND (? IS NULL OR created < ?)
           AND (? IS NULL OR created < ? OR (created = ? AND id < ?))
         ORDER BY created DESC, id DESC`,
      )
      .iterate(
        kind,
        kind,
        since,
        since,
        before,
        before,
        after ? 1 : null,
        after?.created ?? 0,
        after?.created ?? 0,
        after?.id ?? 0,
      ) as Iterable<Row>;
    const items: CaptureItem[] = [];
    let more = false;
    for (const row of rows) {
      if (matches && !matches.has(row.id)) continue;
      if (items.length === limit) {
        more = true;
        break;
      }
      let file: string;
      try {
        file = this.db.unseal(row.path).toString();
      } catch {
        continue;
      }
      items.push({
        id: row.id,
        path: file,
        name: captureName(file),
        kind: row.kind,
        created: row.created,
        size: row.size,
        state: row.state,
      });
    }
    const last = items.at(-1);
    return { items, next: more && last ? pageCursor(last) : null };
  }

  /** One capture, as it was when last looked at; null for none by that
   *  id, or one whose path can't be unsealed. */
  get(id: number): KnownCapture | null {
    if (!Number.isSafeInteger(id)) return null;
    const row = this.db.sql
      .prepare(
        'SELECT id, path, kind, created, modified, size FROM screenshot WHERE id = ?',
      )
      .get(id) as Row | undefined;
    return row ? this.knownOf(row) : null;
  }

  /** Every capture taken before a time, oldest first: what clearing out
   *  chooses from. */
  olderThan(time: number): KnownCapture[] {
    if (!Number.isSafeInteger(time)) return [];
    const rows = this.db.sql
      .prepare(
        `SELECT id, path, kind, created, modified, size FROM screenshot
         WHERE created < ? ORDER BY created, id`,
      )
      .all(time) as unknown as Row[];
    return rows.flatMap((row) => this.knownOf(row) ?? []);
  }

  private knownOf(row: Row): KnownCapture | null {
    try {
      return {
        id: row.id,
        path: this.db.unseal(row.path).toString(),
        kind: row.kind,
        created: row.created,
        modified: row.modified,
        size: row.size,
      };
    } catch {
      return null;
    }
  }

  /** The text read from a picture; null for one not read, or not kept. */
  text(id: number): string | null {
    if (!Number.isSafeInteger(id)) return null;
    const row = this.db.sql
      .prepare('SELECT body FROM screenshot WHERE id = ?')
      .get(id) as Pick<Row, 'body'> | undefined;
    if (!row?.body) return null;
    try {
      return this.db.unseal(row.body).toString();
    } catch {
      return null;
    }
  }

  counts(): CaptureCounts {
    const rows = this.db.sql
      .prepare(
        'SELECT kind, state, count(*) AS n FROM screenshot GROUP BY kind, state',
      )
      .all() as unknown as {
      kind: CaptureKind;
      state: CaptureState;
      n: number;
    }[];
    const counts = { pictures: 0, recordings: 0, waiting: 0, failed: 0 };
    for (const { kind, state, n } of rows) {
      if (kind === 'recording') counts.recordings += n;
      else {
        counts.pictures += n;
        if (state === 'waiting') counts.waiting += n;
        if (state === 'failed') counts.failed += n;
      }
    }
    return counts;
  }

  /** Forgets every capture and all text read from them. The files
   *  themselves are never touched. */
  clear(): void {
    this.db.sql.exec('DELETE FROM screenshot');
    this.search.clear();
  }

  /** Lets go of the decrypted text held for searching. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.search.close();
  }
}
