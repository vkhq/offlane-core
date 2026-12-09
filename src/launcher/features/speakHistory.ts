// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's history and statistics: what was said and typed, kept in
// the launcher's encrypted database (see launcher/db.ts) while the person
// wants it kept, and how many words were spoken each day. The one owner of
// both tables.
//
// What was said is sealed whole, with the app it went to and the engine
// that wrote it. Searching it needs it decrypted, so a search index is made
// in memory the first time something is searched for, and never written
// anywhere. Turning the history off deletes every entry, and the space they
// took is given back to the disk, so nothing of them is left in the file.
//
// A day's counts are plain: they say how much was spoken, never what. They
// are kept whether the history is or not, until the person clears them.
//
// The rules are pure, in shared/launcher/speakHistory.ts. No Electron
// import, so the tests run it on a database of their own.
import {
  countWords,
  isSpokenId,
  keptText,
  type SpeakDay,
  speakDayOf,
  type SpeakStats,
  speakStats,
  SPOKEN_MOST,
  SPOKEN_PAGE,
  SPOKEN_PAGE_MAX,
  type SpokenEntry,
  type SpokenPage,
} from '../../../shared/launcher/speakHistory';
import type { LauncherDatabase } from '../database';
import { type LauncherDb, openSearchIndex, type SearchIndex } from '../db';
import type { SpeakTyped } from './speakTyping';

/** Its name as a user of the database. */
const USER = 'speak-history';

const UNREADABLE =
  'What Speak to Type kept couldn’t be decrypted. It may be damaged, or its key replaced. Settings › Launcher can reset it.';

export interface SpeakHistoryDeps {
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
  /** Whether what was said is kept, as the person chose. */
  keep: () => boolean;
  now?: () => number;
  /** The person's time zone, which days are counted in. */
  timeZone?: () => string;
  log?: (message: string) => void;
  /** The most entries kept; SPOKEN_MOST unless a test wants fewer. */
  most?: number;
}

/** What is sealed of one entry. */
interface Sealed {
  text: string;
  app: SpokenEntry['app'];
  engine: string;
}

interface Row {
  id: number;
  at: number;
  ms: number;
  words: number;
  body: Uint8Array;
}

export class SpeakHistory {
  private db: LauncherDb | null = null;
  /** Made the first time something is searched for, then kept up to date
   *  while the database is open. */
  private index: SearchIndex | null = null;
  /** Opening under way, so callers share it. */
  private opening: Promise<LauncherDb | null> | null = null;

