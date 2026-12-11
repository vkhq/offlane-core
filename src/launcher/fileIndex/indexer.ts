// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps Offlane's own index of files up to date: the home folder, and any
// others the person added, listed by name and folder. It looks through them
// all as it starts and once a day, and in between hears of each change from
// the folders' watch (FSEvents), so that only what changed is looked at
// again. It waits while the disk has little space left, and goes on once
// there is more.
//
// It is the one writer of the index (./writer.ts): nothing else makes,
// writes or deletes it. It never reads it for a search either; the files
// view reads it on a connection of its own (./reader.ts), and learns how it
// is getting on only from what this reports. It runs in the index's own
// process (./serve.ts), never in the core, and is told what to do only
// through `start`, `lookAgain`, `foldersChanged`, `erase` and `stop`.
//
// A look through everything notes where it is as it goes, and as it stops,
// so that a core stopped part way (an update, a quit) carries on from there
// rather than starting over. An index an older Offlane kept is copied into
// the current layout first, while it still answers searches.
//
// It only ever reads the disk: no file is changed, moved or deleted from
// here but the index's own. Everything that touches the Mac is passed in,
// so unit tests run it with fakes. No Electron import.
import { existsSync } from 'node:fs';
import { lstat, statfs } from 'node:fs/promises';
import path from 'node:path';

import {
  BATCHES_PER_SAVE,
  belongsInIndex,
  changesToLook,
  type FileIndexProgress,
  type FileIndexState,
  indexRoots,
  leftOutOfHome,
  type LookState,
  lookPlan,
  MAX_CHANGES,
  MAX_PENDING,
  planFolder,
  readLookState,
  REPORT_EVERY_MS,
  rootOf,
  waitsForDisk,
} from '../../../shared/launcher/fileIndex';
import { IGNORE_FILE, type KeepsFile } from '../providers/ignore';
import type { Clock } from '../scheduler';

import { convertOlder } from './convert';
import { crawl, type ReadFolder } from './crawl';
import { eraseIndex } from './erase';
import { indexBytes, META, OLDER_FILE } from './layout';
import { type WatchTree, watchTree } from './watch';
import {
  eraseOlder,
  type IndexEntry,
  type IndexWriter,
  openIndexWriter,
} from './writer';

/** How long after hearing of a change it looks: changes come in bursts,
 *  and a file being written is looked at once it is whole. */
export const SETTLE_MS = 1_500;
/** How often it looks through everything, for changes not heard of. */
export const LOOK_EVERY_MS = 24 * 3_600_000;
/** How often the free space is read again while it waits for more. */
export const DISK_EVERY_MS = 10 * 60_000;

export interface FileIndexerDeps {
  /** The launcher's folder, where the database is kept. */
  dir: string;
  home: string;
  /** The folders the person added, besides their home folder. */
  folders: () => readonly string[];
  /** Which paths the ignore file lets be listed, as it is now. */
  keeps: () => Promise<KeepsFile>;
  /** A path as it is on disk now; null for one that is gone. */
  stat?: (filePath: string) => Promise<IndexEntry | null>;
  read?: ReadFolder;
  watch?: WatchTree;
  /** The free space, in bytes, on the disk the database is on; null when
   *  it can't be read. */
  freeSpace?: (dir: string) => Promise<number | null>;
  clock?: Clock;
  /** Waits a moment between folders while it looks. */
  breathe?: () => Promise<void>;
  /** Told how it is getting on: at once when its state changes, and
   *  otherwise at most every REPORT_EVERY_MS. */
  report?: (progress: FileIndexProgress) => void;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

const statOnDisk = async (filePath: string): Promise<IndexEntry | null> => {
  const info = await lstat(filePath).catch(() => null);
  return info
    ? {
        path: filePath,
        folder: info.isDirectory(),
        mtime: Math.round(info.mtimeMs),
      }
    : null;
};

const freeOnDisk = async (dir: string): Promise<number | null> => {
  const info = await statfs(dir).catch(() => null);
  return info ? info.bavail * info.bsize : null;
};

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

export class FileIndexer {
  private readonly clock: Clock;
  private db: IndexWriter | null = null;
  /** Whether it should be running: it may be turned off while it starts. */
  private wanted = false;
  private starting: Promise<boolean> | null = null;
  private failed: string | null = null;
  /** Waiting for disk space: nothing is written meanwhile. */
  private waiting = false;
  /** Copying an older Offlane's index into the current layout. */
  private converting = false;
  /** Whether there is an older Offlane's index to copy first. */
  private older = false;
  /** Whether no look through everything has ended yet. */
  private firstLook = false;
  /** The look through everything under way, if one is, and whether
   *  another was asked for meanwhile. */
  private looking: Promise<void> | null = null;
  private lookAgainAfter = false;
  /** Where the look under way could carry on from, as of the last batch
   *  written. */
  private lastSafe: LookState | null = null;
  /** Paths heard of that are still to be looked at, or that so many
   *  changed that everything is to be. */
  private heard = new Set<string>();
  private everything = false;
  private applying: Promise<void> | null = null;
  /** Each look's number: what a look through everything didn't see, it
   *  forgets. */
  private generation = 0;
  private roots: string[] = [];
  private unreadable = 0;
  private bytes = 0;
  /** What stops each thing started. */
  private unwatch: (() => void)[] = [];
  private settle: (() => void) | null = null;
  private daily: (() => void) | null = null;
  private diskCheck: (() => void) | null = null;
  /** What was last reported, when, and the report waiting to go. */
  private reported: { state: FileIndexState; at: number } | null = null;
  private reportLater: (() => void) | null = null;

