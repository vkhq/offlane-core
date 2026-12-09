// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's own index of files, for when Spotlight misses them: the home
// folder, and any others the person added, listed by name and path while
// it is turned on. It looks through them all as it starts and once a day,
// and in between hears of each change from the folders' watch (FSEvents),
// so that only what changed is looked at again. It waits while the disk
// has little space left, and goes on, looking through everything again,
// once there is more.
//
// It is the one owner of its database (./store.ts): nothing else opens,
// writes or deletes it. It only ever reads the disk: no file is changed,
// moved or deleted from here. Everything that touches the Mac is passed
// in, so unit tests run it with fakes. No Electron import.
import { lstat, statfs } from 'node:fs/promises';
import path from 'node:path';

import {
  belongsInIndex,
  changesToLook,
  type FileIndexStatus,
  indexRoots,
  MAX_CHANGES,
  planFolder,
  rootOf,
  waitsForDisk,
} from '../../../shared/launcher/fileIndex';
import { IGNORE_FILE, type KeepsFile } from '../providers/ignore';
import type { Clock } from '../scheduler';

import { crawl, type ReadFolder } from './crawl';
import {
  eraseFileIndex,
  type FileIndexDb,
  fileIndexBytes,
  type IndexEntry,
  INDEX_READ,
  openFileIndex,
} from './store';
import { type WatchTree, watchTree } from './watch';

/** How long after hearing of a change it looks: changes come in bursts,
 *  and a file being written is looked at once it is whole. */
export const SETTLE_MS = 1_500;
/** How often it looks through everything, for changes not heard of. */
export const LOOK_EVERY_MS = 24 * 3_600_000;
/** How often the free space is read again while it waits for more. */
export const DISK_EVERY_MS = 10 * 60_000;
/** How many batches are written between readings of the free space while
 *  it looks through everything. */
const BATCHES_PER_DISK_CHECK = 20;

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

export class FileIndexer {
  private readonly clock: Clock;
  private db: FileIndexDb | null = null;
  /** Whether it should be running: it may be turned off while it starts. */
  private wanted = false;
  private starting: Promise<boolean> | null = null;
  private failed: string | null = null;
  /** Waiting for disk space: nothing is written meanwhile. */
  private waiting = false;
  /** The look through everything under way, if one is, and whether
   *  another was asked for meanwhile. */
  private looking: Promise<void> | null = null;
  private lookAgain = false;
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
  private files = 0;
  private bytes = 0;
  /** What stops each thing started. */
  private unwatch: (() => void)[] = [];
  private settle: (() => void) | null = null;
  private daily: (() => void) | null = null;
  private diskCheck: (() => void) | null = null;