  constructor(private readonly deps: SpeakHistoryDeps) {
    // Erased with everything else in the database: nothing read is kept.
    deps.database.onErase(() => this.drop());
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private timeZone(): string {
    return (
      this.deps.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    );
  }

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[speak] ${message}`);
  }

  // ---- Opening and letting go

  /** Lets go of the database and forgets what was read. The next call
   *  opens it again. */
  stop(): void {
    if (this.db) this.deps.database.release(USER);
    this.drop();
  }

  private drop(): void {
    this.db = null;
    this.index?.close();
    this.index = null;
  }

  /**
   * The database, open; made only with `create`. Null where there is none
   * and none is to be made. Throws where it can't be read, saying why.
   */
  private async ready(
    create: boolean,
    again = false,
  ): Promise<LauncherDb | null> {
    if (this.db) return this.db;
    const db = await (this.opening ??= this.deps.database
      .open(USER, { create })
      .finally(() => {
        this.opening = null;
      }));
    if (db) {
      this.db = db;
      return db;
    }
    const status = this.deps.database.state();
    if (status.state === 'failed') {
      throw new Error(`${status.message} Settings › Launcher can reset it.`);
    }
    // One that opened without making the database while this wanted it
    // made, or the database erased as it opened: once more, making it.
    if (create && !again) return this.ready(true, true);
    return null;
  }

  // ---- Keeping

  /**
   * Notes what was said and typed: always in the day's counts, and in the
   * history while the person keeps one. Never throws: what was typed is
   * typed whatever happens here.
   */
  async add(said: SpeakTyped): Promise<void> {
    try {
      const db = await this.ready(true);
      if (!db) return;
      const words = countWords(said.text);
      if (words === 0) return;
      const ms = Math.max(0, Math.round(said.ms));
      const day = speakDayOf(said.at, this.timeZone());
      const kept = db.transaction(() => {
        db.sql
          .prepare(
            `INSERT INTO speech_day (day, words, goes, ms) VALUES (?, ?, 1, ?)
             ON CONFLICT (day) DO UPDATE SET words = words + excluded.words,
               goes = goes + 1, ms = ms + excluded.ms`,
          )
          .run(day, words, ms);
        // Asked again now, after the wait: turned off meanwhile, nothing
        // of what was said is kept.
        if (!this.deps.keep()) return null;
        const text = keptText(said.text);
        const sealed: Sealed = { text, app: said.app, engine: said.engine };
        const { lastInsertRowid } = db.sql
          .prepare(
            'INSERT INTO speech (at, ms, words, body) VALUES (?, ?, ?, ?)',
          )
          .run(said.at, ms, words, db.seal(JSON.stringify(sealed)));
        return { id: Number(lastInsertRowid), text, gone: this.trim(db) };
      });
      // The index learns of it once it is written, never before.
      if (kept && this.index) {
        this.index.set(kept.id, kept.text);
        for (const id of kept.gone) this.index.remove(id);
      }
    } catch (error) {
      this.log(`What was said couldn’t be kept: ${describe(error)}`);
    }
  }

  /** Lets the oldest go, past the most that are kept; their ids. */
  private trim(db: LauncherDb): number[] {
    const old = db.sql
      .prepare('SELECT id FROM speech ORDER BY id DESC LIMIT -1 OFFSET ?')
      .all(this.deps.most ?? SPOKEN_MOST) as { id: number }[];
    if (old.length === 0) return [];
    db.sql.prepare('DELETE FROM speech WHERE id <= ?').run(old[0].id);
    return old.map(({ id }) => id);
  }

  // ---- Reading

  /**
   * A page of the history, the newest first: those before entry `before`,
   * if given, and those with every word of `query`, if given. An entry that
   * can't be decrypted is left out.
   */
  async page({
    before,
    query,
    limit = SPOKEN_PAGE,
  }: {
    before?: number;
    query?: string;
    limit?: number;
  }): Promise<SpokenPage> {
    const size = Math.max(1, Math.min(SPOKEN_PAGE_MAX, Math.floor(limit)));
    const db = await this.ready(false);
    if (!db) return { entries: [], more: false };
    const found = query ? this.searchIndex(db).search(query) : null;
    let rows: Row[];
    if (found) {
      const ids = [...found]
        .filter((id) => before === undefined || id < before)
        .sort((a, b) => b - a)
        .slice(0, size + 1);
      const read = db.sql.prepare(
        'SELECT id, at, ms, words, body FROM speech WHERE id = ?',
      );
      rows = ids.flatMap((id) => {
        const row = read.get(id) as Row | undefined;
        return row ? [row] : [];
      });
    } else {
      rows = db.sql
        .prepare(
          'SELECT id, at, ms, words, body FROM speech WHERE id < ? ORDER BY id DESC LIMIT ?',
        )
        .all(before ?? Number.MAX_SAFE_INTEGER, size + 1) as unknown as Row[];
    }
    const more = rows.length > size;
    const entries = rows.slice(0, size).flatMap((row) => {
      const entry = this.entryOf(db, row);
      return entry ? [entry] : [];
    });
    if (rows.length > 0 && entries.length === 0) throw new Error(UNREADABLE);
    return { entries, more };
  }

  private entryOf(db: LauncherDb, row: Row): SpokenEntry | null {
    try {
      const sealed = JSON.parse(db.unseal(row.body).toString()) as Sealed;
      return {
        id: row.id,
        text: sealed.text,
        app: sealed.app,
        at: row.at,
        ms: row.ms,
        words: row.words,
        engine: sealed.engine,
      };
    } catch (error) {
      this.log(`An entry couldn’t be decrypted: ${describe(error)}`);
      return null;
    }
  }

  /** The search index, made from every entry the first time. */
  private searchIndex(db: LauncherDb): SearchIndex {
    if (this.index) return this.index;
    const rows = db.sql
      .prepare('SELECT id, at, ms, words, body FROM speech')
      .all() as unknown as Row[];
    const texts = rows.flatMap((row) => {
      const entry = this.entryOf(db, row);
      return entry ? [{ id: entry.id, text: entry.text }] : [];
    });
    this.index = openSearchIndex(texts);
    return this.index;
  }

  // ---- Forgetting

  /** Deletes one entry; whether it was there. `id` is untrusted. */
  async remove(id: unknown): Promise<boolean> {
    if (!isSpokenId(id)) return false;
    const db = await this.ready(false);
    if (!db) return false;
    const { changes } = db.sql
      .prepare('DELETE FROM speech WHERE id = ?')
      .run(id);
    this.index?.remove(id);
    return Number(changes) > 0;
  }

  /**
   * Deletes every entry, and gives the space they took back to the disk,
   * so nothing of them is left in the file: for clearing it, and for
   * turning it off. The day's counts stay.
   */
  async clear(): Promise<void> {
    const db = await this.ready(false);
    if (!db) return;
    const had = db.sql.prepare('SELECT 1 FROM speech LIMIT 1').get();
    db.sql.exec('DELETE FROM speech');
    this.index?.clear();
    if (had) db.compact();
  }

  // ---- Statistics

  /** How much was spoken, today, this week and in all, and each day. */
  async stats(): Promise<SpeakStats> {
    const today = speakDayOf(this.now(), this.timeZone());
    const db = await this.ready(false);
    if (!db) return speakStats([], today);
    const days = db.sql
      .prepare('SELECT day, words, goes, ms FROM speech_day')
      .all() as unknown as SpeakDay[];
    return speakStats(days, today);
  }

  /** Forgets how much was spoken; what was said stays. */
  async clearStats(): Promise<SpeakStats> {
    const db = await this.ready(false);
    if (db) db.sql.exec('DELETE FROM speech_day');
    return this.stats();
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