  constructor(private readonly deps: FileIndexerDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Whether a path is the index's own folder, or in it, or the home
   *  folder's Library. The index's own folder is never listed: each write
   *  to the database would be heard of as a change, and looking at it
   *  would write again, for ever. */
  private leftOut(filePath: string): boolean {
    const own = this.deps.dir;
    return (
      filePath === own ||
      filePath.startsWith(`${own}/`) ||
      leftOutOfHome(filePath, this.deps.home, this.roots)
    );
  }

  /** The ignore file's say, with what is never listed left out too. */
  private async keeping(): Promise<KeepsFile> {
    const keeps = await this.deps.keeps();
    return (file) => !this.leftOut(file.path) && keeps(file);
  }

  /** Whether it is on and keeping the index. */
  isOn(): boolean {
    return this.db !== null;
  }

  /**
   * Turns it on: opens the database (making it if there is none), copies
   * an older Offlane's index into it if there is one, looks through every
   * folder, carrying on from where a look stopped, and starts watching
   * them. False if the database couldn't be opened. Settles once it is
   * open: the rest goes on after.
   */
  start(): Promise<boolean> {
    this.wanted = true;
    if (this.db) return Promise.resolve(true);
    if (this.starting) return this.starting;
    this.starting = this.startNow().finally(() => {
      this.starting = null;
      this.report(true);
    });
    this.report(true);
    return this.starting;
  }

  private async startNow(): Promise<boolean> {
    const { dir } = this.deps;
    let db: IndexWriter;
    this.older = existsSync(path.join(dir, OLDER_FILE));
    try {
      db = await openIndexWriter(dir, this.older);
    } catch (error) {
      console.error('[launcher] The file index couldn’t be opened:', error);
      this.failed = 'The file index couldn’t be opened.';
      return false;
    }
    // Turned off while it opened.
    if (!this.wanted) {
      db.close();
      return false;
    }
    this.failed = null;
    this.db = db;
    this.converting = this.older && db.meta(META.complete) !== '1';
    // Copying an older index is no first look: it lists all at the end.
    this.firstLook = !this.converting && db.meta(META.looked) === null;
    this.unreadable = Number(db.meta(META.unreadable) ?? 0) || 0;
    this.generation = this.clock.now();
    this.roots = indexRoots(this.deps.home, this.deps.folders());
    db.setRoots(this.roots);
    // A folder taken off the list while it was off. Not while an older
    // index is still to be copied: what it lists is kept to the end.
    if (!this.converting) db.keepOnly(this.roots);
    void this.measure();
    void this.lookEverything();
    return true;
  }

  /** Turns it off, noting where a look under way is, so that the next
   *  start carries on from there. What was listed is kept. */
  async stop(): Promise<void> {
    this.wanted = false;
    await this.starting?.catch(() => false);
    this.saveLook();
    this.halt();
    await this.looking?.catch(() => {});
    await this.applying?.catch(() => {});
    this.report(true);
  }

  private halt(): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    this.settle?.();
    this.settle = null;
    this.daily?.();
    this.daily = null;
    this.diskCheck?.();
    this.diskCheck = null;
    this.reportLater?.();
    this.reportLater = null;
    this.heard.clear();
    this.everything = false;
    this.waiting = false;
    this.converting = false;
    this.lastSafe = null;
    this.db?.close();
    this.db = null;
  }

