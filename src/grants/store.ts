// SPDX-License-Identifier: GPL-3.0-or-later
// The grants the person made, and the one place they are kept:
// `userData/core/grants.json`, readable by the person alone and replaced
// whole on each change, so a crash leaves the old file or the new one,
// never half of either. Only keys' hashes are kept. When a grant is revoked,
// rotated, changed or runs out, listeners are told, so whoever holds its
// connections can end them: what was allowed a moment ago must not linger
// on a connection that is still open.
//
// No Electron import.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeSync,
} from 'node:fs';
import path from 'node:path';

import {
  type Grant,
  GrantError,
  type GrantChange,
  type GrantDraft,
  type GrantView,
  type GrantWithKey,
  grantActive,
  grantFolders,
  grantName,
  grantOutputsOf,
  grantScopes,
  grantTools,
  grantView,
  isGrantId,
  keyHint,
  parseGrantChange,
  parseGrantDraft,
} from '../../shared/core/grants';
import { hashIfKey, isKeyHash, newGrantId, newKey, sameHash } from './keys';
import { judgeText, noteNewer } from '../storage/kept';

/** Why a grant's live connections must end. */
export type GrantCutReason = 'revoked' | 'rotated' | 'changed' | 'expired';

export type GrantCut = { grant: string; why: GrantCutReason };

export type GrantStoreOptions = {
  /** Where the grants are kept: `userData/core/grants.json`. */
  file: string;
  now?: () => number;
  /** Whether a tool id names one of Offlane's tools. */
  knownTool?: (id: string) => boolean;
  /** Where a problem with the file is noted. Never given a key. */
  log?: (message: string) => void;
  /** How often grants that have run out are looked for; 0 for never
   *  (tests call `sweep` themselves). */
  sweepMs?: number;
};

/** How long a key's last use may lag before it is written again, so a
 *  client that connects over and over doesn't write the file each time. */
const lastUsedStep = 60_000;

const fileVersion = 1;

const notFound = () => new GrantError('There’s no such connected app.');

/** A stored grant, checked field by field: a file edited by hand can't add
 *  a field, a scope a grant may never hold, or a malformed hash. */
function storedGrant(raw: unknown): Grant {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('not a grant');
  }
  const record = raw as Record<string, unknown>;
  const keys = [
    'id',
    'name',
    'createdAt',
    'lastUsedAt',
    'keyHash',
    'keyHint',
    'scopes',
    'tools',
    'folders',
    'outputs',
    'expiresAt',
    'revokedAt',
  ];
  if (
    Object.keys(record).length !== keys.length ||
    keys.some((key) => !Object.hasOwn(record, key))
  ) {
    throw new Error('a grant with the wrong fields');
  }
  const time = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  const timeOrNull = (value: unknown) => value === null || time(value);
  if (
    !isGrantId(record.id) ||
    !time(record.createdAt) ||
    !timeOrNull(record.lastUsedAt) ||
    !timeOrNull(record.expiresAt) ||
    !timeOrNull(record.revokedAt) ||
    !isKeyHash(record.keyHash) ||
    typeof record.keyHint !== 'string' ||
    !/^[A-Za-z0-9_-]{4}$/.test(record.keyHint)
  ) {
    throw new Error('a grant with a malformed field');
  }
  return {
    id: record.id,
    name: grantName(record.name),
    createdAt: record.createdAt as number,
    lastUsedAt: record.lastUsedAt as number | null,
    keyHash: record.keyHash,
    keyHint: record.keyHint,
    scopes: grantScopes(record.scopes),
    // A tool may have gone since the grant was made; it is kept, and simply
    // never runs.
    tools: grantTools(record.tools),
    folders: grantFolders(record.folders),
    outputs: grantOutputsOf(record.outputs),
    expiresAt: record.expiresAt as number | null,
    revokedAt: record.revokedAt as number | null,
  };
}

/** Every grant in a file's text; throws if any part of it is wrong. */
function parseFile(text: string): Grant[] {
  const parsed: unknown = JSON.parse(text);
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as Record<string, unknown>).version !== fileVersion ||
    !Array.isArray((parsed as Record<string, unknown>).grants)
  ) {
    throw new Error('not a grants file');
  }
  const grants = ((parsed as { grants: unknown[] }).grants ?? []).map(
    storedGrant,
  );
  if (new Set(grants.map((grant) => grant.id)).size !== grants.length) {
    throw new Error('two grants with one id');
  }
  return grants;
}

/** An error as its short code for a log: never its message, which may
 *  hold a path. */
const errorCode = (error: unknown) =>
  error instanceof Error && 'code' in error
    ? String((error as NodeJS.ErrnoException).code)
    : 'unreadable';

export class GrantStore {
  private grants: Grant[] = [];
  private readonly file: string;
  private readonly now: () => number;
  private readonly knownTool: (id: string) => boolean;
  private readonly log: (message: string) => void;
  private readonly listeners = new Set<(cut: GrantCut) => void>();
  /** Grants whose end has been announced, so it is said once. */
  private readonly ended = new Set<string>();
  private readonly timer: NodeJS.Timeout | null;
  /** Set when the file couldn't be read or moved aside: then nothing is
   *  written over it, and every key is refused. */
  private unusable = false;
  /** Set when a revoke took effect but couldn't be saved, so revoking
   *  again tries the write again. */
  private unsaved = false;

