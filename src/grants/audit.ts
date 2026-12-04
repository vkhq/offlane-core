// SPDX-License-Identifier: GPL-3.0-or-later
// What each AI app did, kept so the person can see it afterwards:
// `userData/core/audit.db`, readable by the person alone, holding a month.
// A call that does something (runs a tool, cancels, downloads) is written
// in full: when, which grant, the method, the tool, the files it named and
// how it ended. A call that only reads is counted, by grant, method and day,
// so a client that asks for its job's status every second doesn't fill the
// log. Anything that fails, or is refused, is written in full whatever it
// was, as that is what the person would look for.
//
// An access key is never written: anything shaped like one is taken out of
// every field before it reaches the file, a path included. Text a tool made
// never comes here at all: an entry has no field for it.
//
// Only Offlane's own app reads the log, through `audit.list`, which needs
// `grants.manage`; no AI app may read even its own entries.
//
// Uses Node's own node:sqlite, as History does. No Electron import.
import { chmodSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';

import { GrantError, isGrantId } from '../../shared/core/grants';
import { defineMethod, type AuditEntry, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import { openSqlite, useWal } from '../storage/sqlite';
import type { Principal } from '../../shared/core/principal';

/** How long entries are kept: a month, give or take its length. */
export const AUDIT_KEEP_MS = 31 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** Entries a grant may write before its share is trimmed again. */
const trimEvery = 256;

/** How often old entries are looked for while the core runs. */
const PRUNE_EVERY_MS = 60 * 60 * 1000;

export const auditLimits = {
  /** Files kept for one entry; more are counted, not named. */
  inputs: 32,
  /** Characters kept of one path. */
  input: 1024,
  /** Characters kept of all of one entry's paths together, so a grant
   *  sending long names as fast as it may can't fill the disk. */
  inputsTotal: 8192,
  /** Entries kept for one grant; its oldest go first, so one AI app's
   *  flood never pushes another's entries out. */
  perGrant: 10_000,
  /** Characters in a method's name or a tool's id. */
  name: 64,
  /** Entries `audit.list` gives at most, newest first. */
  list: 1000,
} as const;

/** One thing a grant did, as the log keeps it and the app is shown it. */
export type AuditRecord = {
  at: number;
  grant: string;
  method: string;
  tool: string | null;
  inputs: string[];
  /** Files the call named beyond those kept. */
  moreInputs: number;
  outcome: AuditEntry['outcome'];
};

/** How often a grant read something on one day. */
export type AuditReads = {
  grant: string;
  /** The day's start, UTC, in milliseconds. */
  day: number;
  method: string;
  count: number;
};

export type AuditList = {
  /** Newest first. */
  entries: AuditRecord[];
  reads: AuditReads[];
  /** Whether there were more entries than were given. */
  more: boolean;
};

export type AuditQuery = { grant?: string; since?: number };

export type AuditLogOptions = {
  /** Where the log is kept: `userData/core/audit.db`. */
  file: string;
  now?: () => number;
  /** How long entries are kept; a month unless given. */
  keepMs?: number;
  /** Where a problem with the file is noted. Never given a key or a path. */
  log?: (message: string) => void;
};

/**
 * The last words of methods that only read: a call to one of these that
 * went well, named no file and ran no tool is counted, not written. Any
 * other verb is written in full, so a method added later is recorded until
 * someone decides it only reads.
 */
const readVerbs = new Set([
  'get',
  'list',
  'status',
  'outputs',
  'outputText',
  'options',
  'describe',
]);

/** Whether an entry is a plain read, counted rather than written. */
export function onlyReads(entry: AuditEntry): boolean {
  return (
    entry.outcome === 'done' &&
    entry.tool === undefined &&
    (entry.inputs === undefined || entry.inputs.length === 0) &&
    readVerbs.has(entry.method.slice(entry.method.lastIndexOf('.') + 1))
  );
}

/** Anything shaped like an access key, even cut short or run into other
 *  text, so a path that holds one can't carry it into the log. */
const keyLike = /olk_[A-Za-z0-9_-]*/g;

const keyRemoved = '[key removed]';

/** `text` with no key in it, and no longer than `max` characters. A key cut
 *  in half by the limit is still taken out, as the cut is made first. */
export function withoutKeys(text: string, max: number): string {
  return text.slice(0, max).replace(keyLike, keyRemoved);
}

const outcomes = new Set<AuditEntry['outcome']>(['done', 'failed', 'refused']);

/** A tool's id or a method's name, as stored: short, plain, and without a
 *  key, or null when it isn't text. */
function shortName(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  return withoutKeys(value, auditLimits.name);
}

/**
 * An entry as it will be stored, from what a method gave: every field
 * checked and cut to size, keys taken out. Methods are the core's own code,
 * but the paths in them came from an AI app, so they are untrusted all the
 * same. Null for an entry that names no method or no known outcome.
 */
export function cleanEntry(
  entry: AuditEntry,
): Omit<AuditRecord, 'at' | 'grant'> | null {
  const method = shortName(entry?.method);
  if (method === null || !outcomes.has(entry.outcome)) return null;
  const given = Array.isArray(entry.inputs) ? entry.inputs : [];
  const inputs: string[] = [];
  let total = 0;
  for (const input of given.slice(0, auditLimits.inputs)) {
    const kept =
      typeof input === 'string' ? withoutKeys(input, auditLimits.input) : '';
    total += kept.length;
    if (total > auditLimits.inputsTotal) break;
    inputs.push(kept);
  }
  return {
    method,
    tool: shortName(entry.tool),
    inputs,
    moreInputs: Math.max(0, given.length - inputs.length),
    outcome: entry.outcome,
  };
}

/** A plain object's own fields, or a refusal. */
function object(raw: unknown): Record<string, unknown> {
  const given = raw ?? {};
  const proto =
    typeof given === 'object' ? Object.getPrototypeOf(given) : undefined;
  if (proto !== Object.prototype && proto !== null) {
    throw new GrantError('Invalid request.');
  }
  return given as Record<string, unknown>;
}

/** `audit.list`'s params: an optional grant id and an optional time, and
 *  nothing else. */
export function parseAuditQuery(raw: unknown): AuditQuery {
  const { grant, since, ...rest } = object(raw);
  if (Object.keys(rest).length > 0) throw new GrantError('Invalid request.');
  const query: AuditQuery = {};
  if (grant !== undefined) {
    if (!isGrantId(grant)) throw new GrantError('Invalid request.');
    query.grant = grant;
  }
  if (since !== undefined) {
    if (typeof since !== 'number' || !Number.isSafeInteger(since) || since < 0)
      throw new GrantError('Invalid request.');
    query.since = since;
  }
  return query;
}

/** SQLite's own codes for a file that isn't a database, or is broken. */
const damagedCodes = new Set([11, 26]);

/** Whether opening failed because the file is damaged, not because of the
 *  disk or the folder: only then is it set aside. */
const damaged = (error: unknown): boolean =>
  damagedCodes.has((error as { errcode?: unknown } | null)?.errcode as number);

type EntryRow = {
  at: number;
  grant_id: string;
  method: string;
  tool: string | null;
  inputs: string;
  more_inputs: number;
  outcome: string;
};

type ReadRow = { grant_id: string; day: number; method: string; count: number };

/** A stored list of paths, or none if the row was damaged. */
function storedInputs(text: string): string[] {
  try {
    const parsed: unknown = JSON.parse(text);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

export class AuditLog {
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #keepMs: number;
  readonly #insert: StatementSync;
  readonly #count: StatementSync;
  readonly #trim: StatementSync;
  /** Entries written per grant since its last trim. */
  readonly #sinceTrim = new Map<string, number>();
  #prunedAt = 0;
  #closed = false;

  constructor(options: AuditLogOptions) {
    this.#now = options.now ?? Date.now;
    this.#keepMs = options.keepMs ?? AUDIT_KEEP_MS;
    const folder = path.dirname(options.file);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    chmodSync(folder, 0o700);
    let db: DatabaseSync;
    try {
      db = AuditLog.#open(options.file);
    } catch (error) {
      if (!damaged(error)) throw error;
      // A log that can't be read must not keep the core from starting. The
      // damaged file is set aside, as the person may still want it, and a
      // new one begun.
      options.log?.('The audit log could not be read; a new one was begun.');
      for (const suffix of ['-wal', '-shm']) {
        rmSync(`${options.file}${suffix}`, { force: true });
      }
      renameSync(options.file, `${options.file}.damaged`);
      db = AuditLog.#open(options.file);
    }
    this.#db = db;
    this.#insert = this.#db.prepare(
      `INSERT INTO entries (at, grant_id, method, tool, inputs, more_inputs, outcome)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.#count = this.#db.prepare(
      `INSERT INTO reads (grant_id, day, method, count) VALUES (?, ?, ?, 1)
       ON CONFLICT (grant_id, day, method) DO UPDATE SET count = count + 1`,
    );
    this.#trim = this.#db.prepare(
      `DELETE FROM entries WHERE grant_id = ? AND id <= (
         SELECT id FROM entries WHERE grant_id = ?
         ORDER BY id DESC LIMIT 1 OFFSET ?)`,
    );
    this.prune();
  }

  /** The log's file, opened and made ready; throws if it is damaged. */
  static #open(file: string): DatabaseSync {
    const db = openSqlite(file);
    try {
      // The person's alone, as the grants are; SQLite gives its journal the
      // same mode as the file.
      chmodSync(file, 0o600);
      useWal(db);
      // What is taken out (old entries) leaves no copy on the disk's pages.
      db.exec(`
        PRAGMA synchronous = NORMAL;
        PRAGMA secure_delete = ON;
        CREATE TABLE IF NOT EXISTS entries (
          id INTEGER PRIMARY KEY,
          at INTEGER NOT NULL,
          grant_id TEXT NOT NULL,
          method TEXT NOT NULL,
          tool TEXT,
          inputs TEXT NOT NULL,
          more_inputs INTEGER NOT NULL,
          outcome TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS entries_by_grant ON entries (grant_id, at);
        CREATE INDEX IF NOT EXISTS entries_by_time ON entries (at);
        CREATE TABLE IF NOT EXISTS reads (
          grant_id TEXT NOT NULL,
          day INTEGER NOT NULL,
          method TEXT NOT NULL,
          count INTEGER NOT NULL,
          PRIMARY KEY (grant_id, day, method)
        );
      `);
      return db;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  /**
   * Writes what a grant did, or counts it if it only read. Only a grant's
   * calls are kept: the person's own, through the app, are not watched.
   * Nothing is written once the log is closed.
   */
  record(principal: Principal, entry: AuditEntry): void {
    if (this.#closed || principal.kind !== 'grant') return;
    if (!isGrantId(principal.grant)) return;
    const clean = cleanEntry(entry);
    if (!clean) return;
    const at = this.#now();
    if (at - this.#prunedAt >= PRUNE_EVERY_MS) this.prune();
    if (onlyReads(entry)) {
      this.#count.run(principal.grant, at - (at % DAY_MS), clean.method);
      return;
    }
    this.#insert.run(
      at,
      principal.grant,
      clean.method,
      clean.tool,
      JSON.stringify(clean.inputs),
      clean.moreInputs,
      clean.outcome,
    );
    // Trimmed now and then rather than on every write: a grant may be a
    // little over its share for a while, never far.
    const written = (this.#sinceTrim.get(principal.grant) ?? 0) + 1;
    if (written >= trimEvery) {
      this.#sinceTrim.delete(principal.grant);
      this.#trim.run(principal.grant, principal.grant, auditLimits.perGrant);
    } else {
      this.#sinceTrim.set(principal.grant, written);
    }
  }

  /** What grants did since `since` (a month ago at most), newest first:
   *  one grant's, or every grant's. */
  list(query: AuditQuery = {}): AuditList {
    if (this.#closed) return { entries: [], reads: [], more: false };
    const oldest = this.#now() - this.#keepMs;
    const since = Math.max(query.since ?? 0, oldest);
    const grantClause = query.grant === undefined ? '' : 'AND grant_id = ?';
    const grantParams = query.grant === undefined ? [] : [query.grant];
    const rows = this.#db
      .prepare(
        `SELECT at, grant_id, method, tool, inputs, more_inputs, outcome
         FROM entries WHERE at >= ? ${grantClause}
         ORDER BY at DESC, id DESC LIMIT ?`,
      )
      .all(since, ...grantParams, auditLimits.list + 1) as EntryRow[];
    const reads = this.#db
      .prepare(
        `SELECT grant_id, day, method, count FROM reads
         WHERE day >= ? ${grantClause} ORDER BY day DESC, grant_id, method`,
      )
      .all(since - (since % DAY_MS), ...grantParams) as ReadRow[];
    return {
      entries: rows.slice(0, auditLimits.list).map((row) => ({
        at: row.at,
        grant: row.grant_id,
        method: row.method,
        tool: row.tool,
        inputs: storedInputs(row.inputs),
        moreInputs: row.more_inputs,
        outcome: row.outcome as AuditEntry['outcome'],
      })),
      reads: reads.map((row) => ({
        grant: row.grant_id,
        day: row.day,
        method: row.method,
        count: row.count,
      })),
      more: rows.length > auditLimits.list,
    };
  }

  /** Takes out everything older than a month, so it is gone from the disk
   *  and not only from what is shown. */
  prune(): void {
    if (this.#closed) return;
    const now = this.#now();
    this.#prunedAt = now;
    const oldest = now - this.#keepMs;
    this.#db.prepare('DELETE FROM entries WHERE at < ?').run(oldest);
    // A day's count goes once all of the day is older than a month.
    this.#db
      .prepare('DELETE FROM reads WHERE day + ? <= ?')
      .run(DAY_MS, oldest);
  }

  /** Closes the file, its journal emptied into it. Safe to call twice. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    try {
      this.#db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      this.#db.close();
    }
  }
}

export type AuditMethodsDeps = { log: Pick<AuditLog, 'list'> };

/** `audit.list`: what AI apps did, for Offlane's own app alone. */
export function auditMethods(
  deps: AuditMethodsDeps,
): Method<unknown, unknown>[] {
  const methods = [
    defineMethod({
      name: 'audit.list',
      scope: 'grants.manage',
      params: parseAuditQuery,
      run: (_ctx, query) => deps.log.list(query),
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the audit log's method to `registry`. */
export function addAuditMethods(
  registry: Registry,
  deps: AuditMethodsDeps,
): void {
  for (const method of auditMethods(deps)) registry.add(method);
}