  /**
   * Turns it off and deletes the database, of every layout, every part of
   * it, so that nothing of what it listed is left. The files themselves
   * are never touched.
   */
  async erase(): Promise<void> {
    this.wanted = false;
    await this.starting?.catch(() => false);
    // Nothing is saved: it is all to go.
    this.halt();
    await this.looking?.catch(() => {});
    await this.applying?.catch(() => {});
    await eraseIndex(this.deps.dir);
    this.bytes = 0;
    this.unreadable = 0;
    this.failed = null;
    this.firstLook = false;
    this.report(true);
  }

  /** The folders to look in have changed: those taken off are forgotten,
   *  and those added are looked through. */
  foldersChanged(): void {
    const db = this.db;
    if (!db) return;
    this.roots = indexRoots(this.deps.home, this.deps.folders());
    db.setRoots(this.roots);
    if (!this.converting) db.keepOnly(this.roots);
    void this.measure();
    void this.lookEverything();
  }

  /** Looks through everything again, as the person asked. */
  lookAgain(): void {
    if (this.db) void this.lookEverything();
  }

  /** Whether the disk has too little space for it to go on. */
  private async checkDisk(): Promise<boolean> {
    const free = await (this.deps.freeSpace ?? freeOnDisk)(this.deps.dir).catch(
      () => null,
    );
    this.waiting = waitsForDisk(free, this.waiting);
    if (this.waiting && !this.diskCheck) this.waitForDisk();
    return this.waiting;
  }

  /** Waiting for space: nothing is watched or written, and the free space
   *  is read again now and then. Once there is enough, the look carries
   *  on, as changes weren't heard meanwhile. */
  private waitForDisk(): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    this.heard.clear();
    this.everything = false;
    this.diskCheck?.();
    const db = this.db;
    this.report(true);
    // A look reads the free space first, and waits again if there still
    // isn't enough.
    this.diskCheck = this.clock.wait(DISK_EVERY_MS, () => {
      this.diskCheck = null;
      if (this.db === db && db) void this.lookEverything();
    });
  }

  /** Settles once nothing is under way: no start, no look and no change
   *  being looked at. */
  async idle(): Promise<void> {
    for (;;) {
      const busy = this.starting ?? this.looking ?? this.applying;
      if (!busy) return;
      await busy.catch(() => {});
    }
  }

  /** Looks through every folder, and forgets what is no longer there. One
   *  look at a time: asked for during one, another follows it. */
  lookEverything(): Promise<void> {
    if (this.looking) {
      this.lookAgainAfter = true;
      return this.looking;
    }
    this.looking = this.lookNow()
      .catch((error) => {
        console.error('[launcher] Looking for files failed:', error);
      })
      .finally(() => {
        this.looking = null;
        this.report(true);
        if (this.lookAgainAfter && this.db) {
          this.lookAgainAfter = false;
          void this.lookEverything();
          return;
        }
        this.lookAgainAfter = false;
        // What was heard of while it looked.
        if (this.db && (this.heard.size > 0 || this.everything)) {
          this.later();
        }
      });
    this.report(true);
    return this.looking;
  }

  /** Notes where the look under way is, as of the last batch written. One
   *  with too many folders still to read is started again instead. */
  private saveLook(): void {
    const db = this.db;
    const safe = this.lastSafe;
    if (!db || !safe) return;
    try {
      db.setMeta(
        META.look,
        safe.pending.length > MAX_PENDING ? null : JSON.stringify(safe),
      );
    } catch (error) {
      console.warn(
        '[launcher] Where the file index is couldn’t be saved:',
        error,
      );
    }
  }

  /** Copies an older Offlane's index into the current one, if there is
   *  one still to copy. False if told to stop first. */
  private async convert(db: IndexWriter): Promise<boolean> {
    if (!this.converting) return true;
    this.report(true);
    const ended = await convertOlder(this.deps.dir, {
      writer: db,
      stopped: () => this.db !== db,
      breathe: this.deps.breathe ?? nextTurn,
      copied: () => this.report(false),
    });
    if (ended === 'stopped') return false;
    this.converting = false;
    if (ended === 'done') {
      // The current file answers now, and holds all the older one did,
      // which was looked through already: no "so far" is shown.
      await eraseOlder(this.deps.dir);
      this.older = false;
      if (db.meta(META.looked) === null) {
        db.setMeta(META.looked, String(this.clock.now()));
      }
      this.firstLook = false;
    } else {
      // An older file of no use: the current one answers, and the older
      // one goes once a look through everything has filled it.
      db.setMeta(META.complete, '1');
      this.firstLook = db.meta(META.looked) === null;
    }
    db.keepOnly(this.roots);
    this.report(true);
    return true;
  }