  constructor(options: GrantStoreOptions) {
    this.file = options.file;
    this.now = options.now ?? Date.now;
    this.knownTool = options.knownTool ?? (() => true);
    this.log = options.log ?? ((message) => console.error(message));
    this.load();
    const sweepMs = options.sweepMs ?? 60_000;
    if (sweepMs > 0) {
      this.timer = setInterval(() => this.sweep(), sweepMs);
      this.timer.unref();
    } else {
      this.timer = null;
    }
  }

  /** Reads the file. A missing one is no grants. One that can't be read as
   *  ours is moved aside and none are let in: refusing every key is safe,
   *  and the old file is kept for the person rather than written over. */
  private load(): void {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.log(`[grants] Couldn't read the grants file (${errorCode(error)}).`);
      this.unusable = true;
      return;
    }
    // A newer Offlane's grants are left where they are, and none are let in
    // until this one is updated.
    if (judgeText(text, { marker: 'version' }).state === 'newer') {
      noteNewer(this.file);
      this.unusable = true;
      return;
    }
    try {
      this.grants = parseFile(text);
      for (const grant of this.grants) {
        if (!grantActive(grant, this.now())) this.ended.add(grant.id);
      }
    } catch {
      const aside = `${this.file}.unreadable-${this.now()}`;
      try {
        renameSync(this.file, aside);
        this.log('[grants] The grants file was damaged; it was set aside.');
      } catch (error) {
        this.log(
          `[grants] The grants file was damaged and couldn't be set aside (${errorCode(error)}).`,
        );
        this.unusable = true;
      }
      this.grants = [];
    }
  }

  /** Writes `grants` in place of the file: to a new file readable by the
   *  person alone, flushed, then renamed over the old one. */
  private write(grants: readonly Grant[]): void {
    if (this.unusable) {
      throw new GrantError('Offlane couldn’t read its connected apps.');
    }
    const folder = path.dirname(this.file);
    const temp = `${this.file}.tmp`;
    try {
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      chmodSync(folder, 0o700);
      // A file left from an earlier try may have another mode; `wx` then
      // makes a new one with ours, and refuses to follow a link put there.
      rmSync(temp, { force: true });
      const fd = openSync(temp, 'wx', 0o600);
      try {
        writeSync(
          fd,
          JSON.stringify({ version: fileVersion, grants }, null, 2),
        );
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, this.file);
      this.unsaved = false;
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        // Left for the next write, which removes it first.
      }
      this.log(`[grants] Couldn't save the grants (${errorCode(error)}).`);
      throw new GrantError('Offlane couldn’t save its connected apps.');
    }
  }

  /** Makes `next` the grants, written first, so what a caller is told
   *  happened is what the next start finds. */
  private commit(next: Grant[]): void {
    this.write(next);
    this.grants = next;
  }

  private tell(cut: GrantCut): void {
    for (const listener of this.listeners) {
      try {
        listener(cut);
      } catch (error) {
        console.error('[grants] a listener failed:', error);
      }
    }
  }

  private find(id: unknown): Grant {
    const grant = isGrantId(id)
      ? this.grants.find((each) => each.id === id)
      : undefined;
    if (!grant) throw notFound();
    return grant;
  }

  /** Two apps never share a name among grants that hold, as each name is
   *  also where its results go. */
  private checkName(name: string, except?: string): void {
    const lower = name.toLocaleLowerCase('en');
    const taken = this.grants.some(
      (grant) =>
        grant.id !== except &&
        grant.revokedAt === null &&
        grant.name.toLocaleLowerCase('en') === lower,
    );
    if (taken) throw new GrantError('Another app already has that name.');
  }

  /** Tools must be Offlane's, except ones the grant already had, which may
   *  have gone since and are kept as the person left them. */
  private checkTools(tools: readonly string[], had: readonly string[] = []) {
    for (const id of tools) {
      if (!had.includes(id) && !this.knownTool(id)) {
        throw new GrantError('There’s no such tool.');
      }
    }
  }

  /** Hears every grant whose connections must end; the function given back
   *  stops that. */
  onCut(listener: (cut: GrantCut) => void): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** A grant draft from untrusted params. */
  parseDraft(raw: unknown): GrantDraft {
    return parseGrantDraft(raw, { now: this.now() });
  }

  /** A change from untrusted params. */
  parseChange(raw: unknown): GrantChange {
    return parseGrantChange(raw, { now: this.now() });
  }

  /** Every grant, oldest first, without keys' hashes. */
  list(): GrantView[] {
    return [...this.grants]
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      .map(grantView);
  }

  /** A grant that holds now, or null: for checking a live connection's
   *  grant before each call. */
  active(id: string): GrantView | null {
    const grant = this.grants.find((each) => each.id === id);
    return grant && grantActive(grant, this.now()) ? grantView(grant) : null;
  }

  /** Makes a grant and its key. The key is in the answer and nowhere else. */
  create(draft: GrantDraft): GrantWithKey {
    this.checkName(draft.name);
    this.checkTools(draft.tools);
    const key = newKey();
    let id = newGrantId();
    while (this.grants.some((grant) => grant.id === id)) id = newGrantId();
    const grant: Grant = {
      id,
      name: draft.name,
      createdAt: this.now(),
      lastUsedAt: null,
      keyHash: hashIfKey(key) as string,
      keyHint: keyHint(key),
      scopes: [...draft.scopes],
      tools: [...draft.tools],
      folders: [...draft.folders],
      outputs: draft.outputs,
      expiresAt: draft.expiresAt,
      revokedAt: null,
    };
    this.commit([...this.grants, grant]);
    return { grant: grantView(grant), key };
  }

  /** Changes what a grant allows. Its connections end, so none goes on
   *  with what it was allowed before. A revoked grant stays revoked. */
  update(id: unknown, change: GrantChange): GrantView {
    const grant = this.find(id);
    if (grant.revokedAt !== null) {
      throw new GrantError('That app’s access was revoked.');
    }
    if (change.name !== undefined) this.checkName(change.name, grant.id);
    if (change.tools !== undefined) this.checkTools(change.tools, grant.tools);
    const next: Grant = {
      ...grant,
      ...change,
      scopes: [...(change.scopes ?? grant.scopes)],
      tools: [...(change.tools ?? grant.tools)],
      folders: [...(change.folders ?? grant.folders)],
    };
    this.commit(this.grants.map((each) => (each === grant ? next : each)));
    if (grantActive(next, this.now())) this.ended.delete(next.id);
    this.tell({ grant: next.id, why: 'changed' });
    return grantView(next);
  }

  /**
   * Revokes a grant: its key stops working at once and its connections
   * end, even if the change can't be saved, as access the person took away
   * must not stay for a moment longer. Revoking twice is the same as once.
   */
  revoke(id: unknown): GrantView {
    const grant = this.find(id);
    if (grant.revokedAt !== null) {
      if (this.unsaved) this.saveRevoked();
      return grantView(grant);
    }
    const next: Grant = { ...grant, revokedAt: this.now() };
    this.grants = this.grants.map((each) => (each === grant ? next : each));
    this.ended.add(next.id);
    this.tell({ grant: next.id, why: 'revoked' });
    this.saveRevoked();
    return grantView(next);
  }

  /** Writes a revoke that has already taken effect. */
  private saveRevoked(): void {
    try {
      this.write(this.grants);
    } catch {
      this.unsaved = true;
      throw new GrantError(
        'Access was cut off, but Offlane couldn’t save that. Try again.',
      );
    }
  }

  /** Gives a grant a new key: the old one stops working, and connections
   *  made with it end. */
  rotate(id: unknown): GrantWithKey {
    const grant = this.find(id);
    if (grant.revokedAt !== null) {
      throw new GrantError('That app’s access was revoked.');
    }
    const key = newKey();
    const next: Grant = {
      ...grant,
      keyHash: hashIfKey(key) as string,
      keyHint: keyHint(key),
    };
    this.commit(this.grants.map((each) => (each === grant ? next : each)));
    this.tell({ grant: next.id, why: 'rotated' });
    return { grant: grantView(next), key };
  }

  /**
   * The grant a key lets in, or null. Every grant's hash is compared, in
   * constant time, whether or not one has matched, so how long a refusal
   * takes says nothing about the keys kept. A revoked or ended grant lets
   * nothing in.
   */
  verifyKey(key: unknown): GrantView | null {
    const hash = hashIfKey(key);
    if (hash === null || this.unusable) return null;
    let found: Grant | null = null;
    for (const grant of this.grants) {
      if (sameHash(hash, grant.keyHash) && found === null) found = grant;
    }
    const now = this.now();
    if (found === null || !grantActive(found, now)) return null;
    if (found.lastUsedAt === null || now - found.lastUsedAt >= lastUsedStep) {
      const used: Grant = { ...found, lastUsedAt: now };
      const was = found;
      this.grants = this.grants.map((each) => (each === was ? used : each));
      found = used;
      try {
        this.write(this.grants);
      } catch {
        // When it was last used is only shown to the person; a failed write
        // of it must not refuse a key that holds.
      }
    }
    return grantView(found);
  }

  /** Tells listeners of grants that have run out since last looked, once
   *  each. */
  sweep(): void {
    const now = this.now();
    for (const grant of this.grants) {
      if (!this.ended.has(grant.id) && !grantActive(grant, now)) {
        this.ended.add(grant.id);
        this.tell({ grant: grant.id, why: 'expired' });
      }
    }
  }

  /**
   * Stops looking for grants that run out. A revoke that couldn't be saved
   * (the disk was full) is tried once more first: else the next start would
   * let the revoked key in again.
   */
  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.listeners.clear();
    if (this.unsaved) {
      try {
        this.write(this.grants);
      } catch {
        // Logged by write; nothing more can be done as the core stops.
      }
    }
  }
}
