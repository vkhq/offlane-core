// SPDX-License-Identifier: GPL-3.0-or-later
// The Activity Board's readings: every two seconds while a board is open,
// told to the launcher's screen as each is taken, and every minute for a
// history of the last day, kept in memory alone. Each cadence keeps its own
// reading before, so neither moves the other's span. A board is open for as
// long as a connection says so, and no longer than the connection: one that
// closes stops being counted, and with none open nothing is read every two
// seconds. With the history off, or the launcher off, it isn't read every
// minute either, and what it held is let go of.
import { statfs } from 'node:fs/promises';

import {
  type ActivityCounters,
  type ActivityHistoryPage,
  type ActivityLive,
  type ActivitySample,
  activitySample,
  type DiskSpace,
  HISTORY_EVERY_MS,
  HISTORY_KEEP_MS,
  HISTORY_SIZE,
  historyPage,
  LIVE_EVERY_MS,
  NO_APPS,
  thermalOf,
  topActivityApps,
} from '../../shared/system/activity';
import type { ProcessUsage } from '../../shared/system/readings';
import { Ring } from '../../shared/system/ring';
import type { LauncherNative } from '../native/launcher';

/** The processes of a reading taken while a board is open, for what
 *  shares it (Top): the person's own, as read before and now, and how far
 *  apart the two were. */
export interface LiveProcesses {
  before: readonly ProcessUsage[] | null;
  after: readonly ProcessUsage[] | null;
  span: number;
}

/** A history reading this long after the one before tells nothing worth
 *  drawing (the Mac slept between them), and starts afresh instead. */
const HISTORY_GAP_MS = 3 * HISTORY_EVERY_MS;

export interface ActivityBoardDeps {
  /** The native part; null where it doesn't load. */
  native: () => LauncherNative | null;
  /** Whether the board may be read now: the launcher is on. */
  active: () => boolean;
  /** Whether the person keeps a history. */
  historyOn: () => boolean;
  /** Tells the launcher's screen a reading taken while a board is open. */
  publish: (live: ActivityLive) => void;
  /** The startup disk's space; null where it can't be read. */
  space?: () => Promise<DiskSpace | null>;
  /** Calls `fn` every `ms`, until what it returns is called. */
  every?: (fn: () => void, ms: number) => () => void;
  now?: () => number;
  log?: (message: string, error: unknown) => void;
}

/** The startup disk's size and what is free on it, as statfs says. */
export async function startupDiskSpace(): Promise<DiskSpace | null> {
  try {
    const disk = await statfs('/');
    return { free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize };
  } catch {
    return null;
  }
}

const defaultEvery = (fn: () => void, ms: number) => {
  const timer = setInterval(fn, ms);
  // Never what keeps the core running.
  timer.unref();
  return () => clearInterval(timer);
};

/** One cadence's readings: the latest is kept, to tell the next from. */
class Reader {
  #last: ActivityCounters | null = null;
  /** Moves on as it is forgotten, so a reading taken before that isn't
   *  kept after it. */
  #generation = 0;
  readonly #read: () => Promise<ActivityCounters>;

  constructor(read: () => Promise<ActivityCounters>) {
    this.#read = read;
  }

  /** The counters now and those before them; null where it was forgotten
   *  while they were read. */
  async next(): Promise<{
    before: ActivityCounters | null;
    after: ActivityCounters;
  } | null> {
    const generation = this.#generation;
    const after = await this.#read();
    if (generation !== this.#generation) return null;
    const before = this.#last;
    this.#last = after;
    return { before, after };
  }

  forget(): void {
    this.#last = null;
    this.#generation++;
  }
}

export class ActivityBoard {
  readonly #deps: ActivityBoardDeps;
  readonly #live: Reader;
  readonly #history: Reader;
  readonly #kept = new Ring<ActivitySample>(HISTORY_SIZE);
  /** The connections with a board open. */
  readonly #watchers = new Set<string>();
  /** What is told of each reading's processes, besides the screen. */
  readonly #listeners = new Set<(live: LiveProcesses) => void>();
  #latest: ActivityLive | null = null;
  #stopLive: (() => void) | null = null;
  #stopHistory: (() => void) | null = null;
  #readingLive = false;
  #readingHistory = false;
  #stopped = false;

  constructor(deps: ActivityBoardDeps) {
    this.#deps = deps;
    this.#live = new Reader(() => this.#counters());
    this.#history = new Reader(() => this.#counters());
  }

  #now(): number {
    return (this.#deps.now ?? Date.now)();
  }

  #liveWanted(): boolean {
    return !this.#stopped && this.#deps.active() && this.#watchers.size > 0;
  }