  private async lookNow(): Promise<void> {
    const db = this.db;
    if (!db) return;
    if (await this.checkDisk()) return;
    if (this.db !== db) return;
    if (!(await this.convert(db))) return;
    if (this.db !== db) return;
    const saved = readLookState(db.meta(META.look));
    const generation =
      saved?.generation ?? Math.max(this.generation + 1, this.clock.now());
    this.generation = generation;
    const keeps = await this.keeping();
    let unreadable = saved?.unreadable ?? 0;
    const done = saved
      ? saved.done.filter((one) => this.roots.includes(one))
      : [];
    // A folder taken off the list while it was off, or while it looked.
    db.keepOnly(this.roots);
    this.watchAll();
    // The list is replaced, never changed in place, as folders are added
    // or taken off: this goes through it as it was when the look began.
    for (const { root, start } of lookPlan(this.roots, saved)) {
      // Turned off, waiting for space, or the folder taken off the list.
      const stopped = () =>
        this.db !== db || this.waiting || !this.roots.includes(root);
      this.lastSafe = {
        generation,
        done: [...done],
        current: root,
        pending: [...start],
        unreadable,
      };
      let batches = 0;
      const ended = await crawl(start, {
        read: this.deps.read,
        keeps,
        breathe: this.deps.breathe,
        put: async (entries, resumeFrom) => {
          if (stopped()) return;
          db.put(entries, generation);
          // Written: a look stopped from here on carries on after it.
          this.lastSafe = {
            generation,
            done: [...done],
            current: root,
            pending: resumeFrom(),
            unreadable,
          };
          batches += 1;
          if (batches % BATCHES_PER_SAVE === 0) {
            this.saveLook();
            await this.checkDisk();
          }
          this.report(false);
        },
        unreadable: (folder) => {
          unreadable += 1;
          if (!stopped()) db.keepTree(folder, generation);
        },
        stopped,
      });
      if (this.db !== db) return;
      if (this.waiting) {
        this.saveLook();
        return;
      }
      // The folder was taken off the list: what was listed of it goes.
      if (!this.roots.includes(root)) {
        db.keepOnly(this.roots);
        continue;
      }
      // What wasn't seen is gone, or is left out now.
      if (ended === 'done') {
        db.sweep(
          root,
          generation,
          this.roots.filter(
            (one) => one !== root && rootOf(one, [root]) === root,
          ),
        );
        done.push(root);
        this.lastSafe = {
          generation,
          done: [...done],
          current: null,
          pending: [],
          unreadable,
        };
        this.saveLook();
      }
    }
    if (this.db !== db) return;
    // A whole look: the next starts afresh.
    this.lastSafe = null;
    db.setMeta(META.look, null);
    db.setMeta(META.unreadable, String(unreadable));
    db.setMeta(META.looked, String(this.clock.now()));
    this.unreadable = unreadable;
    this.firstLook = false;
    // The current file is whole now: an older Offlane's goes.
    if (this.older) {
      await eraseOlder(this.deps.dir);
      this.older = false;
    }
    await this.measure();
    this.lookDaily();
  }

