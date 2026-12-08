// SPDX-License-Identifier: GPL-3.0-or-later
// Keeps the index of screenshots and screen recordings (./store.ts) the
// same as what is on disk, while it is turned on: it looks once as it
// starts, again shortly after anything changes in the folder screenshots
// are saved in, and once an hour for those saved or moved elsewhere.
// Pictures it finds wait in the queue (./queue.ts) to have their text
// read. A capture whose file is gone leaves the index; one renamed keeps
// its text.
//
// It only ever reads: no capture is changed, moved or deleted from here.
// The database is shared (../database.ts), so this says when it uses it
// and when it is done. Everything that touches the Mac is passed in, so
// unit tests run it with fakes. No Electron import.
import { homedir } from 'node:os';

import {
  type CapturePage,
  type FoundCapture,
  type KnownCapture,
  scanChanges,
} from '../../../shared/launcher/screenshots';
import type { LauncherDatabase } from '../database';
import { screenshotsFolder } from '../providers/recent';
import type { Clock } from '../scheduler';

import { findCaptures, readCaptureLocation, statCapture } from './find';
import type { ReadQueue } from './queue';
import { type CaptureCounts, ScreenshotIndex } from './store';
import { type WatchFolder, watchFolder } from './watch';

/** Its names as a user of the database: while it is on, and for a moment
 *  to clear it. */
const USER = 'screenshots';
const CLEARING = 'screenshots-clear';

/** How long after a change in the folder it looks: once the file has been
 *  written whole, and again once Spotlight has had time to list it. */
export const LOOK_AFTER_MS: readonly number[] = [2_000, 20_000];
/** How often it looks without being told of a change. */
export const LOOK_EVERY_MS = 3_600_000;

/** How many files are looked at at once. */
const STATS_AT_ONCE = 32;

export interface IndexerDeps {
  database: Pick<LauncherDatabase, 'open' | 'release' | 'onErase' | 'state'>;
  /** The queue its pictures are read on. Whoever made it starts it. */
  queue: Pick<ReadQueue, 'addSource' | 'poke'>;
  /** Every capture on this Mac, as paths; null if that can't be asked. */
  find?: () => Promise<string[] | null>;
  /** A capture as it is on disk; null for one that is gone. */
  stat?: (file: string) => Promise<FoundCapture | null>;
  /** The folder screenshots are saved in. */
  folder?: () => Promise<string>;
  watch?: WatchFolder;
  clock?: Clock;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

const empty: CaptureCounts = {
  pictures: 0,
  recordings: 0,
  waiting: 0,
  failed: 0,
};

/** What `look` says of each of `files`, a few at a time, in their order. */
async function each<T>(
  files: readonly string[],
  look: (file: string) => Promise<T>,
): Promise<T[]> {
  const all: T[] = [];
  for (let at = 0; at < files.length; at += STATS_AT_ONCE) {
    const some = files.slice(at, at + STATS_AT_ONCE);
    all.push(...(await Promise.all(some.map(look))));
  }
  return all;
}

export class ScreenshotIndexer {
  private readonly clock: Clock;
  private index: ScreenshotIndex | null = null;
  /** Whether it should be running: it may be turned off while it starts. */
  private wanted = false;
  private starting: Promise<boolean> | null = null;
  /** The look under way, and whether another was asked for meanwhile. */
  private looking: Promise<void> | null = null;
  private lookAgain = false;
  /** What stops each thing started: the watch, the waits, the queue's
   *  source, hearing of the database's erasure. */
  private unwatch: (() => void) | null = null;
  private watched: string | null = null;
  private waits: (() => void)[] = [];
  private hourly: (() => void) | null = null;
  private leaveQueue: (() => void) | null = null;
  private unerase: (() => void) | null = null;

