// SPDX-License-Identifier: GPL-3.0-or-later
// Where folder rules are kept: one file beside the launcher's database,
// sealed with its key (see launcher/db.ts), with what each rule has seen in
// its folder and the log of what they did, as the folders and files named
// say what the person works on. The one owner of that file: only this
// writes it, and the database's own erase deletes it, as nothing could read
// it without the key. Written whole or not at all, and read back as
// untrusted as anything else.
//
// No Electron import, so unit tests load it.
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { type Fingerprint, readFingerprint } from '../../shared/launcher/undo';
import { readRule } from '../../shared/rules/check';
import {
  ACTION_ID,
  type FolderRule,
  isRuleId,
  MAX_LOG,
  MAX_RULES,
  type RuleAction,
} from '../../shared/rules/types';
import type { LauncherDatabase } from '../launcher/database';
import { FOLDER_RULES_FILE } from '../launcher/db';
import { judgeSealed, noteNewer, sealedNewer, setAside } from '../storage/kept';

/** Its name as a user of the database. */
const USER = 'folder-rules';

/** The most files a rule remembers seeing in its folder. */
export const MAX_SEEN = 50_000;

/** The most files Offlane put in watched folders that are remembered. */
export const MAX_PLACED = 20_000;

export const RULES_UNREADABLE =
  'Folder rules couldn’t be decrypted, as the launcher’s key couldn’t be read';
const UNKEPT =
  'Folder rules couldn’t be kept, as the launcher’s key couldn’t be read';

/** What a file was when a rule last looked at it. */
export interface LastSeen {
  name: string;
  size: number;
  mtimeMs: number;
}

/** A rule as it is kept, with what it has seen and done lately. */
export interface KeptRule {
  rule: FolderRule;
  /** When it was last turned on (ms). */
  onAt?: number;
  /** Why it stopped itself, while it is off for that. */
  stopped?: string;
  /** The files in its folder it is done with, or was turned on beside, by
   *  identity: never taken again, however they are renamed. */
  seen: string[];
  /** What some of those last were, each with its identity first: only the
   *  files on a disk that doesn't keep when a file was made, whose
   *  identity another file may be given. Apart from `seen`, so that an
   *  older Offlane, which passes over it, still reads that. */
  seenAs?: [key: string, name: string, size: number, mtimeMs: number][];
  /** Failures since its last file run well. */
  failures: number;
  /** When it started on each file it took by itself, in the last hour. */
  recent: number[];
  /** It used up today's free uses, and waits until then (ms). */
  limitedUntil?: number;
  /** When the rule itself last changed (ms), for the Offlane folder. */
  changed?: number;
}

/** An action as it is kept: with each result as it was saved, the file it
 *  was run on as it was taken, and the file moved as it was, for Undo to
 *  tell whether they changed since. One logged before the file taken was
 *  recorded has no `filePrint`. */
export interface KeptAction extends RuleAction {
  prints: [string, Fingerprint | null][];
  filePrint?: Fingerprint | null;
  movedPrint?: Fingerprint | null;
}

export interface RulesState {
  paused: boolean;
  rules: KeptRule[];
  log: KeptAction[];
  /** Files Offlane saved or moved into folders, by their marks (see
   *  FolderEntry in ./watcher.ts): no rule ever takes one. */
  placed: string[];
}

export const emptyState = (): RulesState => ({
  paused: false,
  rules: [],
  log: [],
  placed: [],
});

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const strings = (value: unknown, most: number): string[] =>
  Array.isArray(value)
    ? value.filter((one): one is string => typeof one === 'string').slice(-most)
    : [];

/** What the files in `seen` last were, those that read well. */
const readSeenAs = (
  value: unknown,
  seen: readonly string[],
): NonNullable<KeptRule['seenAs']> => {
  if (!Array.isArray(value)) return [];
  const known = new Set(seen);
  return value.slice(-MAX_SEEN).flatMap((one: unknown) => {
    if (!Array.isArray(one)) return [];
    const [key, name, size, mtimeMs] = one as unknown[];
    return typeof key === 'string' &&
      known.has(key) &&
      typeof name === 'string' &&
      typeof size === 'number' &&
      typeof mtimeMs === 'number'
      ? [[key, name, size, mtimeMs] as [string, string, number, number]]
      : [];
  });
};

const isWholePath = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('/') && !value.includes('\0');

function readKeptRule(raw: unknown): KeptRule | null {
  if (!isObject(raw)) return null;
  const read = readRule(raw.rule);
  if (!read.ok || !isRuleId(read.rule.id)) return null;
  const seen = strings(raw.seen, MAX_SEEN);
  const seenAs = readSeenAs(raw.seenAs, seen);
  return {
    rule: read.rule,
    ...(isTime(raw.onAt) && { onAt: raw.onAt }),
    ...(read.rule.on === false &&
      typeof raw.stopped === 'string' && { stopped: raw.stopped }),
    seen,
    ...(seenAs.length > 0 && { seenAs }),
    failures: isTime(raw.failures) ? raw.failures : 0,
    recent: Array.isArray(raw.recent) ? raw.recent.filter(isTime) : [],
    ...(isTime(raw.limitedUntil) && { limitedUntil: raw.limitedUntil }),
    ...(isTime(raw.changed) && { changed: raw.changed }),
  };
}

const OUTCOMES = ['done', 'failed', 'cancelled'];
const ORIGINALS = ['kept', 'trashed', 'moved'];