  #historyWanted(): boolean {
    return !this.#stopped && this.#deps.active() && this.#deps.historyOn();
  }

  /**
   * Starts or stops each cadence for what is open and on now; called as the
   * launcher turns on or off, as the history is turned on or off, and as a
   * board opens or closes. Each starts with a reading at once, which the
   * next is told from.
   */
  sync(): void {
    const every = this.#deps.every ?? defaultEvery;
    if (this.#liveWanted()) {
      if (!this.#stopLive) {
        this.#stopLive = every(() => this.#liveRound(), LIVE_EVERY_MS);
        this.#liveRound();
      }
    } else {
      this.#stopLive?.();
      this.#stopLive = null;
      this.#live.forget();
      this.#latest = null;
    }
    if (this.#historyWanted()) {
      if (!this.#stopHistory) {
        this.#stopHistory = every(() => this.#historyRound(), HISTORY_EVERY_MS);
        this.#historyRound();
      }
    } else {
      this.#stopHistory?.();
      this.#stopHistory = null;
      // Nothing of the history is left behind once it is off.
      this.#history.forget();
      this.#kept.clear();
    }
  }

  /**
   * A board opens (`on`) or closes on `connection`. While any is open the
   * Mac is read every two seconds. The latest reading is answered, if
   * there is one yet.
   */
  watch(connection: string, on: boolean): ActivityLive | null {
    if (on) this.#watchers.add(connection);
    else this.#watchers.delete(connection);
    this.sync();
    return this.#latest;
  }

  /** A connection closed: a board it had open is closed with it. */
  forgetConnection(connection: string): void {
    if (this.#watchers.delete(connection)) this.sync();
  }

  /**
   * Hears each reading taken while a board is open, until what it answers
   * is called: what is open counts as a board, through `watch`, for as
   * long as it wants the readings.
   */
  listen(listener: (live: LiveProcesses) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Whether any board is open. */
  watching(): boolean {
    return this.#watchers.size > 0;
  }

  /** One page of the history, the oldest first: those after `after`. */
  history(after?: number, limit?: number): ActivityHistoryPage {
    const since = this.#now() - HISTORY_KEEP_MS;
    this.#kept.dropWhile((one) => one.at < since);
    return historyPage(this.#kept.toArray(), after, limit);
  }

  /** Lets go of the history, as a reset does: it starts again empty. */
  forget(): void {
    this.#kept.clear();
    this.#history.forget();
  }

  /** Stops for good, as the core ends: nothing more is read, and nothing
   *  is kept. */
  stop(): void {
    this.#stopped = true;
    this.#watchers.clear();
    this.sync();
  }

  #liveRound(): void {
    if (this.#readingLive) return;
    this.#readingLive = true;
    this.#readLive()
      .catch((error) => this.#log('The board couldn’t be read:', error))
      .finally(() => {
        this.#readingLive = false;
      });
  }

  async #readLive(): Promise<void> {
    const read = await this.#live.next();
    // Closed while it read: nobody is told.
    if (!read || !this.#liveWanted()) return;
    const { before, after } = read;
    const sample = activitySample(before, after);
    const apps =
      after.processes === null
        ? NO_APPS
        : topActivityApps(
            before?.processes ?? after.processes,
            after.processes,
            sample.span,
          );
    const live: ActivityLive = { ...sample, apps };
    this.#latest = live;
    try {
      this.#deps.publish(live);
    } catch (error) {
      this.#log('The board couldn’t be told:', error);
    }
    const processes: LiveProcesses = {
      before: before?.processes ?? null,
      after: after.processes,
      span: sample.span,
    };
    for (const listener of this.#listeners) {
      try {
        listener(processes);
      } catch (error) {
        this.#log('A reading couldn’t be shared:', error);
      }
    }
  }

  #historyRound(): void {
    if (this.#readingHistory) return;
    this.#readingHistory = true;
    this.#readHistory()
      .catch((error) => this.#log('The history couldn’t be read:', error))
      .finally(() => {
        this.#readingHistory = false;
      });
  }

  async #readHistory(): Promise<void> {
    const read = await this.#history.next();
    if (!read || !this.#historyWanted()) return;
    const sample = activitySample(read.before, read.after);
    // The first reading only starts the history, and one long after the one
    // before (the Mac slept) starts it again: neither tells a minute's use.
    if (sample.span === 0 || sample.span > HISTORY_GAP_MS) return;
    this.#kept.push(sample);
  }

  /** The Mac's counters now, each part that can be read. */
  async #counters(): Promise<ActivityCounters> {
    const native = this.#deps.native();
    const at = this.#now();
    const space = await (this.#deps.space ?? startupDiskSpace)().catch(
      () => null,
    );
    return {
      at,
      cpu: this.#call(() => native?.cpuTicks?.()) ?? null,
      memory: this.#call(() => native?.memoryCounts?.()) ?? null,
      power: this.#call(() => native?.powerSource?.()) ?? null,
      battery: this.#call(() => native?.batteryHealth?.()) ?? null,
      network: this.#call(() => native?.networkCounts?.()) ?? null,
      report: this.#call(() => native?.reportCounters?.()) ?? null,
      disk: this.#call(() => native?.diskCounts?.()) ?? null,
      space,
      thermal: thermalOf(this.#call(() => native?.thermalState?.())),
      processes: this.#call(() => native?.processUsage?.()) ?? null,
    };
  }

  /** A native call; one that throws reads as nothing, and is logged. */
  #call<T>(fn: () => T): T | undefined {
    try {
      return fn();
    } catch (error) {
      this.#log('A reading couldn’t be taken:', error);
      return undefined;
    }
  }

  #log(message: string, error: unknown): void {
    (this.#deps.log ?? console.error)(`[activity] ${message}`, error);
  }
}
