// SPDX-License-Identifier: GPL-3.0-or-later
// Folder rules at work: each rule that is on watches its folder, and runs
// its recipe on each file that arrives there, through the recipe runner, so
// a rule's run is the same run a page would start. Then the file is kept,
// moved to the Trash or moved on, as the rule says, and what was done is
// logged, with Undo.
//
// What keeps a rule from doing harm:
// - It takes only files that arrive after it was turned on: what is in its
//   folder then is remembered, by identity, so renaming one never makes it
//   new. Run on What's Here takes the rest, by hand, from a list.
// - A file must stay unchanged for STILL_MS, and names that unfinished
//   downloads have are passed over until they are renamed.
// - It never takes what Offlane saved or moved: those are remembered, and a
//   rule whose results would be taken again is refused as it is saved.
// - It stops itself after MAX_FAILURES_IN_A_ROW failures in a row or
//   MAX_FILES_AN_HOUR files in an hour, and says why.
// - The last MAX_LOG actions are kept, each with Undo.
//
// Its folder is looked at again as the core starts and as the Mac wakes,
// and files that arrived meanwhile are taken. A folder that isn't there (a
// disk removed) puts its rule aside until it is back; one Offlane may not
// read says so. Only this writes the rules' file (./file.ts).
//
// No Electron import, so unit tests load it.
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type { Stats } from 'node:fs';
import { lstat, readdir, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import { RULE_KEPT_OUT } from '../../shared/folder/keptOut';
import {
  claimedByOthers,
  type Fingerprint,
  originalsOf,
  undoPlan,
} from '../../shared/launcher/undo';
import type { RecipeTools } from '../../shared/recipes/check';
import { nextFreeName, type RecipeRunView } from '../../shared/recipes/run';
import type { Recipe } from '../../shared/recipes/types';
import {
  folderProblem,
  isUnfinished,
  judge,
  kindsLookedFor,
  lastHour,
  nextDay,
  onRemovableDisk,
  type PlacedRule,
  readRule,
  recipeMakes,
  rulesProblem,
  stopReason,
} from '../../shared/rules/check';
import {
  type DryRunFile,
  type FolderRule,
  isRuleId,
  MAX_LOG,
  MAX_RULES,
  type RuleAction,
  type RulesList,
  type RuleState,
  type RuleUndo,
  type RuleView,
  STILL_MS,
} from '../../shared/rules/types';
import { type PlacingDisk, placeNew } from '../files';
import { deleteThrough, type FolderTold, tellChanged } from '../folder/joining';
import { LIMIT_REACHED } from '../recipes/runner';
import { lastWrite } from '../storage/lastWrites';
import { type SavedPrint, savedPrintOf } from '../storage/savedFiles';
import type { SavePlace } from '../tools/outputFolder';
import {
  emptyState,
  type KeptAction,
  type KeptRule,
  type LastSeen,
  MAX_PLACED,
  MAX_SEEN,
  type RulesState,
} from './file';

/** One file in a folder, as a rule looks at it. */
export interface FolderEntry {
  name: string;
  /** Who it is, however it is renamed: its disk, its number and when it
   *  was made. */
  key: string;
  /** What it is remembered by once Offlane put it there. That outlives the
   *  file, whose number a disk may give to another later. When it was made
   *  tells the two apart; on a disk that doesn't keep that, only its size
   *  and time can. */
  mark: string;
  /** How many names it has: with more than one, it is still there once one
   *  is let go. */
  links: number;
  size: number;
  mtimeMs: number;
  print: Fingerprint;
  /** The same with when it was made, to tell it from one saved there
   *  before. */
  saved: SavedPrint;
}

/** What a file is, to know it by later where its key alone doesn't say who
 *  it is; null on a disk that keeps when it was made, where it does. */
const lastOf = ({
  key,
  mark,
  name,
  size,
  mtimeMs,
}: FolderEntry): LastSeen | null =>
  mark === key ? null : { name, size, mtimeMs: Math.round(mtimeMs) };

const sameContents = (one: LastSeen, other: LastSeen) =>
  one.size === other.size && one.mtimeMs === other.mtimeMs;

/**
 * Which of the files now under one key, in the folder of a disk that
 * doesn't keep when a file was made, is the one that `last` was;
 * undefined where its number has gone to another.
 *
 * It is another only when both its name and its size or time differ: an
 * edit alone, or a rename alone, is still the same file. So one both
 * renamed and edited between two looks is taken again. That is the price
 * of never missing a person's new file without a word, which is worse. A
 * new file of the very name can't be told from an edit, unless the first
 * was seen or heard to go.
 */
const stillThere = (last: LastSeen, here: readonly LastSeen[]) =>
  here.find(({ name }) => name === last.name) ??
  here.find((one) => sameContents(one, last));

/** What is known of the file at a path, not following a link there. */
export type StatFile = (file: string) => Promise<Stats>;

/** Lists the plain files in a folder, not following links; throws as the
 *  file system does, with its code. */
export type LookFolder = (folder: string) => Promise<FolderEntry[]>;

/** A file as a rule knows it, by its fingerprint. */
const entryOf = (name: string, info: Stats): FolderEntry => {
  const { dev, ino, nlink, size, mtimeMs } = info;
  const made = Math.round(info.birthtimeMs);
  const key = `${dev}:${ino}:${made}`;
  return {
    name,
    key,
    // macOS gives a time of 0 where the disk keeps none.
    mark: made > 0 ? key : `${key}:${size}:${Math.round(mtimeMs)}`,
    links: nlink,
    size,
    mtimeMs,
    print: { size, mtimeMs, ino, file: info.isFile() },
    saved: savedPrintOf(info),
  };
};

export const lookFolder = async (
  folder: string,
  statFile: StatFile = lstat,
): Promise<FolderEntry[]> => {
  const found: FolderEntry[] = [];
  for (const entry of await readdir(folder, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const info = await statFile(path.join(folder, entry.name)).catch(
      () => null,
    );
    if (info?.isFile()) found.push(entryOf(entry.name, info));
  }
  return found;
};

/** One file as it is now, or null if it is gone or isn't a plain file. */
const lookFile = async (
  file: string,
  statFile: StatFile,
): Promise<FolderEntry | null> => {
  const info = await statFile(file).catch(() => null);
  return info?.isFile() ? entryOf(path.basename(file), info) : null;
};

/**
 * Moves `from` to `to`, never over a file there: it is put there too, by a
 * hard link or, across disks, a copy, then the old name let go. If that
 * fails, a file that was at `to` is still there (see placeNew).
 */
export async function moveNew(
  from: string,
  to: string,
  disk?: PlacingDisk,
): Promise<void> {
  await placeNew(from, to, disk);
  await unlink(from);
}

/** Moves a file into `dir` under its own name, or "name (2)" and so on
 *  where that is taken; its new path. */
async function moveInto(
  move: (from: string, to: string) => Promise<void>,
  from: string,
  dir: string,
  name: string,
): Promise<string> {
  for (let tries = 1; tries < 1000; tries += 1) {
    const to = path.join(dir, nextFreeName(name, tries));
    try {
      await move(from, to);
      return to;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('No free name');
}

const isFolderNow = async (folder: string) =>
  (await stat(folder).catch(() => null))?.isDirectory() ?? false;

/** What the rules need of the recipe runner. */
export interface RulesRunner {
  start(
    recipe: Recipe,
    start: { paths: readonly string[]; recipeId?: string },
  ): string;
  on(event: 'run-updated', listener: (run: RecipeRunView) => void): unknown;
  /** Resolves once a run has ended. */
  ended?(id: string): Promise<void>;
}

export interface FolderRulesDeps {
  /** Keeps the rules, sealed: ./file.ts, or a fake in tests. */
  file: {
    read(): Promise<RulesState>;
    write(state: RulesState): Promise<void>;
  };
  /** The kept recipes: one as it is to run now, or why it can't. */
  recipes: { runnable(id: string): Promise<Recipe> };
  runs: RulesRunner;
  /** The tools this core runs, to know what a recipe makes. */
  tools: RecipeTools;
  /** The home folder, as the Mac names it. */
  home: string;
  /** The save folder, and whether results go beside their files, as
   *  Settings says now: where a recipe that leaves it to Settings saves. */
  saveDir: () => string;
  savePlace?: () => SavePlace;
  /** Watches a folder, calling back when something in it changes, with its
   *  name where that is known; what it answers with stops that. */
  watch: (folder: string, changed: (name?: string) => void) => () => void;
  look?: LookFolder;
  /** Says what is known of a file; a fake in tests. */
  statFile?: StatFile;
  /** Whether a folder is there; a fake in tests. */
  isFolder?: (folder: string) => Promise<boolean>;
  /** Moves a file to the Trash. Without it, a rule that bins its files
   *  keeps them. */
  trash?: (file: string) => Promise<void>;
  /** Moves a file to a path that isn't taken; a fake in tests. */
  move?: (from: string, to: string) => Promise<void>;
  /** Tells the files tools, recipes and downloads saved, which no rule
   *  takes, edited since or not, by where each is and what it is now: a
   *  person's own file put where one was saved before isn't one. Asked for
   *  afresh at each look. */
  madeElsewhere?: () => (file: string, now: SavedPrint) => boolean;
  /** Tells the person something happened while they weren't looking. */
  tell?: (title: string, body: string) => void;
  /** Whether a folder is in Offlane's own part of its folder, which no
   *  rule watches or moves files into. None is without it. */
  inOfflaneSupport?: (folder: string) => boolean;
  now?: () => number;
  /** Calls `fn` after `ms`; what it answers with stops that. */
  timer?: (fn: () => void, ms: number) => () => void;
}

/** Why a rule turned off when its recipe was deleted. */
export const RECIPE_DELETED =
  'Its recipe was deleted. Choose another to turn it on again.';

/** How many files one rule's recipe runs on at once. */
const AT_ONCE = 2;

/** How long after a change is heard its folder is looked at: changes come
 *  in bursts. */
const SETTLE_MS = 500;

/** How often a folder that isn't there, or can't be read, is looked for. */
const AWAY_MS = 60_000;

/** How often a folder is looked at anyway, for changes not heard, and for
 *  files waiting to be old enough. */
const ANYWAY_MS = 10 * 60_000;

/** The most files Run on What's Here takes at once, and a dry run lists. */
export const MAX_HERE = 1_000;

/** A file waiting to be run. */
interface Waiting {
  key: string;
  name: string;
  byHand: boolean;
}

/** A file being run on. */
interface Running extends Waiting {
  file: string;
  print: Fingerprint;
  /** What it was at the last look, as in `seen`. */
  last: LastSeen | null;
  /** It was seen or heard to leave the folder, on a disk that may give its
   *  number to the next file: it isn't remembered once its run ends. */
  gone?: boolean;
}

/** A rule as it is held while the core runs. */
interface Live {
  kept: KeptRule;
  /** How many erases there had been as it was held: with one since, nothing
   *  more is noted of it. */
  erased: number;
  /** `seen`, each with what it last was where its key alone doesn't say
   *  who it is; null where it does, or where that isn't known. */
  seen: Map<string, LastSeen | null>;
  state: RuleState;
  note?: string;
  unwatch?: () => void;
  /** Files seen arriving, by key, as they were when first seen so. */
  pending: Map<string, { size: number; mtimeMs: number; since: number }>;
  queue: Waiting[];
  running: Map<string, Running>;
  looking: Promise<void> | null;
  again: boolean;
  pumping: boolean;
  /** The names of files heard to go, while it is checked that they have. */
  missing: Set<string>;
  checking: boolean;
  /** The next look at its folder, and when. */
  next?: { at: number; stop: () => void };
  /** A look asked for by a change heard. */
  settling?: () => void;
}

const CHANGED = 'changed';

/** The files a kept rule has seen, with what each last was. */
const seenOf = ({ seen, seenAs }: KeptRule): Live['seen'] => {
  const all: Live['seen'] = new Map(seen.map((key) => [key, null]));
  for (const [key, name, size, mtimeMs] of seenAs ?? []) {
    if (all.has(key)) all.set(key, { name, size, mtimeMs });
  }
  return all;
};

const newId = () => randomBytes(16).toString('hex');

/** An error's words, never with a path. */
const plain = (error: unknown, otherwise: string): string => {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === 'ENOSPC') return 'There isn’t enough space on the disk.';
  if (code === 'EACCES' || code === 'EPERM') {
    return 'Offlane isn’t allowed to change that folder.';
  }
  if (error instanceof Error && !(error as NodeJS.ErrnoException).code) {
    return error.message;
  }
  return otherwise;
};

export class FolderRules extends EventEmitter<{ changed: [] }> {
  private state: RulesState = emptyState();
  private readonly live = new Map<string, Live>();
  /** Rules taken in from the Offlane folder and not yet put in place with
   *  the rest: kept, but not listed. */
  private readonly unshown = new Set<string>();
  private placed = new Set<string>();
  private loaded: Promise<void> | null = null;
  /** Whether that read is over. Until then nothing is written: what is held
   *  is empty, and would take the place of the rules there are. */
  private known = false;
  /** Why the kept rules couldn't be read, while they can't. */
  private problem: string | null = null;
  /** Not started, or stopped: rules are kept and read, but no folder is
   *  watched and nothing runs by itself. */
  private stopped = true;
  /** Bumped by each stop, so a start still reading the rules is let go of. */
  private stops = 0;
  private writing: Promise<void> = Promise.resolve();
  /** Bumped by each erase, so a write still waiting its turn is let go of. */
  private erased = 0;
  private dirty: (() => void) | null = null;
  /** Which rule each run is for. */
  private readonly byRun = new Map<string, Live>();
  /** Work under way that nothing awaits, each with its own catch. */
  private readonly work = new Set<Promise<void>>();
  /** Told of each change and deletion of a rule itself, while an Offlane
   *  folder is used. */
  private folder: FolderTold | null = null;

  constructor(private readonly deps: FolderRulesDeps) {
    super();
    deps.runs.on('run-updated', (run) => {
      if (run.endedAt === undefined) return;
      const live = this.byRun.get(run.id);
      if (!live) {
        // A recipe run by hand, or for an AI app: what it saved is
        // Offlane's own work too, which no rule takes.
        this.track(this.rememberSaved(run.results));
        return;
      }
      this.byRun.delete(run.id);
      this.track(
        this.ended(live, run).catch((error) =>
          console.error('[rules] A run’s end couldn’t be taken:', error),
        ),
      );
    });
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  /** Keeps hold of work nothing awaits, until it ends. */
  private track(work: Promise<void>): void {
    const held = work.catch((error) =>
      console.error('[rules] Something couldn’t be done:', error),
    );
    this.work.add(held);
    void held.finally(() => this.work.delete(held));
  }

  private after(fn: () => void, ms: number): () => void {
    if (this.deps.timer) return this.deps.timer(fn, ms);
    const handle = setTimeout(fn, ms);
    handle.unref?.();
    return () => clearTimeout(handle);
  }

  private look(folder: string) {
    if (this.deps.look) return this.deps.look(folder);
    return lookFolder(folder, this.deps.statFile);
  }

  private lookFile(file: string) {
    return lookFile(file, this.deps.statFile ?? lstat);
  }

  private isFolder(folder: string) {
    return (this.deps.isFolder ?? isFolderNow)(folder);
  }

  // ---- Starting and stopping

  /** Reads the rules kept, and starts those that are on: what arrived in
   *  their folders while the core was stopped is taken now. */
  async start(): Promise<void> {
    const { stops } = this;
    await this.ready();
    if (!this.stopped || stops !== this.stops) return;
    this.stopped = false;
    this.lookAgain();
  }

  /** The rules kept, read once. */
  private ready(): Promise<void> {
    this.loaded ??= this.load();
    return this.loaded;
  }

  private async load(): Promise<void> {
    const { erased } = this;
    try {
      const state = await this.deps.file.read();
      // Erased while it was read: it goes with the rest.
      this.state = erased === this.erased ? state : emptyState();
      this.problem = null;
    } catch (error) {
      // Nothing is written over rules that may be readable later.
      this.problem =
        error instanceof Error ? error.message : 'Rules couldn’t be read';
      this.state = emptyState();
    }
    this.placed = new Set(this.state.placed);
    for (const kept of this.state.rules) this.hold(kept);
    this.known = true;
    this.emit(CHANGED);
  }

  /** Holds a kept rule, watching its folder if it is on. */
  private hold(kept: KeptRule, seen = seenOf(kept)): Live {
    const live: Live = {
      kept,
      erased: this.erased,
      seen,
      state: 'off',
      ...(kept.stopped && { note: kept.stopped }),
      pending: new Map(),
      queue: [],
      running: new Map(),
      looking: null,
      again: false,
      pumping: false,
      missing: new Set(),
      checking: false,
    };
    this.live.set(kept.rule.id, live);
    this.wake(live);
    return live;
  }

  /** Starts a rule that is on looking at its folder, and watching it. */
  private wake(live: Live): void {
    if (this.stopped || !live.kept.rule.on) return;
    if (this.state.paused) {
      this.setState(live, 'waiting', 'All rules are paused');
      return;
    }
    if (!live.unwatch) {
      live.unwatch = this.deps.watch(live.kept.rule.folder, (name) =>
        this.heard(live, name),
      );
    }
    void this.lookAt(live);
  }

  /** Stops watching a rule's folder, and forgets what was waiting. */
  private sleep(live: Live): void {
    live.unwatch?.();
    live.unwatch = undefined;
    live.next?.stop();
    live.next = undefined;
    live.settling?.();
    live.settling = undefined;
    live.pending.clear();
    live.queue = [];
  }

  /**
   * Stops: no folder is watched, nothing more is started, and what changed
   * is written. Runs under way end in the runner, and are logged if this
   * core is still here then: `written()` waits for them.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    this.stops += 1;
    for (const live of this.live.values()) this.sleep(live);
    await this.flush();
  }

  /**
   * Resolves once the runs under way as it stopped have ended and all they
   * did is written. What there is to write already goes first, so that one
   * slow to end holds back nothing but itself. Called once the tools have
   * stopped, which ends those runs.
   */
  async written(): Promise<void> {
    await this.writeLeft();
    const { runs } = this.deps;
    await Promise.all([...this.byRun.keys()].map((id) => runs.ended?.(id)));
    while (this.work.size > 0) await Promise.all(this.work);
    await this.writeLeft();
  }

  /** Writes what still waits to be, or waits for the write under way. */
  private async writeLeft(): Promise<void> {
    if (this.dirty) await this.flush();
    await lastWrite(() => this.writing);
  }

  /** Lets go of everything, writing nothing: the database, and this file
   *  with it, was erased. */
  erase(): void {
    for (const live of this.live.values()) this.sleep(live);
    this.erased += 1;
    this.dirty?.();
    this.dirty = null;
    this.live.clear();
    this.unshown.clear();
    this.byRun.clear();
    this.placed.clear();
    this.state = emptyState();
    this.problem = null;
    this.emit(CHANGED);
  }

  /** Whether all was erased since a rule was held, as work for it that was
   *  under way then may still end. */
  private wasErased(live: Live): boolean {
    return live.erased !== this.erased;
  }

  /** The Mac woke: every folder is looked at again. */
  lookAgain(): void {
    for (const live of this.live.values()) {
      if (live.kept.rule.on) this.wake(live);
    }
  }

  // ---- Looking at a folder

  /** Looks at a rule's folder soon, once a burst of changes is over. */
  private soon(live: Live): void {
    if (live.settling) return;
    live.settling = this.after(() => {
      live.settling = undefined;
      void this.lookAt(live);
    }, SETTLE_MS);
  }

  /** Something in a rule's folder changed: `name`, where that is known. */
  private heard(live: Live, name?: string): void {
    this.soon(live);
    if (name === undefined) return;
    if (this.knows(live, name)) this.track(this.missed(live, name));
  }

  /** Whether a file by this name is one the rule has taken, on a disk that
   *  may give its number to another. */
  private knows(live: Live, name: string): boolean {
    for (const last of live.seen.values()) {
      if (last?.name === name) return true;
    }
    for (const { last } of live.running.values()) {
      if (last?.name === name) return true;
    }
    return false;
  }

  /** Whether a file that seemed to go during its run is in the folder all
   *  the same, unchanged: one look can miss a file, as a read of it fails
   *  or it is being renamed. */
  private async cameBack(live: Live, item: Running): Promise<boolean> {
    const entries = await this.look(live.kept.rule.folder).catch(() => []);
    for (const entry of entries) {
      const now = entry.key === item.key ? lastOf(entry) : null;
      if (!now || !item.last || !sameContents(now, item.last)) continue;
      item.last = now;
      return true;
    }
    return false;
  }

  /**
   * Forgets a file the rule has taken at once if it has gone, on a disk
   * that may give its number to the next: by the time the burst of changes
   * is over, that one could be there under the same name. One only renamed
   * is still in the folder, and stays known. The folder is looked at twice,
   * as a file being renamed while it is read can be missed.
   */
  private async missed(live: Live, name: string): Promise<void> {
    const { rule } = live.kept;
    const left = await (this.deps.statFile ?? lstat)(
      path.join(rule.folder, name),
    ).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    if (!left) return;
    live.missing.add(name);
    if (live.checking) return;
    live.checking = true;
    try {
      while (live.missing.size > 0) {
        const names = live.missing;
        // Any heard from now on need a look of their own.
        live.missing = new Set();
        const entries = [
          ...(await this.look(rule.folder)),
          ...(await this.look(rule.folder)),
        ];
        if (!this.stillFor(live, rule)) return;
        // Back under its own name but changed, it is another file: the
        // first had left that name.
        const has = (key: string, last: LastSeen) =>
          entries.some((entry) => {
            const now = entry.key === key ? lastOf(entry) : null;
            return now && (now.name !== last.name || sameContents(now, last));
          });
        const went = (key: string, last: LastSeen | null) =>
          last !== null && names.has(last.name) && !has(key, last);
        let changed = false;
        for (const [key, last] of live.seen) {
          if (went(key, last)) changed = live.seen.delete(key);
        }
        for (const item of live.running.values()) {
          if (went(item.key, item.last)) item.gone = true;
        }
        if (changed) this.keep();
      }
    } catch {
      // The look that follows says why the folder can't be read.
    } finally {
      live.missing.clear();
      live.checking = false;
    }
  }

  /** Whether a rule still watches as it did before its folder was read:
   *  not stopped, paused, changed or deleted meanwhile. */
  private stillFor(live: Live, rule: FolderRule): boolean {
    return (
      !this.stopped &&
      !this.state.paused &&
      this.live.get(rule.id) === live &&
      live.kept.rule === rule
    );
  }

  /** Looks at the folder again at `at`, unless a look is due sooner. */
  private lookAt(live: Live): Promise<void>;
  private lookAt(live: Live, at: number): void;
  private lookAt(live: Live, at?: number): Promise<void> | void {
    if (at !== undefined) {
      if (live.next && live.next.at <= at) return;
      live.next?.stop();
      const stop = this.after(
        () => {
          live.next = undefined;
          void this.lookAt(live);
        },
        Math.max(0, at - this.now()),
      );
      live.next = { at, stop };
      return;
    }
    if (live.looking) {
      live.again = true;
      return live.looking;
    }
    live.looking = this.lookNow(live)
      .catch((error) =>
        console.error('[rules] A folder couldn’t be looked at:', error),
      )
      .finally(() => {
        live.looking = null;
        if (live.again) {
          live.again = false;
          void this.lookAt(live);
        }
      });
    return live.looking;
  }

  private setState(live: Live, state: RuleState, note?: string): void {
    if (live.state === state && live.note === note) return;
    live.state = state;
    live.note = note;
    this.emit(CHANGED);
  }

  private async lookNow(live: Live): Promise<void> {
    const { kept } = live;
    const { rule } = kept;
    if (this.stopped || !rule.on || this.live.get(rule.id) !== live) return;
    if (this.state.paused) return;
    const now = this.now();
    if (kept.limitedUntil !== undefined && now < kept.limitedUntil) {
      this.setState(
        live,
        'waiting',
        'Today’s free uses are used up. It carries on tomorrow.',
      );
      this.lookAt(live, kept.limitedUntil);
      return;
    }
    // Its folder, or the one it moves files to, may have become part of
    // the Offlane folder's own since the rule was kept: then it turns
    // itself off rather than take anything from there or put it there.
    const keptOut = this.keptOut(rule);
    if (keptOut) return this.stopItself(live, keptOut);
    let entries: FolderEntry[] | null = null;
    let failed: unknown;
    try {
      entries = await this.look(rule.folder);
    } catch (error) {
      failed = error;
    }
    // Stopped, paused, changed or deleted while the folder was read: it
    // has let go of its folder, and isn't to watch it again.
    if (!this.stillFor(live, rule)) return;
    if (!entries) {
      const code = (failed as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        this.setState(
          live,
          'refused',
          'Offlane isn’t allowed to read this folder. Allow it in System Settings › Privacy & Security › Files and Folders.',
        );
      } else {
        this.setState(
          live,
          'away',
          onRemovableDisk(rule.folder)
            ? 'Its disk isn’t connected. It carries on once it is.'
            : 'Its folder isn’t there. It carries on once it is.',
        );
      }
      // Watched afresh once it is back.
      live.unwatch?.();
      live.unwatch = undefined;
      this.lookAt(live, now + AWAY_MS);
      return;
    }
    if (!live.unwatch) {
      live.unwatch = this.deps.watch(rule.folder, (name) =>
        this.heard(live, name),
      );
    }
    if (kept.limitedUntil !== undefined) delete kept.limitedUntil;
    this.setState(live, 'watching');
    this.take(live, entries, this.now());
  }

  /**
   * Brings the files a rule has taken up to what is in its folder now, and
   * says whether that changed any it is done with. What is gone is
   * forgotten, so nothing is kept of it, and so is one whose number another
   * file has now (see stillThere).
   */
  private settleSeen(live: Live, entries: FolderEntry[]): boolean {
    const present = new Set<string>();
    // A file may have two names in the folder, so each key has a list.
    const unsure = new Map<string, LastSeen[]>();
    for (const entry of entries) {
      present.add(entry.key);
      const now = lastOf(entry);
      if (!now) continue;
      const others = unsure.get(entry.key);
      if (others) others.push(now);
      else unsure.set(entry.key, [now]);
    }
    let changed = false;
    for (const [key, last] of live.seen) {
      if (!present.has(key)) {
        live.seen.delete(key);
        changed = true;
        continue;
      }
      const here = unsure.get(key);
      if (!here) continue;
      // Kept by an older Offlane, with nothing to tell it by: it is taken
      // to be the same this once.
      const same = last ? stillThere(last, here) : here[0];
      if (!same) {
        live.seen.delete(key);
        changed = true;
      } else if (
        !last ||
        same.name !== last.name ||
        !sameContents(same, last)
      ) {
        live.seen.set(key, same);
        changed = true;
      }
    }
    for (const item of live.running.values()) {
      if (!item.last || item.gone) continue;
      const same = stillThere(item.last, unsure.get(item.key) ?? []);
      if (same) item.last = same;
      else item.gone = true;
    }
    return changed;
  }

  /** Tells which files in a folder are Offlane's own work: what rules and
   *  recipes put there, known by itself wherever it is moved, and what
   *  tools, recipes and downloads saved, known where it was saved even once
   *  an app has replaced it with an edited one. */
  private offlanes(folder: string): (entry: FolderEntry) => boolean {
    const made = this.deps.madeElsewhere?.();
    return ({ mark, name, saved }) =>
      this.placed.has(mark) ||
      (made?.(path.join(folder, name), saved) ?? false);
  }

  /** Goes through what is in a rule's folder now: what is new, still and
   *  matching is queued; the rest waits or is passed over for good. */
  private take(live: Live, entries: FolderEntry[], now: number): void {
    const { rule } = live.kept;
    const present = new Set(entries.map(({ key }) => key));
    let changed = this.settleSeen(live, entries);
    for (const key of live.pending.keys()) {
      if (!present.has(key)) live.pending.delete(key);
    }
    const busy = new Set([
      ...live.queue.map(({ key }) => key),
      ...[...live.running.values()].map(({ key }) => key),
    ]);
    const offlanes = this.offlanes(rule.folder);
    const waited = live.pending.size + live.queue.length;
    let soonest = now + ANYWAY_MS;
    for (const entry of entries) {
      const { key, name } = entry;
      if (live.seen.has(key) || busy.has(key)) continue;
      // Its own work, and any other of Offlane's, is never taken.
      if (offlanes(entry)) {
        live.seen.set(key, lastOf(entry));
        changed = true;
        continue;
      }
      // Renamed once it is whole: taken then.
      if (isUnfinished(name)) continue;
      const was = live.pending.get(key);
      if (!was || was.size !== entry.size || was.mtimeMs !== entry.mtimeMs) {
        live.pending.set(key, {
          size: entry.size,
          mtimeMs: entry.mtimeMs,
          since: now,
        });
        soonest = Math.min(soonest, now + STILL_MS);
        continue;
      }
      if (now - was.since < STILL_MS) {
        soonest = Math.min(soonest, was.since + STILL_MS);
        continue;
      }
      live.queue.push({ key, name, byHand: false });
    }
    this.lookAt(live, soonest);
    if (changed) this.keep();
    if (live.pending.size + live.queue.length !== waited) this.emit(CHANGED);
    this.track(this.pump(live));
  }

  // ---- Running

  /** Starts the files waiting, a few at a time. */
  private async pump(live: Live): Promise<void> {
    if (live.pumping) return;
    live.pumping = true;
    try {
      while (live.running.size < AT_ONCE && live.queue.length > 0) {
        if (this.stopped || this.live.get(live.kept.rule.id) !== live) return;
        const item = live.queue.shift()!;
        if (!item.byHand && (!live.kept.rule.on || this.state.paused)) {
          live.queue = live.queue.filter(({ byHand }) => byHand);
          continue;
        }
        await this.begin(live, item);
      }
    } finally {
      live.pumping = false;
    }
  }

  /** Starts a rule's recipe on one file, if it is still as it was and the
   *  rule may take another. */
  private async begin(live: Live, item: Waiting): Promise<void> {
    const { kept } = live;
    const { rule } = kept;
    const now = this.now();
    const file = path.join(rule.folder, item.name);
    const entry = await this.lookFile(file);
    // Gone, or another file by that name now: looked at again next time.
    if (!entry || entry.key !== item.key) {
      live.pending.delete(item.key);
      return;
    }
    const last = lastOf(entry);
    const taken = { ...item, print: entry.print };
    let recipe: Recipe;
    try {
      recipe = await this.deps.recipes.runnable(rule.recipeId);
    } catch (error) {
      // The recipes may be closed already: that says nothing of the file.
      if (this.stopped || this.wasErased(live)) return;
      live.pending.delete(item.key);
      live.seen.set(item.key, last);
      this.record(live, taken, file, {
        outcome: 'failed',
        error: plain(error, 'Its recipe can’t run'),
      });
      return;
    }
    // Stopped meanwhile: the file is taken at the next start.
    if (this.stopped || this.wasErased(live)) return;
    if (!item.byHand) {
      const judged = judge(rule.match, recipe.accepts, entry, now);
      if (!judged.take) {
        // Too new yet: it stays pending, and is looked at again later.
        if (judged.later) return;
        live.pending.delete(item.key);
        live.seen.set(item.key, last);
        this.keep();
        return;
      }
      kept.recent = lastHour(kept.recent, now);
      const why = stopReason(kept, now);
      if (why) return this.stopItself(live, why);
      kept.recent.push(now);
    }
    live.pending.delete(item.key);
    let id: string;
    try {
      id = this.deps.runs.start(recipe, {
        paths: [file],
        recipeId: rule.recipeId,
      });
    } catch (error) {
      live.seen.set(item.key, last);
      this.record(live, taken, file, {
        outcome: 'failed',
        error: plain(error, 'The recipe couldn’t start'),
      });
      return;
    }
    live.running.set(id, { ...taken, file, last });
    this.byRun.set(id, live);
    this.keep();
    this.emit(CHANGED);
  }

  /** A run has ended: the file is dealt with as the rule says, and what
   *  was done is logged. */
  private async ended(live: Live, run: RecipeRunView): Promise<void> {
    const item = live.running.get(run.id);
    if (!item) return;
    live.running.delete(run.id);
    const { kept } = live;
    // Today's free uses are gone: nothing is held against the file, which
    // is taken tomorrow.
    if (run.failed.some(({ error }) => error === LIMIT_REACHED)) {
      if (!item.byHand) {
        kept.limitedUntil = nextDay(this.now());
        kept.recent = kept.recent.slice(0, -1);
        live.queue = live.queue.filter(({ byHand }) => byHand);
        live.pending.clear();
        this.setState(
          live,
          'waiting',
          'Today’s free uses are used up. It carries on tomorrow.',
        );
        this.lookAt(live, kept.limitedUntil);
      }
      this.keep();
      return this.track(this.pump(live));
    }
    // Cut short as the core stops, with nothing made: it isn't logged or
    // remembered, so the file is taken at the next start.
    const finished = run.state === 'done' && run.failed.length === 0;
    if (this.stopped && !finished && run.results.length === 0) return;
    if (!item.gone) {
      live.seen.set(item.key, item.last);
    } else if (await this.cameBack(live, item)) {
      live.seen.set(item.key, item.last);
      // A look meanwhile knew nothing of it, and took it for a new file.
      live.pending.delete(item.key);
      live.queue = live.queue.filter(
        ({ key, byHand }) => byHand || key !== item.key,
      );
    } else {
      // A file given its number meanwhile was passed over as this one.
      this.soon(live);
    }
    const prints = await Promise.all(
      run.results.map(async (file) => {
        const now = await this.lookFile(file);
        if (now && !this.wasErased(live)) this.remember(now.mark);
        return [file, now?.print ?? null] as [string, Fingerprint | null];
      }),
    );
    // Its run may have waited for its turn, and the file been replaced
    // meanwhile: what was taken is what is there now, before it is dealt
    // with, or what it was as the run started if it has gone.
    const filePrint = (await this.lookFile(item.file))?.print ?? item.print;
    // Erased meanwhile: with no rule there now, its file is left alone.
    if (this.wasErased(live)) return;
    if (run.state === 'cancelled') {
      this.record(live, item, item.file, {
        outcome: 'cancelled',
        prints,
        filePrint,
      });
    } else if (run.failed.length > 0 || run.state === 'failed') {
      this.record(live, item, item.file, {
        outcome: 'failed',
        error: run.failed[0]?.error || 'Something went wrong.',
        results: run.results,
        prints,
        filePrint,
      });
    } else {
      if (!item.byHand) kept.failures = 0;
      const original =
        run.results.length > 0
          ? await this.dealWith(live, item)
          : { original: 'kept' as const };
      this.record(live, item, item.file, {
        outcome: 'done',
        results: run.results,
        prints,
        filePrint,
        ...original,
      });
    }
    this.track(this.pump(live));
  }

  /** What becomes of a file its recipe ran on well, as the rule says;
   *  kept, and why, where that can't be done. */
  private async dealWith(
    live: Live,
    item: Running,
  ): Promise<
    Pick<KeptAction, 'original' | 'movedTo' | 'movedPrint' | 'error'>
  > {
    const { original } = live.kept.rule;
    if (original === 'keep') return { original: 'kept' };
    const now = await this.lookFile(item.file);
    if (
      !now ||
      now.print.ino !== item.print.ino ||
      now.size !== item.print.size ||
      now.mtimeMs !== item.print.mtimeMs
    ) {
      return {
        original: 'kept',
        error: 'It changed while its recipe ran, so it was kept.',
      };
    }
    if (original === 'trash') {
      if (!this.deps.trash) return { original: 'kept' };
      try {
        await this.deps.trash(item.file);
        this.tookAway(live, now);
        return { original: 'trashed' };
      } catch (error) {
        return {
          original: 'kept',
          error: plain(error, 'It couldn’t be moved to the Trash.'),
        };
      }
    }
    if (!(await this.isFolder(original.moveTo))) {
      return {
        original: 'kept',
        error: 'The folder to move it to isn’t there, so it was kept.',
      };
    }
    try {
      const movedTo = await moveInto(
        this.deps.move ?? moveNew,
        item.file,
        original.moveTo,
        item.name,
      );
      this.tookAway(live, now);
      const moved = await this.lookFile(movedTo);
      if (moved && !this.wasErased(live)) this.remember(moved.mark);
      return { original: 'moved', movedTo, movedPrint: moved?.print ?? null };
    } catch (error) {
      return {
        original: 'kept',
        error: plain(error, 'It couldn’t be moved, so it was kept.'),
      };
    }
  }

  /** Forgets a file the rule itself took out of its folder, on a disk that
   *  may give its number to the next at once; unless it has another name,
   *  which may be in the folder too. */
  private tookAway(live: Live, was: FolderEntry): void {
    if (lastOf(was) && was.links <= 1) live.seen.delete(was.key);
  }

  /** Notes what a run no rule started saved. With no rules there is
   *  nothing to keep it from: one turned on later never takes what is in
   *  its folder already. */
  private async rememberSaved(files: readonly string[]): Promise<void> {
    if (files.length === 0 || this.live.size === 0) return;
    const { erased } = this;
    for (const file of files) {
      const now = await this.lookFile(file);
      if (erased !== this.erased) return;
      if (now) this.remember(now.mark);
    }
    this.keep();
  }

  /** Notes a file Offlane put in a folder, so no rule takes it. */
  private remember(mark: string): void {
    this.placed.delete(mark);
    this.placed.add(mark);
    while (this.placed.size > MAX_PLACED) {
      this.placed.delete(this.placed.values().next().value!);
    }
  }

  /** Logs what a rule did with a file, counting a failure against it. */
  private record(
    live: Live,
    item: Waiting & Pick<Running, 'print'>,
    file: string,
    action: Partial<KeptAction> & Pick<KeptAction, 'outcome'>,
  ): void {
    // Erased meanwhile: the file's name would come back in the log.
    if (this.wasErased(live)) return;
    const { kept } = live;
    this.state.log.push({
      id: newId(),
      ruleId: kept.rule.id,
      at: this.now(),
      file,
      results: [],
      original: 'kept',
      prints: [],
      filePrint: item.print,
      ...action,
      ...(item.byHand && { byHand: true }),
    });
    if (this.state.log.length > MAX_LOG) {
      this.state.log.splice(0, this.state.log.length - MAX_LOG);
    }
    if (action.outcome === 'failed' && !item.byHand) {
      kept.failures += 1;
      const why = stopReason(kept, this.now());
      // A rule deleted since has nothing to stop.
      const here = this.live.get(kept.rule.id) === live;
      if (why && here && kept.rule.on) this.stopItself(live, why);
    }
    this.keep();
    this.emit(CHANGED);
  }

  /** The recipes kept now, by id: a rule whose recipe was deleted turns
   *  off at once, rather than fail on each file that arrives. */
  async recipesKept(ids: ReadonlySet<string>): Promise<void> {
    await this.ready();
    if (this.problem) return;
    for (const live of this.live.values()) {
      const { rule } = live.kept;
      if (!rule.on || ids.has(rule.recipeId)) continue;
      this.stopItself(live, RECIPE_DELETED, true);
    }
  }

  /** A rule turns itself off, and says why. `quiet` leaves out the
   *  notification, for what the person did themselves. */
  private stopItself(live: Live, why: string, quiet = false): void {
    const { kept } = live;
    kept.rule = { ...kept.rule, on: false };
    kept.stopped = why;
    kept.changed = this.now();
    this.sleep(live);
    live.queue = [];
    this.setState(live, 'off', why);
    this.keep();
    tellChanged(this.folder, 'rule', [kept.rule.id]);
    if (quiet) return;
    try {
      this.deps.tell?.('Folder Rule Stopped', why);
    } catch (error) {
      console.warn('[rules] The person couldn’t be told:', error);
    }
  }

  // ---- Keeping

  /** Writes the rules now, without waiting for it: a change the person made
   *  themselves. */
  private keepNow(): void {
    this.track(this.flush());
  }

  /** Writes the rules soon: changes from handling files come in bursts. */
  private keep(): void {
    if (this.dirty || this.problem) return;
    this.dirty = this.after(() => {
      this.dirty = null;
      void this.flush();
    }, 1_000);
  }

  /** Writes the rules now, after any write under way. */
  async flush(): Promise<void> {
    this.dirty?.();
    this.dirty = null;
    if (!this.known || this.problem) return;
    const state = this.snapshot();
    const { erased } = this;
    const write = this.writing.then(() =>
      // Erased while it waited its turn: it goes with the rest.
      erased === this.erased ? this.deps.file.write(state) : undefined,
    );
    this.writing = write.catch((error) =>
      console.error('[rules] The folder rules couldn’t be kept:', error),
    );
    await this.writing;
  }

  private snapshot(): RulesState {
    const now = this.now();
    return {
      paused: this.state.paused,
      rules: [...this.live.values()].map(({ kept, seen }) => {
        const { seenAs: _before, ...rest } = kept;
        const all = [...seen].slice(-MAX_SEEN);
        const seenAs = all.flatMap(
          ([key, last]): NonNullable<KeptRule['seenAs']> =>
            last ? [[key, last.name, last.size, last.mtimeMs]] : [],
        );
        return {
          ...rest,
          seen: all.map(([key]) => key),
          // A rule that is off starts afresh once on, so no name is kept.
          ...(kept.rule.on && seenAs.length > 0 && { seenAs }),
          recent: lastHour(kept.recent, now),
        };
      }),
      log: this.state.log.map((action) => ({
        ...action,
        results: [...action.results],
        prints: [...action.prints],
      })),
      placed: [...this.placed],
    };
  }

  // ---- Asked of it

  /** Every rule, as it is now. */
  async list(): Promise<RulesList> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
    return {
      paused: this.state.paused,
      rules: [...this.live.values()]
        .filter((live) => !this.unshown.has(live.kept.rule.id))
        .map((live) => this.view(live)),
    };
  }

  private view(live: Live): RuleView {
    const { kept } = live;
    return {
      rule: structuredClone(kept.rule),
      state: kept.rule.on ? live.state : 'off',
      ...(live.note && { note: live.note }),
      ...(kept.stopped && { stopped: true }),
      pending: live.pending.size + live.queue.length,
      running: live.running.size,
      ...(kept.onAt !== undefined && { onAt: kept.onAt }),
    };
  }

  /** Where a rule's results are saved, as Settings says now. */
  private lands(rule: FolderRule, recipe: Recipe): string {
    const { save } = recipe.end;
    if (typeof save === 'object') return save.folder;
    if (save === 'beside') return rule.folder;
    return (this.deps.savePlace?.() ?? 'folder') === 'beside'
      ? rule.folder
      : this.deps.saveDir();
  }

  private placedOf(rule: FolderRule, recipe: Recipe): PlacedRule {
    return {
      rule,
      accepts: recipe.accepts,
      makes: recipeMakes(recipe, this.deps.tools),
      lands: this.lands(rule, recipe),
    };
  }

  /** Why the Offlane folder keeps a rule out: its folder, or the one it
   *  moves files to, is in Offlane's own part of it. Null if it doesn't. */
  private keptOut(rule: FolderRule): string | null {
    const inSupport = this.deps.inOfflaneSupport;
    if (!inSupport) return null;
    const folders = [rule.folder];
    if (typeof rule.original === 'object') folders.push(rule.original.moveTo);
    for (const folder of folders) {
      if (inSupport(folder)) return RULE_KEPT_OUT;
    }
    return null;
  }

  /** The other rules that are on, each with its recipe as it is now; one
   *  whose recipe can't run takes nothing. */
  private async othersOn(id: string): Promise<PlacedRule[]> {
    const others: PlacedRule[] = [];
    for (const { kept } of this.live.values()) {
      if (kept.rule.id === id || !kept.rule.on) continue;
      try {
        const recipe = await this.deps.recipes.runnable(kept.rule.recipeId);
        others.push(this.placedOf(kept.rule, recipe));
      } catch {
        // Its recipe can't run, so it takes nothing.
      }
    }
    return others;
  }

  /**
   * Checks a rule as untrusted, and why it can't be kept: a folder it may
   * not watch, or that isn't there, a recipe that can't run or takes none
   * of what it looks for, or, for one that is on, results or files it
   * moves that would be taken again.
   */
  private async checked(
    raw: unknown,
  ): Promise<
    | { ok: true; rule: FolderRule; recipe: Recipe }
    | { ok: false; problem: string }
  > {
    const read = readRule(raw);
    if (!read.ok) return read;
    const { rule } = read;
    const where = folderProblem(rule.folder, this.deps.home);
    if (where) return { ok: false, problem: where };
    const kept = this.keptOut(rule);
    if (kept) return { ok: false, problem: kept };
    if (!(await this.isFolder(rule.folder))) {
      return { ok: false, problem: 'That folder isn’t there' };
    }
    if (typeof rule.original === 'object') {
      const to = folderProblem(rule.original.moveTo, this.deps.home);
      if (to) return { ok: false, problem: to };
      if (!(await this.isFolder(rule.original.moveTo))) {
        return {
          ok: false,
          problem: 'The folder to move files to isn’t there',
        };
      }
    }
    let recipe: Recipe;
    try {
      recipe = await this.deps.recipes.runnable(rule.recipeId);
    } catch (error) {
      return { ok: false, problem: plain(error, 'Its recipe can’t run') };
    }
    const looked = kindsLookedFor(rule.match);
    if (looked && !looked.some((kind) => recipe.accepts.includes(kind))) {
      return {
        ok: false,
        problem: 'Its recipe doesn’t take any of the kinds it looks for',
      };
    }
    if (rule.on) {
      const problem = rulesProblem(
        this.placedOf(rule, recipe),
        await this.othersOn(rule.id),
      );
      if (problem) return { ok: false, problem };
    }
    return { ok: true, rule, recipe };
  }

  /**
   * Keeps a rule: a new one if it has no id, else in place of the one with
   * its id. Turning one on remembers what is in its folder then, which it
   * never takes; turning one off forgets all it was waiting on. Answers
   * why, rather than throwing, where it can't be kept.
   */
  async save(
    raw: unknown,
  ): Promise<{ ok: true; rule: FolderRule } | { ok: false; problem: string }> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
    const checked = await this.checked(raw);
    if (!checked.ok) return checked;
    let { rule } = checked;
    const before = rule.id ? this.live.get(rule.id) : undefined;
    if (rule.id && !before) {
      return { ok: false, problem: 'That rule isn’t there any more' };
    }
    if (!before && this.live.size >= MAX_RULES) {
      return {
        ok: false,
        problem: `There can be ${MAX_RULES} folder rules at most`,
      };
    }
    if (!rule.id) rule = { ...rule, id: newId() };
    const wasOn = before?.kept.rule.on ?? false;
    const fresh =
      rule.on && (!wasOn || before?.kept.rule.folder !== rule.folder);
    let seen = before?.seen ?? (new Map() as Live['seen']);
    if (fresh) {
      let entries: FolderEntry[];
      try {
        entries = await this.look(rule.folder);
      } catch {
        return { ok: false, problem: 'That folder can’t be read' };
      }
      // What is there now is never taken by it, but by hand.
      seen = new Map(
        entries
          .filter(({ name }) => !isUnfinished(name))
          .map((entry) => [entry.key, lastOf(entry)]),
      );
    }
    // Saved while this was checked: the newer one stands.
    if (rule.id && this.live.get(rule.id) !== before) {
      return { ok: false, problem: 'That rule changed meanwhile. Try again.' };
    }
    const kept: KeptRule = {
      rule,
      seen: [],
      // Nothing of what it did lately is kept once it is off.
      failures: rule.on && !fresh ? (before?.kept.failures ?? 0) : 0,
      recent: rule.on && !fresh ? (before?.kept.recent ?? []) : [],
      ...(fresh
        ? { onAt: this.now() }
        : before?.kept.onAt !== undefined && { onAt: before.kept.onAt }),
      changed: this.now(),
    };
    if (before) {
      this.sleep(before);
      // Runs under way are logged against it still.
      for (const [id, owner] of this.byRun) {
        if (owner === before) this.byRun.delete(id);
      }
    }
    // Off: nothing it saw or waited on is kept.
    const live = this.hold(kept, rule.on ? seen : new Map());
    if (before) {
      live.running = before.running;
      for (const id of live.running.keys()) this.byRun.set(id, live);
    }
    // The person's own change shows at once.
    this.unshown.delete(rule.id);
    this.keepNow();
    this.emit(CHANGED);
    tellChanged(this.folder, 'rule', [rule.id]);
    return { ok: true, rule: structuredClone(rule) };
  }

  /** Deletes a rule: nothing more is taken, and what it saw is forgotten.
   *  What it did stays in the log, with Undo. Made through the Offlane
   *  folder, while one is used; what the person should be told, if
   *  anything. */
  async remove(id: string): Promise<string | null> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
    const live = isRuleId(id) ? this.live.get(id) : undefined;
    if (!live) throw new Error('That rule isn’t there any more');
    return deleteThrough(this.folder, 'rule', id, () => this.folderRemove(id));
  }

  // ---- The Offlane folder

  /** Tells `told` of each change and deletion from now on; null stops. */
  tellFolder(told: FolderTold | null): void {
    this.folder = told;
  }

  /** The rules kept, once read; throws where they can't be read, so that
   *  nothing of them is written to the folder or deleted from it. */
  private async folderReady(): Promise<void> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
  }

  /** The ids of every rule kept here. */
  async folderIds(): Promise<string[]> {
    await this.folderReady();
    return [...this.live.keys()];
  }

  /** A rule as it is kept, and when it last changed; null where it isn't
   *  here. What it has seen and done stays on this Mac. */
  async folderRead(
    id: string,
  ): Promise<{ rule: FolderRule; changed: number } | null> {
    await this.folderReady();
    const live = this.live.get(id);
    if (!live) return null;
    return {
      rule: structuredClone(live.kept.rule),
      changed: live.kept.changed ?? live.kept.onAt ?? 0,
    };
  }

  /**
   * Keeps a rule taken in from the Offlane folder, checked already. It
   * arrives off, having seen nothing, whatever it was where it came from:
   * its folders here aren't the other Mac's, and it may move files to the
   * Trash. A rule here already stays as it is.
   */
  async folderTakeIn(rule: FolderRule, changed: number): Promise<void> {
    await this.folderReady();
    if (this.live.has(rule.id)) return;
    if (this.live.size >= MAX_RULES) {
      throw new Error(`There can be ${MAX_RULES} folder rules at most`);
    }
    this.hold(
      {
        rule: { ...structuredClone(rule), on: false },
        seen: [],
        failures: 0,
        recent: [],
        changed,
      },
      new Map(),
    );
    // Listed at the swap, with everything else taken in.
    this.unshown.add(rule.id);
    this.keep();
  }

  /** Lists the rules taken in that are put in place now, every one for
   *  null, at once. */
  folderShown(ids: ReadonlySet<string> | null): void {
    let shown = false;
    for (const id of ids ?? [...this.unshown]) {
      shown = this.unshown.delete(id) || shown;
    }
    if (shown) this.emit(CHANGED);
  }

  /** Deletes a rule here; one that isn't here is no matter. */
  async folderRemove(id: string): Promise<void> {
    await this.folderReady();
    const live = this.live.get(id);
    if (!live) return;
    this.sleep(live);
    this.live.delete(id);
    this.unshown.delete(id);
    // Its runs under way are still logged as they end, with Undo.
    this.keepNow();
    this.emit(CHANGED);
  }

  /** Pauses every rule, or carries on: files that arrived meanwhile are
   *  taken then. */
  async pause(paused: boolean): Promise<void> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
    if (this.state.paused === paused) return;
    this.state.paused = paused;
    for (const live of this.live.values()) {
      if (paused) {
        this.sleep(live);
        if (live.kept.rule.on) {
          this.setState(live, 'waiting', 'All rules are paused');
        }
      } else {
        this.setState(live, 'off');
        this.wake(live);
      }
    }
    this.keepNow();
    this.emit(CHANGED);
  }

  /**
   * What a rule, kept or not, would do to each file in its folder now, as
   * Run on What's Here would: which it would run on, and why it passes over
   * the rest. Answers why, where the rule itself can't be.
   */
  async dryRun(
    raw: unknown,
  ): Promise<
    | { ok: true; files: DryRunFile[]; more: number }
    | { ok: false; problem: string }
  > {
    await this.ready();
    const checked = await this.checked(raw);
    if (!checked.ok) return checked;
    const { rule, recipe } = checked;
    let entries: FolderEntry[];
    try {
      entries = await this.look(rule.folder);
    } catch {
      return { ok: false, problem: 'That folder can’t be read' };
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    const offlanes = this.offlanes(rule.folder);
    const now = this.now();
    const files = entries.slice(0, MAX_HERE).map((entry) => {
      const { name } = entry;
      if (offlanes(entry)) {
        return { name, will: 'skip' as const, why: 'Offlane made it' };
      }
      const judged = judge(rule.match, recipe.accepts, entry, now);
      return judged.take
        ? { name, will: 'run' as const }
        : { name, will: 'skip' as const, why: judged.why };
    });
    return { ok: true, files, more: Math.max(0, entries.length - MAX_HERE) };
  }

  /**
   * Run on What's Here: runs a kept rule, on or off, on the files named in
   * its folder that it would take, as the dry run listed them. These don't
   * count towards its stopping itself, as the person chose them. Says how
   * many were started.
   */
  async runHere(id: string, names: readonly string[]): Promise<number> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
    const live = this.live.get(id);
    if (!live) throw new Error('That rule isn’t there any more');
    const { rule } = live.kept;
    const keptOut = this.keptOut(rule);
    if (keptOut) throw new Error(keptOut);
    const recipe = await this.deps.recipes.runnable(rule.recipeId);
    let entries: FolderEntry[];
    try {
      entries = await this.look(rule.folder);
    } catch {
      throw new Error('Its folder can’t be read');
    }
    const byName = new Map(entries.map((entry) => [entry.name, entry]));
    const busy = new Set([
      ...live.queue.map(({ key }) => key),
      ...[...live.running.values()].map(({ key }) => key),
    ]);
    const offlanes = this.offlanes(rule.folder);
    const now = this.now();
    let started = 0;
    for (const name of new Set(names)) {
      const entry = byName.get(name);
      if (!entry || busy.has(entry.key) || offlanes(entry)) continue;
      if (!judge(rule.match, recipe.accepts, entry, now).take) continue;
      live.queue.push({ key: entry.key, name, byHand: true });
      busy.add(entry.key);
      started += 1;
    }
    this.emit(CHANGED);
    this.track(this.pump(live));
    return started;
  }

  /** The log, newest first, a page at a time: those before the action
   *  `before`, if given. */
  async log(
    before?: string,
    limit = 100,
  ): Promise<{ actions: RuleAction[]; more: boolean }> {
    await this.ready();
    if (this.problem) throw new Error(this.problem);
    const newest = [...this.state.log].reverse();
    const from = before ? newest.findIndex(({ id }) => id === before) + 1 : 0;
    if (before && from === 0) return { actions: [], more: false };
    const page = newest.slice(from, from + limit);
    return {
      actions: page.map(
        ({
          prints: _prints,
          filePrint: _taken,
          movedPrint: _moved,
          ...action
        }) => structuredClone(action),
      ),
      more: from + limit < newest.length,
    };
  }

  /**
   * Undoes one action: what it saved goes to the Trash, if unchanged since
   * and not a file a rule ran on nor one another action still claims; a
   * file it moved is put back where it was, under a free name, and
   * remembered so no rule takes it again. Once.
   */
  async undo(actionId: string): Promise<RuleUndo> {
    await this.ready();
    const said: RuleUndo = {
      moved: 0,
      left: 0,
      restored: false,
      inTrash: false,
    };
    const action = this.state.log.find(({ id }) => id === actionId);
    if (!action || action.undone) return said;
    action.undone = true;
    const now = new Map(
      await Promise.all(
        action.results.map(
          async (file) =>
            [file, (await this.lookFile(file))?.print ?? null] as const,
        ),
      ),
    );
    const rest = this.state.log.filter((one) => one !== action);
    const plan = undoPlan({
      made: action.results,
      recorded: new Map(action.prints),
      now,
      // Another action claims a result only while it is still as that
      // action took or saved it: one whose file or result has gone or been
      // replaced since doesn't hold back a later action saved under the
      // same names.
      originals: originalsOf({
        made: action.results,
        now,
        own: [action.file],
        others: rest.map(
          ({ file, filePrint }) => new Map([[file, filePrint ?? null]]),
        ),
      }),
      others: claimedByOthers({
        made: action.results,
        now,
        others: rest.map(({ prints }) => new Map(prints)),
      }),
    });
    for (const file of plan.trash) {
      try {
        if (!this.deps.trash) break;
        await this.deps.trash(file);
        said.moved += 1;
      } catch (error) {
        console.warn('[rules] A result couldn’t go to the Trash:', error);
      }
    }
    said.left = action.results.length - said.moved;
    // Those left as another action's haven't changed, and are told apart
    // so that a face never says they have.
    if (plan.theirs.length > 0) said.theirs = plan.theirs.length;
    if (action.original === 'moved' && action.movedTo && action.movedPrint) {
      const there = await this.lookFile(action.movedTo);
      const was = action.movedPrint;
      if (
        there &&
        there.print.ino === was.ino &&
        there.size === was.size &&
        there.mtimeMs === was.mtimeMs
      ) {
        try {
          // Remembered first, so its own rule doesn't take it as new; and
          // again as it is there, in case it was copied across disks.
          this.remember(there.mark);
          const back = await moveInto(
            this.deps.move ?? moveNew,
            action.movedTo,
            path.dirname(action.file),
            path.basename(action.file),
          );
          const put = await this.lookFile(back);
          if (put) this.remember(put.mark);
          said.restored = true;
        } catch (error) {
          console.warn('[rules] A file couldn’t be put back:', error);
        }
      }
    }
    if (action.original === 'trashed') said.inTrash = true;
    if (said.moved === 0 && !said.restored) action.undone = false;
    this.keep();
    this.emit(CHANGED);
    return said;
  }

  /** Resolves once nothing is being looked at or started: for tests. */
  async idle(): Promise<void> {
    for (let tries = 0; tries < 1_000; tries += 1) {
      const busy = [
        ...this.work,
        ...[...this.live.values()].flatMap(({ looking }) =>
          looking ? [looking] : [],
        ),
      ];
      await Promise.all(busy);
      await new Promise((resolve) => setImmediate(resolve));
      if (
        this.work.size === 0 &&
        [...this.live.values()].every(({ looking }) => !looking)
      ) {
        return;
      }
    }
  }
}