function readAction(raw: unknown): KeptAction | null {
  if (!isObject(raw)) return null;
  if (typeof raw.id !== 'string' || !ACTION_ID.test(raw.id)) return null;
  if (!isRuleId(raw.ruleId) || !isTime(raw.at) || !isWholePath(raw.file)) {
    return null;
  }
  if (!OUTCOMES.includes(raw.outcome as string)) return null;
  if (!ORIGINALS.includes(raw.original as string)) return null;
  const results = strings(raw.results, 10_000).filter(isWholePath);
  const prints = Array.isArray(raw.prints)
    ? raw.prints.flatMap((pair): [string, Fingerprint | null][] =>
        Array.isArray(pair) && isWholePath(pair[0])
          ? [[pair[0], readFingerprint(pair[1])]]
          : [],
      )
    : [];
  return {
    id: raw.id,
    ruleId: raw.ruleId,
    at: raw.at,
    file: raw.file,
    outcome: raw.outcome as RuleAction['outcome'],
    results,
    original: raw.original as RuleAction['original'],
    ...(isWholePath(raw.movedTo) && { movedTo: raw.movedTo }),
    ...(typeof raw.error === 'string' && { error: raw.error }),
    ...(raw.byHand === true && { byHand: true }),
    ...(raw.undone === true && { undone: true }),
    prints,
    ...(raw.filePrint !== undefined && {
      filePrint: readFingerprint(raw.filePrint),
    }),
    ...(raw.movedPrint !== undefined && {
      movedPrint: readFingerprint(raw.movedPrint),
    }),
  };
}

/** What was kept, from anything: what isn't of the right shape is left
 *  out, never fixed up. */
export function readState(raw: unknown): RulesState {
  if (!isObject(raw) || raw.v !== 1) return emptyState();
  const rules: KeptRule[] = [];
  const ids = new Set<string>();
  for (const one of Array.isArray(raw.rules) ? raw.rules : []) {
    const kept = readKeptRule(one);
    if (!kept || ids.has(kept.rule.id) || rules.length >= MAX_RULES) continue;
    ids.add(kept.rule.id);
    rules.push(kept);
  }
  const log = (Array.isArray(raw.log) ? raw.log : [])
    .map(readAction)
    .filter((one): one is KeptAction => one !== null)
    .slice(-MAX_LOG);
  return {
    paused: raw.paused === true,
    rules,
    log,
    placed: strings(raw.placed, MAX_PLACED),
  };
}

export interface RulesFileDeps {
  /** The launcher's folder, where the database is. */
  dir: string;
  database: Pick<LauncherDatabase, 'open' | 'release' | 'state' | 'onErase'>;
}

export class RulesFile {
  /** Bumped by each erase, so a write under way then is let go of. */
  private generation = 0;
  /** Set when the file is a newer Offlane's: it is left as it is, and
   *  nothing is written over it until Offlane is updated. */
  private held = false;

  constructor(private readonly deps: RulesFileDeps) {
    deps.database.onErase(() => {
      this.generation += 1;
      // What was left as it was went with the rest.
      this.held = false;
    });
  }

  private get file(): string {
    return path.join(this.deps.dir, FOLDER_RULES_FILE);
  }

  /** Where it is written before it is moved into place. */
  private get half(): string {
    return `${this.file}.tmp`;
  }

  /**
   * What was kept, or an empty state if nothing was. What can't be read
   * with the key there is now is set aside; what a newer Offlane sealed is
   * left as it is, and the rules are none here until Offlane is updated.
   * Throws only when the key itself couldn't be read, which may pass, so
   * the file is kept for then.
   */
  async read(): Promise<RulesState> {
    // Left by a core that ended half-way through a write: never read, as it
    // may be cut short, and of no use once the core has started again.
    await rm(this.half, { force: true }).catch((error) =>
      console.warn('[rules] A half-written file remains:', error),
    );
    let sealed: Buffer;
    try {
      sealed = await readFile(this.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return emptyState();
      }
      throw error;
    }
    if (sealedNewer(sealed)) return this.hold();
    const db = await this.deps.database.open(USER, { create: false });
    try {
      if (!db) {
        if (this.deps.database.state().state === 'failed') {
          throw new Error(RULES_UNREADABLE);
        }
        // No database, so no key: what is there was sealed with one gone.
        await this.remove();
        return emptyState();
      }
      const judged = judgeSealed(sealed, (data) => db.unseal(data), {
        marker: 'v',
      });
      if (judged.state === 'newer') return this.hold();
      if (judged.state === 'read') return readState(judged.value);
      console.warn('[rules] The folder rules couldn’t be read.');
      await setAside(this.file);
      return emptyState();
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Keeps `state` in place of what was, making the database if there is
   *  none yet, for its key. */
  async write(state: RulesState): Promise<void> {
    // The rules run on what is in memory: kept nowhere until Offlane is
    // updated.
    if (this.held) return;
    const generation = this.generation;
    const db = await this.deps.database.open(USER, { create: true });
    try {
      if (!db) throw new Error(UNKEPT);
      const sealed = db.seal(JSON.stringify({ v: 1, ...state }));
      try {
        await writeFile(this.half, sealed, { mode: 0o600 });
        if (generation === this.generation) {
          await rename(this.half, this.file);
        }
      } catch (error) {
        await rm(this.half, { force: true }).catch(() => {});
        // Erased meanwhile, the half file may have gone before its move.
        if (generation === this.generation) throw error;
      }
      // Erased meanwhile, even as it was moved into place: what was being
      // written goes with the rest.
      if (generation !== this.generation) await this.remove();
    } finally {
      this.deps.database.release(USER);
    }
  }

  /** Deletes what was kept; none there is no matter. */
  async remove(): Promise<void> {
    if (this.held) return;
    await rm(this.half, { force: true });
    await rm(this.file, { force: true });
  }

  private hold(): RulesState {
    noteNewer(this.file);
    this.held = true;
    return emptyState();
  }
}