  constructor(private readonly deps: IndexerDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Whether it is on and keeping the index. */
  isOn(): boolean {
    return this.index !== null;
  }

  /**
   * Turns it on: opens the database (making it if there is none), looks
   * at the disk and starts watching. False if the database couldn't be
   * opened; its state says why. Settles once the first look is done.
   */
  start(): Promise<boolean> {
    this.wanted = true;
    if (this.index) return Promise.resolve(true);
    return (this.starting ??= this.startNow().finally(() => {
      this.starting = null;
    }));
  }

  private async startNow(): Promise<boolean> {
    const db = await this.deps.database.open(USER, { create: true });
    if (!db) return false;
    // Turned off while it opened.
    if (!this.wanted) {
      this.deps.database.release(USER);
      return false;
    }
    const index = new ScreenshotIndex(db);
    this.index = index;
    // The database erased under it: what was read from it is dropped, and
    // nothing more is written until it is turned on again.
    this.unerase = this.deps.database.onErase(() => this.halt(false));
    this.leaveQueue = this.deps.queue.addSource(index);
    await this.look();
    if (this.index === index) this.lookLater();
    return this.index === index;
  }

  /** Turns it off. What was indexed is kept, for when it is on again. */
  async stop(): Promise<void> {
    this.wanted = false;
    this.halt(true);
    await this.looking?.catch(() => {});
  }

  private halt(release: boolean): void {
    this.unwatch?.();
    this.unwatch = null;
    this.watched = null;
    this.hourly?.();
    this.hourly = null;
    for (const off of this.waits) off();
    this.waits = [];
    this.leaveQueue?.();
    this.leaveQueue = null;
    this.unerase?.();
    this.unerase = null;
    if (!this.index) return;
    this.index.close();
    this.index = null;
    if (release) this.deps.database.release(USER);
  }

  /**
   * Turns it off and forgets every capture and all text read from them,
   * so that nothing of them is left in the database. The files themselves
   * are untouched. Throws if the database can't be read: what is in it
   * can't be said to be gone.
   */
  async clear(): Promise<void> {
    await this.stop();
    const db = await this.deps.database.open(CLEARING, { create: false });
    if (!db) {
      if (this.deps.database.state().state === 'failed') {
        throw new Error('The screenshot index couldn’t be cleared.');
      }
      return;
    }
    try {
      db.sql.exec('DELETE FROM screenshot');
      // The deleted text's space is given back, not just let go of.
      db.compact();
    } finally {
      this.deps.database.release(CLEARING);
    }
  }

  /** Looks at the disk and brings the index up to date. One look at a
   *  time: asked for during one, another follows it. */
  look(): Promise<void> {
    if (this.looking) {
      this.lookAgain = true;
      return this.looking;
    }
    this.looking = this.lookNow()
      .catch((error) => {
        console.error('[launcher] Looking for screenshots failed:', error);
      })
      .finally(() => {
        this.looking = null;
        if (!this.lookAgain) return;
        this.lookAgain = false;
        if (this.index) void this.look();
      });
    return this.looking;
  }

  private async lookNow(): Promise<void> {
    const index = this.index;
    if (!index) return;
    const stat = this.deps.stat ?? statCapture;
    const listed = await (this.deps.find ?? findCaptures)();
    if (this.index !== index) return;
    const known = index.known();
    const found = (await each(listed ?? [], stat)).filter(
      (one): one is FoundCapture => one !== null,
    );
    // Known ones Spotlight didn't list are kept while their files exist:
    // it may be off or rebuilding. Only a file that is gone leaves.
    const listedPaths = new Set(found.map((one) => one.path));
    const unlisted = known
      .map((one) => one.path)
      .filter((file) => !listedPaths.has(file));
    const there = await each(unlisted, stat);
    const still = new Set(unlisted.filter((_, at) => there[at] !== null));
    // Turned off, or the database erased, while the disk was looked at.
    if (this.index !== index) return;
    index.apply(scanChanges(known, found, still));
    this.deps.queue.poke();
    await this.watch();
  }

  /** Watches the folder screenshots are saved in now: afresh after each
   *  look, as the setting may have changed or the folder been replaced. */
  private async watch(): Promise<void> {
    const index = this.index;
    const folder = await (
      this.deps.folder ??
      (async () => screenshotsFolder(await readCaptureLocation(), homedir()))
    )();
    if (this.index !== index || !index) return;
    if (this.watched === folder && this.unwatch) return;
    this.unwatch?.();
    this.watched = folder;
    this.unwatch = (this.deps.watch ?? watchFolder)(folder, () =>
      this.changed(),
    );
  }

  /** Something changed in the folder: it is looked at soon, however many
   *  changes follow one another. */
  private changed(): void {
    if (!this.index) return;
    for (const off of this.waits) off();
    this.waits = LOOK_AFTER_MS.map((ms) =>
      this.clock.wait(ms, () => void this.look()),
    );
  }

  private lookLater(): void {
    this.hourly?.();
    this.hourly = this.clock.wait(LOOK_EVERY_MS, () => {
      this.hourly = null;
      if (!this.index) return;
      // The watch is made afresh too, in case it stopped hearing.
      this.unwatch?.();
      this.unwatch = null;
      void this.look().then(() => {
        if (this.index) this.lookLater();
      });
    });
  }

  /** A page of captures, newest first; empty while it is off. */
  page(request: unknown): CapturePage {
    return this.index?.page(request) ?? { items: [], next: null };
  }

  /** One capture by its id; null for none, or while it is off. */
  capture(id: number): KnownCapture | null {
    return this.index?.get(id) ?? null;
  }

  /** Every capture taken before a time; none while it is off. */
  olderThan(time: number): KnownCapture[] {
    return this.index?.olderThan(time) ?? [];
  }

  /** The text read from a picture; null for none, or while it is off. */
  text(id: number): string | null {
    return this.index?.text(id) ?? null;
  }

  counts(): CaptureCounts {
    return this.index?.counts() ?? { ...empty };
  }
}
