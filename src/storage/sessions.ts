// Tool sessions, kept in SQLite so History can list them and open any one
// again as it was. A session is what a tool page held in its tab (its
// link, files, options, results and steps), saved from its first real
// action on (a lookup, a run) and updated as it changes.
//
// Dropped files are saved by reference: the preload hands over each file's
// path, which is stored here under a random token, and the page only ever
// sees the token, with the file's name and size. A run resolves the token
// back to the path, so a page can never name a path of its own.
//
// A password typed in a tool is never kept: whatever a page sends, the
// values of a tool's password options are taken out before a session is
// written, and any written before this was checked were taken out once.
//
// The Offlane folder keeps a copy of History, a file for each day (see
// src/folder/history.ts). For it, each change made here is counted in the
// same write, and whoever listens is told which days changed; what is
// taken in from the folder is neither counted nor told, as it is already
// there. When History is cleared while a folder is in use, the time is
// kept with that folder's id, so nothing from before it is taken back in
// from that folder, until its days are cleared; another folder, or one let
// go of first, keeps what it holds.
//
// What is taken in from a folder is marked so: no picture is ever made
// from a path a folder's file names, as whoever wrote the folder chose it.
// Such a session shows the folder's own picture, or none.
//
// Uses Node's own node:sqlite, which Electron's Node has, so there is no
// native module to rebuild. No Electron import, so the integration tests
// can use it with plain Node.
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

import {
  dayBounds,
  dayOf,
  type DayFile,
  type DaySession,
  tokensIn,
} from '../../shared/folder/history';
import type {
  FilePreview,
  SavedFile,
  SessionInput,
  SessionMeta,
  SessionStatus,
  SessionRecord,
  SessionSummary,
} from '../../shared/types';
import { openSqlite, useWal } from './sqlite';

/** Bumped with each change to the tables; see `migrate`. */
const version = 5;

export type SessionStoreDeps = {
  /** The keys of tool `toolId`'s options that hold a password; none for a
   *  tool that has none, or isn't known. */
  secretKeys?: (toolId: string) => readonly string[];
  /** The time (ms); for tests. */
  now?: () => number;
};

/** `values` without the keys in `keys`; the same object if it has none. */
function without(values: unknown, keys: readonly string[]): unknown {
  if (typeof values !== 'object' || values === null || Array.isArray(values))
    return values;
  const found = keys.filter((key) => Object.hasOwn(values, key));
  if (found.length === 0) return values;
  const kept = { ...(values as Record<string, unknown>) };
  for (const key of found) delete kept[key];
  return kept;
}

/**
 * A session's state, of tool `toolId`, with the values of password options
 * taken out: the page's own option values, and each step's, by its own
 * tool. The same text if there were none; state that isn't what a page
 * saves is left as it is, as it holds no option values.
 */
export function withoutPasswords(
  state: string,
  toolId: string,
  keysOf: (toolId: string) => readonly string[],
): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return state;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
    return state;
  const page = parsed as Record<string, unknown>;
  let changed = false;
  const values = without(page.values, keysOf(toolId));
  if (values !== page.values) changed = true;
  let { steps } = page;
  if (Array.isArray(steps)) {
    steps = steps.map((step: unknown) => {
      const stepTool = (step as { toolId?: unknown } | null)?.toolId;
      if (typeof stepTool !== 'string') return step;
      const own = (step as { values?: unknown }).values;
      const kept = without(own, keysOf(stepTool));
      if (kept === own) return step;
      changed = true;
      return { ...(step as object), values: kept };
    });
  }
  return changed ? JSON.stringify({ ...page, values, steps }) : state;
}

/** Days of History that changed here, and whether a run of theirs just
 *  ended, as History's copy in the Offlane folder is then saved at once. */
export type HistoryChange = { days: string[]; ended: boolean };

/** A session as it comes back from the Offlane folder, checked, with its
 *  files' paths already made this Mac's. */
export type TakenSession = DaySession;

/** Where a page of History starts: just after this session in its order. */
export type SessionCursor = { updatedAt: number; rowid: number };

/**
 * The most a page of History holds, in bytes of JSON: well under what the
 * core sends in one answer (FRAME_LIMITS), as each session carries its
 * picture. One session alone may be larger, up to its picture's limit.
 */
export const SESSION_PAGE_BYTES = 256 * 1024;

/** The most sessions a page holds, however small. */
const PAGE_ROWS = 100;

type Row = {
  id: string;
  tool_id: string;
  title: string;
  summary: string;
  meta: string;
  state: string;
  created_at: number;
  updated_at: number;
  results?: string | null;
};

/** The most removals noted at once: far more than are ever waiting for
 *  the folder's copy to let them go. */
const MAX_REMOVED = 10_000;

/** How a run stands once it is over. */
const ENDED = new Set<SessionStatus>(['done', 'failed', 'cancelled']);

/** What History says of a session whose every run worked and saved
 *  nothing, in place of its tool's word: a file already as small as it
 *  gets wasn't compressed. */
export const NOTHING_SAVED = 'Nothing saved';