  /** Watches each folder looked in, afresh. */
  private watchAll(): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    const db = this.db;
    const watch = this.deps.watch ?? watchTree;
    for (const root of this.roots) {
      this.unwatch.push(
        watch(
          root,
          (filePath) => this.heardOf(filePath),
          // Nothing more is heard from this folder: the next look through
          // everything watches it again.
          () => {
            if (this.db === db) this.lookDaily();
          },
        ),
      );
    }
  }

  /** A path changed (null: something did, it isn't known what). Only what
   *  belongs in the index is looked at again. */
  private heardOf(filePath: string | null): void {
    if (!this.db || this.waiting) return;
    if (filePath === null) this.everything = true;
    else {
      const root = rootOf(filePath, this.roots);
      if (!root || !belongsInIndex(filePath, root)) return;
      if (this.leftOut(filePath)) return;
      this.heard.add(filePath);
      if (this.heard.size > MAX_CHANGES) this.everything = true;
    }
    this.later();
  }

  /** Looks at what changed soon, however many changes follow. */
  private later(): void {
    this.settle?.();
    this.settle = this.clock.wait(SETTLE_MS, () => {
      this.settle = null;
      void this.applyHeard();
    });
  }

  /** Looks at what was heard of. Waits for a look through everything that
   *  is under way: it may see the same. */
  applyHeard(): Promise<void> {
    // Whichever is under way looks at what is left once it is done.
    if (this.looking) return this.looking;
    if (this.applying) return this.applying;
    const paths = this.heard;
    const everything = this.everything;
    this.heard = new Set();
    this.everything = false;
    if (everything) return this.lookEverything();
    const changes = changesToLook(paths);
    if ('everything' in changes) return this.lookEverything();
    this.applying = this.apply(changes.paths)
      .catch((error) => {
        console.error('[launcher] Changed files couldn’t be listed:', error);
      })
      .finally(() => {
        this.applying = null;
        this.report(false);
        // What was heard of while it looked.
        if (this.db && (this.heard.size > 0 || this.everything)) {
          this.later();
        }
      });
    return this.applying;
  }

  private async apply(paths: readonly string[]): Promise<void> {
    const db = this.db;
    if (!db || paths.length === 0) return;
    if (await this.checkDisk()) return;
    const stat = this.deps.stat ?? statOnDisk;
    const keeps = await this.keeping();
    const ignoreFile = path.join(this.deps.home, IGNORE_FILE);
    const stopped = () => this.db !== db || this.waiting;
    for (const filePath of paths) {
      if (stopped()) return;
      // The ignore file changed: what it leaves out may have too.
      if (filePath === ignoreFile) {
        void this.lookEverything();
      }
      const now = await stat(filePath);
      if (stopped()) return;
      if (!now) {
        db.removeTree(filePath);
        continue;
      }
      if (!keeps(now)) {
        // Left out now: it, and all inside it, goes.
        db.removeTree(filePath);
        continue;
      }
      const root = rootOf(filePath, this.roots);
      if (root === filePath) continue;
      const known = db.get(filePath);
      db.put([now], this.generation);
      const enters =
        now.folder &&
        planFolder(
          path.basename(filePath),
          path.basename(path.dirname(filePath)),
        ) === 'enter';
      if (!enters) {
        // A folder that became a file, or one never looked into: nothing
        // listed inside it stays.
        if (known?.folder) db.removeInside(filePath);
        continue;
      }
      // A folder new here (made, or moved in) is looked through; one known
      // already has had its own changes heard of.
      if (!known?.folder) {
        await crawl(filePath, {
          read: this.deps.read,
          keeps,
          breathe: this.deps.breathe,
          put: (entries) => {
            if (!stopped()) db.put(entries, this.generation);
          },
          unreadable: () => {},
          stopped,
        });
      }
    }
    if (stopped()) return;
    await this.measure();
  }

  /** Looks through everything again in a day, watching afresh. */
  private lookDaily(): void {
    this.daily?.();
    const db = this.db;
    this.daily = this.clock.wait(LOOK_EVERY_MS, () => {
      this.daily = null;
      if (this.db === db && db) void this.lookEverything();
    });
  }

  private async measure(): Promise<void> {
    this.bytes = await indexBytes(this.deps.dir).catch(() => this.bytes);
  }

  private state(): FileIndexState {
    if (this.failed && !this.db) return 'failed';
    if (!this.db) return this.starting ? 'starting' : 'off';
    if (this.waiting) return 'waiting';
    if (this.converting) return 'converting';
    if (this.looking) return 'looking';
    return 'ready';
  }

  /** How it is getting on now. */
  progress(): FileIndexProgress {
    const state = this.state();
    const on = this.db !== null;
    return {
      state,
      files: on ? (this.db?.count() ?? 0) : 0,
      bytes: on ? this.bytes : 0,
      unreadable: on ? this.unreadable : 0,
      firstLook: on && this.firstLook,
      answers: on ? (this.converting ? 'older' : 'current') : null,
      ...(state === 'failed' && this.failed && { message: this.failed }),
    };
  }

  /** Says how it is getting on: at once when `now` or its state changed,
   *  else once REPORT_EVERY_MS has passed since the last. */
  private report(now: boolean): void {
    const tell = this.deps.report;
    if (!tell) return;
    const state = this.state();
    const at = this.clock.now();
    const last = this.reported;
    if (
      now ||
      !last ||
      last.state !== state ||
      at - last.at >= REPORT_EVERY_MS
    ) {
      this.reportLater?.();
      this.reportLater = null;
      this.reported = { state, at };
      tell(this.progress());
      return;
    }
    this.reportLater ??= this.clock.wait(
      REPORT_EVERY_MS - (at - last.at),
      () => {
        this.reportLater = null;
        this.reported = { state: this.state(), at: this.clock.now() };
        tell(this.progress());
      },
    );
  }
}