  constructor(private readonly deps: FileIndexerDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Whether a path is the index's own folder, or in it. It is never
   *  listed: each write to the database would be heard of as a change,
   *  and looking at it would write again, for ever. */
  private isOwn(filePath: string): boolean {
    const own = this.deps.dir;
    return filePath === own || filePath.startsWith(`${own}/`);
  }

  /** The ignore file's say, with the index's own folder left out too. */
  private async keeping(): Promise<KeepsFile> {
    const keeps = await this.deps.keeps();
    return (file) => !this.isOwn(file.path) && keeps(file);
  }

  /** Whether it is on and keeping the index. */
  isOn(): boolean {
    return this.db !== null;
  }

  /**
   * Turns it on: opens the database (making it if there is none), looks
   * through every folder and starts watching them. False if the database
   * couldn't be opened. Settles once it is open: looking goes on after.
   */
  start(): Promise<boolean> {
    this.wanted = true;
    if (this.db) return Promise.resolve(true);
    return (this.starting ??= this.startNow().finally(() => {
      this.starting = null;
    }));
  }

  private async startNow(): Promise<boolean> {
    let db: FileIndexDb;
    try {
      db = await openFileIndex(this.deps.dir);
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
    this.generation = this.clock.now();
    this.roots = indexRoots(this.deps.home, this.deps.folders());
    // A folder taken off the list while it was off.
    db.keepOnly(this.roots);
    this.files = db.count();
    void this.measure();
    void this.lookEverything();
    return true;
  }

  /** Turns it off. What was listed is kept, for when it is on again. */
  async stop(): Promise<void> {
    this.wanted = false;
    await this.starting?.catch(() => false);
    this.halt();
    await this.looking?.catch(() => {});
    await this.applying?.catch(() => {});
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
    this.heard.clear();
    this.everything = false;
    this.waiting = false;
    this.db?.close();
    this.db = null;
  }

  /**
   * Turns it off and deletes the database, every part of it, so that
   * nothing of what it listed is left. The files themselves are never
   * touched.
   */
  async clear(): Promise<void> {
    await this.stop();
    await eraseFileIndex(this.deps.dir);
    this.files = 0;
    this.bytes = 0;
    this.unreadable = 0;
    this.failed = null;
  }

  /** The folders to look in have changed: those taken off are forgotten,
   *  and those added are looked through. */
  foldersChanged(): void {
    const db = this.db;
    if (!db) return;
    this.roots = indexRoots(this.deps.home, this.deps.folders());
    db.keepOnly(this.roots);
    this.files = db.count();
    void this.measure();
    void this.lookEverything();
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
   *  is read again now and then. Once there is enough, everything is looked
   *  through again, as changes weren't heard meanwhile. */
  private waitForDisk(): void {
    for (const off of this.unwatch) off();
    this.unwatch = [];
    this.heard.clear();
    this.everything = false;
    this.diskCheck?.();
    const db = this.db;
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
      this.lookAgain = true;
      return this.looking;
    }
    this.looking = this.lookNow()
      .catch((error) => {
        console.error('[launcher] Looking for files failed:', error);
      })
      .finally(() => {
        this.looking = null;
        if (this.lookAgain && this.db) {
          this.lookAgain = false;
          void this.lookEverything();
          return;
        }
        this.lookAgain = false;
        // What was heard of while it looked.
        if (this.db && (this.heard.size > 0 || this.everything)) {
          this.later();
        }
      });
    return this.looking;
  }

  private async lookNow(): Promise<void> {
    const db = this.db;
    if (!db) return;
    if (await this.checkDisk()) return;
    if (this.db !== db) return;
    const generation = Math.max(this.generation + 1, this.clock.now());
    this.generation = generation;
    const keeps = await this.keeping();
    let unreadable = 0;
    let batches = 0;
    // A folder taken off the list while it was off, or while it looked.
    db.keepOnly(this.roots);
    this.watchAll();
    // The list is replaced, never changed in place, as folders are added
    // or taken off: this goes through it as it was when the look began.
    for (const root of this.roots) {
      // Turned off, waiting for space, or the folder taken off the list.
      const stopped = () =>
        this.db !== db || this.waiting || !this.roots.includes(root);
      const ended = await crawl(root, {
        read: this.deps.read,
        keeps,
        breathe: this.deps.breathe,
        put: async (entries) => {
          if (stopped()) return;
          db.put(entries, generation);
          batches += 1;
          if (batches % BATCHES_PER_DISK_CHECK === 0) await this.checkDisk();
        },
        unreadable: (folder) => {
          unreadable += 1;
          if (!stopped()) db.keepTree(folder, generation);
        },
        stopped,
      });
      if (this.db !== db || this.waiting) return;
      // The folder was taken off the list: what was listed of it goes.
      if (!this.roots.includes(root)) {
        db.keepOnly(this.roots);
        continue;
      }
      // What wasn't seen is gone, or is left out now.
      if (ended === 'done') db.sweep(root, generation);
    }
    this.unreadable = unreadable;
    this.files = db.count();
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
      if (this.isOwn(filePath)) return;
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
    this.files = db.count();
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
    this.bytes = await fileIndexBytes(this.deps.dir).catch(() => this.bytes);
  }

  /**
   * The files and folders listed whose name, or the folders above them,
   * have every word of `text`, best first; only inside `within` when it is
   * given. None while it is off.
   */
  search(text: string, within: string | null, limit = INDEX_READ) {
    return this.db?.search(text, within, limit) ?? [];
  }

  /** How it stands, for Settings › Launcher. */
  status(): FileIndexStatus {
    const folders = indexRoots(this.deps.home, this.deps.folders());
    if (this.failed && !this.db) {
      return {
        state: 'failed',
        files: 0,
        bytes: 0,
        unreadable: 0,
        folders,
        message: this.failed,
      };
    }
    const state: FileIndexStatus['state'] = !this.db
      ? this.starting
        ? 'starting'
        : 'off'
      : this.waiting
        ? 'waiting'
        : this.looking
          ? 'looking'
          : 'ready';
    const on = this.db !== null;
    return {
      state,
      files: on ? this.files : 0,
      bytes: on ? this.bytes : 0,
      unreadable: on ? this.unreadable : 0,
      folders,
    };
  }
}