/** What History says of a session whose every run was undone, in place of
 *  its tool's word: what it made is in the Trash, so "Rotated" no longer
 *  holds. */
export const UNDONE = 'Undone';

export class SessionStore {
  private db: DatabaseSync;
  private listeners = new Set<(change: HistoryChange) => void>();

  constructor(
    file: string,
    private deps: SessionStoreDeps = {},
  ) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = openSqlite(file);
    // Readers never wait on the writer, and a crash never half-writes.
    useWal(this.db);
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.migrate();
  }

  /** The tables' version, as written in the file. */
  private versionNow(): number {
    return (
      this.db.prepare('PRAGMA user_version').get() as { user_version: number }
    ).user_version;
  }

  /**
   * Brings the tables up to this version. The changes are one transaction,
   * taken before the version is read again: a core killed part way leaves
   * the file as it was, to be brought up next time, and of two cores
   * opening it at once (two apps starting together) the second waits and
   * finds it done, rather than making the same change twice and failing.
   */
  private migrate() {
    if (this.versionNow() >= version) return;
    this.db.exec('BEGIN IMMEDIATE');
    let current: number;
    try {
      current = this.versionNow();
      this.upgrade(current);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    // The file written anew can't be inside a transaction, so version 4 is
    // noted only after it: a core killed between the two does it again.
    if (current < 4) {
      this.leaveNoCopies();
      this.db.exec(`PRAGMA user_version = ${version}`);
    }
  }

  /** Adds a column to `table`, unless it is there already. */
  private addColumn(table: 'sessions' | 'files', name: string, type: string) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all() as {
      name: string;
    }[];
    if (columns.some((column) => column.name === name)) return;
    this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
  }

  /** The changes from version `current`, inside migrate's transaction. */
  private upgrade(current: number) {
    if (current < 1) this.createTables();
    if (current < 2) {
      // What History shows of each session (see SessionMeta), and each
      // saved file's picture and length, made once.
      this.db.exec(`
        ALTER TABLE sessions ADD COLUMN meta TEXT NOT NULL DEFAULT '{}';
        ALTER TABLE files ADD COLUMN preview TEXT;
      `);
    }
    if (current < 3) {
      // Pictures were kept 240px wide, blurry on History's larger cards:
      // files' previews are made again, at the new size, when next asked
      // for, and each session's picture is redone once (see
      // staleThumbnails), keeping its place in History.
      this.db.exec(`
        ALTER TABLE sessions ADD COLUMN thumbnail_stale INTEGER NOT NULL DEFAULT 0;
        UPDATE sessions SET thumbnail_stale = 1
          WHERE json_extract(meta, '$.thumbnail') IS NOT NULL;
        UPDATE files SET preview = NULL;
      `);
    }
    if (current < 5) {
      // For the Offlane folder: sessions found by the day they began, the
      // results of each run that ended (by run, as paths), a count of the
      // changes made here, when History was cleared with each folder in
      // use, the sessions the person removed, until the folder's copy has
      // let them go, so none is ever taken back in from it, and which
      // sessions and files were taken in from a folder. Each part is made
      // only where missing: from before version 4, the file is noted as 3
      // until it is written anew, and a core that opens it meanwhile comes
      // here again.
      this.addColumn('sessions', 'results', 'TEXT');
      this.addColumn('sessions', 'from_folder', 'INTEGER NOT NULL DEFAULT 0');
      this.addColumn('files', 'from_folder', 'INTEGER NOT NULL DEFAULT 0');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS cleared_folders (
          folder TEXT PRIMARY KEY,
          at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS cleared_days (
          folder TEXT NOT NULL,
          day TEXT NOT NULL,
          PRIMARY KEY (folder, day)
        );
        CREATE INDEX IF NOT EXISTS sessions_by_start
          ON sessions (created_at);
        CREATE TABLE IF NOT EXISTS folder_marks (
          name TEXT PRIMARY KEY,
          value INTEGER NOT NULL
        );
        INSERT OR IGNORE INTO folder_marks (name, value) VALUES ('changes', 0);
        CREATE TABLE IF NOT EXISTS removed_sessions (
          id TEXT PRIMARY KEY,
          day TEXT NOT NULL,
          at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS removed_sessions_by_day
          ON removed_sessions (day);
      `);
    }
    if (current < 4) {
      this.forgetPasswords();
      this.db.exec('PRAGMA user_version = 3');
    } else {
      this.db.exec(`PRAGMA user_version = ${version}`);
    }
  }

  /**
   * Takes the passwords out of every session saved before they were
   * checked for; leaveNoCopies then leaves no copy behind.
   */
  private forgetPasswords() {
    const rows = this.db
      .prepare('SELECT id, tool_id, state FROM sessions')
      .all() as Pick<Row, 'id' | 'tool_id' | 'state'>[];
    const update = this.db.prepare(
      'UPDATE sessions SET state = ? WHERE id = ?',
    );
    for (const row of rows) {
      const state = this.clean(row.tool_id, row.state);
      if (state !== row.state) update.run(state, row.id);
    }
  }

  /**
   * Writes the database anew, without the pages it no longer uses, and
   * empties its journal. Always after forgetPasswords, as an earlier
   * version of a session that is clean now may still be on such a page.
   */
  private leaveNoCopies() {
    this.db.exec(
      'PRAGMA secure_delete = ON; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);',
    );
  }

  /** `state` of a session of tool `toolId`, without its passwords. */
  private clean(toolId: string, state: string): string {
    const { secretKeys } = this.deps;
    return secretKeys ? withoutPasswords(state, toolId, secretKeys) : state;
  }

  private createTables() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        tool_id TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        -- The page's tab state, as JSON.
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS sessions_by_update
        ON sessions (updated_at DESC);
      CREATE TABLE IF NOT EXISTS files (
        token TEXT PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        size INTEGER NOT NULL,
        type TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  /**
   * Adds or updates a session; it keeps the time it was first saved, and
   * its last-updated time unless its state changed.
   */
  save(input: SessionInput): SessionSummary {
    const now = this.now();
    this.counted(() => {
      // Made again since it was removed: no longer to be kept out.
      this.db
        .prepare('DELETE FROM removed_sessions WHERE id = ?')
        .run(input.id);
      const meta = this.kept(input.id, input.meta, input.state);
      return this.db
        .prepare(
          `INSERT INTO sessions
           (id, tool_id, title, summary, meta, state, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           tool_id = excluded.tool_id,
           title = excluded.title,
           summary = excluded.summary,
           meta = excluded.meta,
           state = excluded.state,
           -- Only work done in it moves it in History: a page re-saving
           -- what it was opened with (or how its runs ended, or a new
           -- picture) keeps its time.
           updated_at = CASE WHEN sessions.state = excluded.state
             THEN sessions.updated_at ELSE excluded.updated_at END`,
        )
        .run(
          input.id,
          input.toolId,
          input.title,
          input.summary,
          JSON.stringify(meta),
          this.clean(input.toolId, input.state),
          now,
          now,
        );
    });
    const saved = this.get(input.id)!;
    this.tell([saved.createdAt], false);
    return saved;
  }

  /**
   * `meta` as a page saves it for session `id`, keeping what only History
   * knows of its runs. Which of them were undone is taken from what is
   * kept, never from the page, and only for runs the page still has; once
   * that is all of them, History's word says so. Its word that nothing was
   * saved is kept where the page has the same runs as when that was said:
   * the page only knows its tool's word, and a run of its own starts over
   * with it. How many files its runs were on is counted here from `state`,
   * what the page holds, never taken from the page's word.
   */
  private kept(id: string, given: SessionMeta, state: string): SessionMeta {
    const meta = { ...given };
    delete meta.undone;
    delete meta.files;
    const files = filesRunOn(meta, state);
    if (files !== null) meta.files = files;
    const row = this.db
      .prepare('SELECT meta FROM sessions WHERE id = ?')
      .get(id) as Pick<Row, 'meta'> | undefined;
    if (!row) return meta;
    const before = parseMeta(row.meta);
    const undone = undoneOf(before).filter((run) =>
      Object.hasOwn(meta.jobs ?? {}, run),
    );
    if (undone.length > 0) {
      return {
        ...meta,
        undone,
        ...(allUndone(meta, undone) && { done: UNDONE }),
      };
    }
    if (before.done !== NOTHING_SAVED || meta.done === NOTHING_SAVED) {
      return meta;
    }
    const runs = (of: SessionMeta) => Object.keys(of.jobs ?? {}).sort();
    const same = JSON.stringify(runs(before)) === JSON.stringify(runs(meta));
    return same ? { ...meta, done: NOTHING_SAVED } : meta;
  }

  /** The latest sessions first, without their state. */
  list(limit = 500): SessionSummary[] {
    const rows = this.db
      .prepare(
        `SELECT id, tool_id, title, summary, meta, created_at, updated_at
           FROM sessions ORDER BY updated_at DESC, rowid DESC LIMIT ?`,
      )
      .all(limit) as Omit<Row, 'state'>[];
    return rows.map(summaryOf);
  }

  /**
   * One page of `list`: the sessions after `after` (null: from the latest),
   * as many as fit in `budget` bytes of JSON, and always at least one, so
   * a page never stops short of the next session however large its
   * picture. `next` is where the next page starts; null after the last.
   */
  page(
    after: SessionCursor | null,
    budget = SESSION_PAGE_BYTES,
  ): { sessions: SessionSummary[]; next: SessionCursor | null } {
    const columns = `SELECT rowid, id, tool_id, title, summary, meta,
             created_at, updated_at FROM sessions`;
    const order = 'ORDER BY updated_at DESC, rowid DESC LIMIT ?';
    const rows = (
      after
        ? this.db
            .prepare(
              `${columns} WHERE updated_at < ?
                  OR (updated_at = ? AND rowid < ?) ${order}`,
            )
            .all(after.updatedAt, after.updatedAt, after.rowid, PAGE_ROWS + 1)
        : this.db.prepare(`${columns} ${order}`).all(PAGE_ROWS + 1)
    ) as (Omit<Row, 'state'> & { rowid: number })[];
    const sessions: SessionSummary[] = [];
    let used = 0;
    let last: (typeof rows)[number] | undefined;
    for (const row of rows.slice(0, PAGE_ROWS)) {
      const summary = summaryOf(row);
      const size = Buffer.byteLength(JSON.stringify(summary));
      if (sessions.length > 0 && used + size > budget) break;
      sessions.push(summary);
      used += size;
      last = row;
    }
    const more = rows.length > sessions.length;
    return {
      sessions,
      next:
        more && last ? { updatedAt: last.updated_at, rowid: last.rowid } : null,
    };
  }

  get(id: string): SessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(id) as Row | undefined;
    if (!row) return null;
    const record: SessionRecord = { ...summaryOf(row), state: row.state };
    const results = parseResults(row.results);
    if (Object.keys(results).length > 0) record.results = results;
    return record;
  }

  /**
   * Records how run `jobId` stands in the session it belongs to, if any.
   * True when a session changed.
   */
  setJobStatus(jobId: string, status: SessionStatus): boolean {
    const key = `$.jobs."${jobId.replace(/"/g, '')}"`;
    const rows = this.counted(
      () =>
        this.db
          .prepare(
            `UPDATE sessions SET meta = json_set(meta, ?, ?)
               WHERE json_extract(meta, ?) IS NOT NULL
                 AND json_extract(meta, ?) != ?
               RETURNING created_at`,
          )
          .all(key, status, key, key, status) as { created_at: number }[],
      (found) => found.length > 0,
    );
    this.tell(
      rows.map((row) => row.created_at),
      ENDED.has(status),
    );
    return rows.length > 0;
  }

  /**
   * Notes where run `jobId`'s results are, in the session it belongs to,
   * so History can open them on another Mac, where the run isn't known.
   * True when a session changed.
   */
  setResults(jobId: string, paths: readonly string[]): boolean {
    const key = `$."${jobId.replace(/"/g, '')}"`;
    const jobKey = `$.jobs."${jobId.replace(/"/g, '')}"`;
    const kept = JSON.stringify(paths.slice(0, 1000));
    const rows = this.counted(
      () =>
        this.db
          .prepare(
            `UPDATE sessions
               SET results = json_set(COALESCE(results, '{}'), ?, json(?))
               WHERE json_extract(meta, ?) IS NOT NULL
                 AND json_extract(COALESCE(results, '{}'), ?) IS NOT json(?)
               RETURNING created_at`,
          )
          .all(key, kept, jobKey, key, kept) as { created_at: number }[],
      (found) => found.length > 0,
    );
    this.tell(
      rows.map((row) => row.created_at),
      false,
    );
    return rows.length > 0;
  }

  /**
   * Notes that run `jobId` worked and saved nothing: once every run of its
   * session has ended done with no results kept, History says so of it
   * (NOTHING_SAVED). Its status and results are to be recorded first.
   * True when a session changed.
   */
  noteNothingSaved(jobId: string): boolean {
    const key = `$.jobs."${jobId.replace(/"/g, '')}"`;
    const rows = this.counted(
      () => {
        const found = this.db
          .prepare(
            `SELECT id, meta, results, created_at FROM sessions
               WHERE json_extract(meta, ?) IS NOT NULL`,
          )
          .all(key) as Pick<Row, 'id' | 'meta' | 'results' | 'created_at'>[];
        const update = this.db.prepare(
          `UPDATE sessions SET meta = json_set(meta, '$.done', ?)
             WHERE id = ?`,
        );
        return found.filter((row) => {
          const meta = parseMeta(row.meta);
          if (meta.done === NOTHING_SAVED || !savedNothing(meta, row.results)) {
            return false;
          }
          update.run(NOTHING_SAVED, row.id);
          return true;
        });
      },
      (changed) => changed.length > 0,
    );
    this.tell(
      rows.map((row) => row.created_at),
      false,
    );
    return rows.length > 0;
  }

  /**
   * Notes that the results of runs `jobIds` were undone, in the sessions
   * they belong to: each such run is listed as undone, and once every run
   * of a session is, History says so of it (UNDONE). How each run ended
   * stays as it was. True when a session changed.
   */
  noteUndone(jobIds: readonly string[]): boolean {
    // An id that couldn't be named in a JSON path is no run's: left out,
    // so it can't fail the ones beside it.
    const runs = [...new Set(jobIds)].filter(
      (run) => typeof run === 'string' && run.length > 0 && !/["\\]/.test(run),
    );
    const rows = this.counted(
      () => {
        const holds = this.db.prepare(
          `SELECT id, meta, created_at FROM sessions
             WHERE json_extract(meta, ?) IS NOT NULL`,
        );
        const found = new Map<
          string,
          Pick<Row, 'id' | 'meta' | 'created_at'>
        >();
        for (const run of runs) {
          const key = `$.jobs."${run}"`;
          for (const row of holds.all(key) as Pick<
            Row,
            'id' | 'meta' | 'created_at'
          >[]) {
            found.set(row.id, row);
          }
        }
        const list = this.db.prepare(
          `UPDATE sessions SET meta = json_set(meta, '$.undone', json(?))
             WHERE id = ?`,
        );
        const word = this.db.prepare(
          `UPDATE sessions SET meta = json_set(meta, '$.done', ?)
             WHERE id = ?`,
        );
        return [...found.values()].filter((row) => {
          const meta = parseMeta(row.meta);
          const before = undoneOf(meta);
          const added = runs.filter(
            (run) =>
              Object.hasOwn(meta.jobs ?? {}, run) && !before.includes(run),
          );
          if (added.length === 0) return false;
          const undone = [...before, ...added];
          list.run(JSON.stringify(undone), row.id);
          if (allUndone(meta, undone)) word.run(UNDONE, row.id);
          return true;
        });
      },
      (changed) => changed.length > 0,
    );
    this.tell(
      rows.map((row) => row.created_at),
      false,
    );
    return rows.length > 0;
  }

  /** Sessions whose picture is to be made again, with their state. */
  staleThumbnails(): { id: string; state: string }[] {
    // Never one taken in from a folder: its picture would be made from
    // paths the folder named.
    return this.db
      .prepare(
        'SELECT id, state FROM sessions WHERE thumbnail_stale = 1 AND from_folder = 0',
      )
      .all() as { id: string; state: string }[];
  }

  /**
   * Gives a session a new picture (or, with null, keeps the one it has)
   * and marks it done, without moving it in History.
   */
  setThumbnail(id: string, thumbnail: string | null) {
    const rows = this.counted(
      () =>
        this.db
          .prepare(
            `UPDATE sessions SET thumbnail_stale = 0,
               meta = CASE WHEN ? IS NULL THEN meta
                 ELSE json_set(meta, '$.thumbnail', ?) END
             WHERE id = ?
             RETURNING created_at`,
          )
          .all(thumbnail, thumbnail, id) as { created_at: number }[],
      (found) => found.length > 0 && thumbnail !== null,
    );
    if (thumbnail !== null) {
      this.tell(
        rows.map((row) => row.created_at),
        false,
      );
    }
  }

  /** A saved file's preview, if it has been made. */
  preview(token: string): FilePreview | null {
    const row = this.db
      .prepare('SELECT preview FROM files WHERE token = ?')
      .get(token) as { preview: string | null } | undefined;
    return row?.preview ? (JSON.parse(row.preview) as FilePreview) : null;
  }

  setPreview(token: string, preview: FilePreview) {
    this.db
      .prepare('UPDATE files SET preview = ? WHERE token = ?')
      .run(JSON.stringify(preview), token);
  }

  /** Removes a session, noting in the same write that the person removed
   *  it, so the Offlane folder's copy never brings it back. */
  remove(id: string) {
    const rows = this.counted(
      () => {
        const found = this.db
          .prepare('DELETE FROM sessions WHERE id = ? RETURNING created_at')
          .all(id) as { created_at: number }[];
        for (const row of found) this.noteRemoved(id, dayOf(row.created_at));
        return found;
      },
      (found) => found.length > 0,
    );
    this.tell(
      rows.map((row) => row.created_at),
      false,
    );
  }

  /**
   * Forgets every session, and the files they referred to. With `folder`,
   * the id of the Offlane folder in use, the time is kept for it, so that
   * nothing from before it is taken back in from that folder, even if a
   * stop comes before its copy is cleared. Without one, nothing is kept.
   */
  clear(folder: string | null = null) {
    this.counted(() => {
      if (folder !== null) {
        // The days that folder may hold from before, until each is cleared
        // there.
        const note = this.db.prepare(
          'INSERT OR IGNORE INTO cleared_days (folder, day) VALUES (?, ?)',
        );
        for (const day of this.days()) note.run(folder, day);
      }
      this.db.exec(
        'DELETE FROM sessions; DELETE FROM files; DELETE FROM removed_sessions;',
      );
      if (folder === null) return;
      this.db
        .prepare(
          `INSERT INTO cleared_folders (folder, at) VALUES (?, ?)
             ON CONFLICT (folder) DO UPDATE SET
               at = max(cleared_folders.at, excluded.at)`,
        )
        .run(folder, this.now());
    });
    // Gives the space back to the disk; deleted rows otherwise keep it. In
    // WAL mode the compacted pages land in the -wal file first, so it is
    // checkpointed and truncated too.
    this.db.exec('VACUUM; PRAGMA wal_checkpoint(TRUNCATE);');
  }

  /**
   * A token for a file the user dropped or picked; the same file always
   * gets the same token. `filePath` should come from the preload, never
   * from the page.
   */
  addFile(
    filePath: string,
    file: { name: string; size: number; type: string },
  ): SavedFile {
    const existing = this.db
      .prepare('SELECT token FROM files WHERE path = ?')
      .get(filePath) as { token: string } | undefined;
    const token = existing?.token ?? randomUUID();
    this.db
      .prepare(
        `INSERT INTO files (token, path, name, size, type, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (path) DO UPDATE SET
           name = excluded.name, size = excluded.size, type = excluded.type,
           -- Chosen by the person here now, not only named by a folder.
           from_folder = 0,
           -- A file that has changed gets a new preview.
           preview = CASE WHEN files.size = excluded.size
             THEN files.preview ELSE NULL END`,
      )
      .run(token, filePath, file.name, file.size, file.type, this.now());
    return {
      kind: 'saved-file',
      token,
      name: file.name,
      size: file.size,
      type: file.type,
    };
  }

  /** Where a saved file's token points, or null for an unknown token. */
  filePath(token: string): string | null {
    const row = this.db
      .prepare('SELECT path FROM files WHERE token = ?')
      .get(token) as { path: string } | undefined;
    return row?.path ?? null;
  }

  /** A saved file's path to make its preview from, or null: never for one
   *  only an Offlane folder's file named, as its writer chose the path. */
  previewPath(token: string): string | null {
    const row = this.db
      .prepare('SELECT path FROM files WHERE token = ? AND from_folder = 0')
      .get(token) as { path: string } | undefined;
    return row?.path ?? null;
  }

  close() {
    this.db.close();
  }

  // ---- For History's copy in the Offlane folder

  /** Calls `listener` after each change made here, with the days it
   *  touched; gives what stops it. */
  listen(listener: (change: HistoryChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** How many changes were made here, raised in the same write as each. */
  changeCount(): number {
    const row = this.db
      .prepare("SELECT value FROM folder_marks WHERE name = 'changes'")
      .get() as { value: number } | undefined;
    return row?.value ?? 0;
  }

  /** When History was last cleared with `folder` in use (ms), or null:
   *  never, or since let go of, or no folder. */
  clearedAt(folder: string | null): number | null {
    if (folder === null) return null;
    const row = this.db
      .prepare('SELECT at FROM cleared_folders WHERE folder = ?')
      .get(folder) as { at: number } | undefined;
    return row?.at ?? null;
  }

  /** The days `folder` may still hold from before History was cleared
   *  with it in use. */
  clearedDays(folder: string): string[] {
    const rows = this.db
      .prepare('SELECT day FROM cleared_days WHERE folder = ? ORDER BY day')
      .all(folder) as { day: string }[];
    return rows.map((row) => row.day);
  }

  /**
   * Notes whether `folder`'s copy of `day` may still hold a session from
   * before History was cleared with it in use. Once none may, the time of
   * clearing is let go of: that folder's days are cleared.
   */
  clearedDay(folder: string, day: string, holds: boolean): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (holds) {
        this.db
          .prepare(
            'INSERT OR IGNORE INTO cleared_days (folder, day) VALUES (?, ?)',
          )
          .run(folder, day);
      } else {
        this.db
          .prepare('DELETE FROM cleared_days WHERE folder = ? AND day = ?')
          .run(folder, day);
      }
      this.db
        .prepare(
          `DELETE FROM cleared_folders WHERE folder = ? AND NOT EXISTS
             (SELECT 1 FROM cleared_days WHERE folder = ?)`,
        )
        .run(folder, folder);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Lets go of every removal noted: the folder they were kept out of is
   *  no longer in use, and another must keep what it holds. */
  forgetAllRemoved(): void {
    this.db.exec('DELETE FROM removed_sessions');
  }

  /** Every day a session began on, in order. */
  days(): string[] {
    const rows = this.db
      .prepare('SELECT created_at FROM sessions ORDER BY created_at')
      .all() as { created_at: number }[];
    return [...new Set(rows.map((row) => dayOf(row.created_at)))];
  }

  /** The day session `id` began on, or null where there is none. */
  dayOfSession(id: string): string | null {
    const row = this.db
      .prepare('SELECT created_at FROM sessions WHERE id = ?')
      .get(id) as { created_at: number } | undefined;
    return row ? dayOf(row.created_at) : null;
  }

  /** How many sessions began on `day`. */
  countInDay(day: string): number {
    const bounds = dayBounds(day);
    if (!bounds) return 0;
    const row = this.db
      .prepare(
        'SELECT count(*) AS n FROM sessions WHERE created_at >= ? AND created_at < ?',
      )
      .get(bounds.start, bounds.end) as { n: number };
    return row.n;
  }

  /** The sessions that began on `day`, whole, and every file they could
   *  name: those of the files table their states name. */
  inDay(day: string): { sessions: DaySession[]; files: DayFile[] } {
    const bounds = dayBounds(day);
    if (!bounds) return { sessions: [], files: [] };
    const rows = this.db
      .prepare(
        `SELECT id, tool_id, title, summary, meta, state, created_at,
                updated_at, results
           FROM sessions WHERE created_at >= ? AND created_at < ?
           ORDER BY created_at, id`,
      )
      .all(bounds.start, bounds.end) as Row[];
    const sessions = rows.map((row): DaySession => ({
      id: row.id,
      toolId: row.tool_id,
      title: row.title,
      summary: row.summary,
      meta: parseMeta(row.meta) as Record<string, unknown>,
      state: row.state,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      results: parseResults(row.results),
    }));
    const tokens = new Set<string>();
    for (const session of sessions) {
      for (const token of tokensIn(session.state)) tokens.add(token);
    }
    const lookUp = this.db.prepare(
      'SELECT token, path, name, size, type FROM files WHERE token = ?',
    );
    const files: DayFile[] = [];
    for (const token of tokens) {
      const file = lookUp.get(token) as DayFile | undefined;
      if (file) files.push(file);
    }
    return { sessions, files };
  }

  /**
   * Deletes, of the sessions that began on `day`, those the person removed
   * and any from before History was last cleared with `folder` in use:
   * never one made since. True when any was there. Counted, and not told:
   * it is the deletion of the day itself, which whoever asked for it is
   * making.
   */
  removeInDay(day: string, folder: string | null = null): boolean {
    const bounds = dayBounds(day);
    if (!bounds) return false;
    const cleared = this.clearedAt(folder) ?? -1;
    const rows = this.counted(
      () =>
        this.db
          .prepare(
            `DELETE FROM sessions
               WHERE created_at >= ? AND created_at < ?
                 AND (created_at <= ?
                   OR id IN (SELECT id FROM removed_sessions WHERE day = ?))
               RETURNING created_at`,
          )
          .all(bounds.start, bounds.end, cleared, day) as {
          created_at: number;
        }[],
      (found) => found.length > 0,
    );
    return rows.length > 0;
  }

  /** The sessions of `day` the person removed, as still noted. */
  removedIn(day: string): string[] {
    const rows = this.db
      .prepare('SELECT id FROM removed_sessions WHERE day = ? ORDER BY id')
      .all(day) as { id: string }[];
    return rows.map((row) => row.id);
  }

  /** Lets go of the removals noted for `day` that the folder's copy of it
   *  no longer holds: there is nothing left there to keep out. */
  forgetRemoved(day: string, stillHeld: readonly string[]): void {
    this.db
      .prepare(
        `DELETE FROM removed_sessions WHERE day = ?
           AND id NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(day, JSON.stringify(stillHeld));
  }

  /**
   * Takes sessions in from the Offlane folder `folder` (its id), with the
   * files they name, in one write, neither counted nor told. A session
   * already here is kept as it is, and one the person removed, or from
   * before History was last cleared with that folder in use, is left out.
   * What is taken in is marked as from a folder, and no picture is made
   * for it. A file whose path is here already keeps its
   * token, and the sessions taken in are made to name it by that one.
   * Gives how many sessions were taken in, and how many were left out as
   * removed or cleared.
   */
  takeIn(
    sessions: readonly TakenSession[],
    files: readonly DayFile[],
    folder: string | null = null,
  ): { added: number; removed: number } {
    const before = this.clearedAt(folder);
    let added = 0;
    let removed = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const exists = this.db.prepare('SELECT 1 FROM sessions WHERE id = ?');
      const wasRemoved = this.db.prepare(
        'SELECT 1 FROM removed_sessions WHERE id = ?',
      );
      const taking = sessions.filter((session) => {
        if (
          (before !== null && session.createdAt <= before) ||
          wasRemoved.get(session.id)
        ) {
          removed += 1;
          return false;
        }
        return !exists.get(session.id);
      });
      // Only the files the sessions taken in name, so nothing of one left
      // out stays behind. Each keeps its token, unless its path is here
      // under another, or its token names another path here.
      const named = new Set(
        taking.flatMap((session) => tokensIn(session.state)),
      );
      const tokens = new Map<string, string>();
      const byPath = this.db.prepare('SELECT token FROM files WHERE path = ?');
      const byToken = this.db.prepare('SELECT path FROM files WHERE token = ?');
      const addFile = this.db.prepare(
        `INSERT INTO files
           (token, path, name, size, type, created_at, from_folder)
           VALUES (?, ?, ?, ?, ?, ?, 1)`,
      );
      const now = this.now();
      for (const file of files) {
        if (!named.has(file.token) || tokens.has(file.token)) continue;
        const here = byPath.get(file.path) as { token: string } | undefined;
        if (here) {
          tokens.set(file.token, here.token);
          continue;
        }
        const token = byToken.get(file.token) ? randomUUID() : file.token;
        addFile.run(token, file.path, file.name, file.size, file.type, now);
        tokens.set(file.token, token);
      }
      const add = this.db.prepare(
        `INSERT INTO sessions
           (id, tool_id, title, summary, meta, state, created_at, updated_at,
            results, from_folder)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      );
      for (const session of taking) {
        const state = this.clean(
          session.toolId,
          renameTokens(session.state, tokens),
        );
        const results =
          Object.keys(session.results).length > 0
            ? JSON.stringify(session.results)
            : null;
        add.run(
          session.id,
          session.toolId,
          session.title,
          session.summary,
          JSON.stringify(session.meta),
          state,
          session.createdAt,
          session.updatedAt,
          results,
        );
        added += 1;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { added, removed };
  }

  /**
   * Runs `write` in one transaction with a raise of the count of changes,
   * when `changed` says it changed something (always, without it).
   */
  private counted<T>(write: () => T, changed?: (result: T) => boolean): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = write();
      if (!changed || changed(result)) {
        this.db.exec(
          "UPDATE folder_marks SET value = value + 1 WHERE name = 'changes'",
        );
      }
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  /** Notes a removal by the person, within a write under way. Only the
   *  latest MAX_REMOVED are kept, so the note can't grow without end. */
  private noteRemoved(id: string, day: string): void {
    this.db
      .prepare(
        `INSERT INTO removed_sessions (id, day, at) VALUES (?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET day = excluded.day, at = excluded.at`,
      )
      .run(id, day, this.now());
    this.db
      .prepare(
        `DELETE FROM removed_sessions WHERE id NOT IN
           (SELECT id FROM removed_sessions ORDER BY at DESC LIMIT ?)`,
      )
      .run(MAX_REMOVED);
  }

  /** Tells each listener which days changed, by their sessions' start. */
  private tell(starts: readonly number[], ended: boolean): void {
    if (starts.length === 0 || this.listeners.size === 0) return;
    const days = [...new Set(starts.map(dayOf))];
    for (const listener of this.listeners) {
      try {
        listener({ days, ended });
      } catch (error) {
        console.error('[sessions] a listener failed:', error);
      }
    }
  }
}

/**
 * Whether every run of a session with `meta` and the results kept as
 * `results` ended done, with none of them having saved anything: each has
 * its results noted, and none holds a file.
 */
function savedNothing(meta: SessionMeta, results: string | null | undefined) {
  const jobs = Object.entries(meta.jobs ?? {});
  if (jobs.length === 0 || jobs.some(([, status]) => status !== 'done')) {
    return false;
  }
  let kept: unknown;
  try {
    kept = JSON.parse(results ?? '{}');
  } catch {
    return false;
  }
  if (typeof kept !== 'object' || kept === null || Array.isArray(kept)) {
    return false;
  }
  return jobs.every(([job]) => {
    const paths: unknown = Object.hasOwn(kept, job)
      ? (kept as Record<string, unknown>)[job]
      : undefined;
    return Array.isArray(paths) && paths.length === 0;
  });
}

/**
 * How many files the runs of a session with `meta` were on, where that is
 * fewer than its runs: the files its page holds (`state`, as a tool's page
 * keeps it), each of which may have been run more than once. Null where
 * the runs say it already (a run to a file, or one run on several), or
 * where the page holds no list of files, as a download's doesn't.
 */
function filesRunOn(meta: SessionMeta, state: string): number | null {
  const runs = Object.keys(meta.jobs ?? {}).length;
  if (runs < 2) return null;
  let held: unknown;
  try {
    held = JSON.parse(state);
  } catch {
    return null;
  }
  const items: unknown =
    typeof held === 'object' && held !== null && !Array.isArray(held)
      ? (held as Record<string, unknown>).items
      : undefined;
  return Array.isArray(items) && items.length > 0 && items.length < runs
    ? items.length
    : null;
}

/** The runs `meta` lists as undone; none where it lists none, or what is
 *  kept there isn't a list of ids. */
function undoneOf(meta: SessionMeta): string[] {
  const kept: unknown = meta.undone;
  return Array.isArray(kept)
    ? kept.filter((run): run is string => typeof run === 'string')
    : [];
}

/** Whether a session with `meta` has runs, and `undone` names them all. */
function allUndone(meta: SessionMeta, undone: readonly string[]): boolean {
  const runs = Object.keys(meta.jobs ?? {});
  return runs.length > 0 && runs.every((run) => undone.includes(run));
}

/** A session's results, by run, as kept; only well-formed entries. */
function parseResults(
  text: string | null | undefined,
): Record<string, string[]> {
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return {};
  }
  const results: Record<string, string[]> = {};
  for (const [job, paths] of Object.entries(parsed)) {
    if (!Array.isArray(paths)) continue;
    const kept = paths.filter(
      (each): each is string => typeof each === 'string',
    );
    if (kept.length > 0) results[job] = kept;
  }
  return results;
}

/**
 * A page's state with saved files' tokens renamed as `tokens` says: those
 * of `saved-file` objects only, so nothing else in it is touched. The same
 * text when none is renamed.
 */
function renameTokens(state: string, tokens: ReadonlyMap<string, string>) {
  if (![...tokens].some(([from, to]) => from !== to)) return state;
  let parsed: unknown;
  try {
    parsed = JSON.parse(state);
  } catch {
    return state;
  }
  let changed = false;
  const stack: unknown[] = [parsed];
  while (stack.length > 0) {
    const value = stack.pop();
    if (typeof value !== 'object' || value === null) continue;
    if (!Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (record.kind === 'saved-file' && typeof record.token === 'string') {
        const to = tokens.get(record.token);
        if (to !== undefined && to !== record.token) {
          record.token = to;
          changed = true;
        }
      }
    }
    for (const child of Object.values(value)) stack.push(child);
  }
  return changed ? JSON.stringify(parsed) : state;
}

const summaryOf = (row: Omit<Row, 'state'>): SessionSummary => ({
  id: row.id,
  toolId: row.tool_id,
  title: row.title,
  summary: row.summary,
  meta: parseMeta(row.meta),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

function parseMeta(text: string): SessionMeta {
  try {
    const meta = JSON.parse(text) as unknown;
    return meta && typeof meta === 'object' ? (meta as SessionMeta) : {};
  } catch {
    return {};
  }
}
