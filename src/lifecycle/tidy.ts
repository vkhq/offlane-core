// SPDX-License-Identifier: GPL-3.0-or-later
// A clean-up of the core's own memory when nobody is waiting. V8 collects
// when it needs room, so what starting, a long job or a busy launcher left
// behind can stay for hours in a core that runs all day. So the core asks
// for a full collection itself: once, a little after it starts, and then
// only after a busy spell (the last tool job ended, or the launcher hid)
// that has been followed by a quiet minute, at most every ten minutes, and
// only if the heap has grown since the last clean-up by enough to be worth
// it.
//
// Never while the person could feel it: while the launcher shows, a tool job
// is queued or running, Speak to Type listens, a screen, page or meeting
// recording runs, or the core is stopping. A collection that took too long
// even so is the last of this run.
//
// No timer ticks for this: one is set only by the start or the end of a
// busy spell, and is never what keeps the process alive, so an idle core
// never wakes for it. The rules are here, with the clock, the heap and the
// collection passed in, so its tests run with a fake clock; takeCollector
// is the one part that reaches V8.

import { getHeapStatistics, setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';

/** How long after the core's start the first clean-up comes. */
export const TIDY_FIRST_MS = 45_000;

/** How long it must have been quiet after a busy spell. */
export const TIDY_QUIET_MS = 60_000;

/** The least time between two clean-ups. */
export const TIDY_EVERY_MS = 10 * 60_000;

/** How much the heap must have grown over what the last clean-up left. */
export const TIDY_GROWTH_BYTES = 8 * 1024 * 1024;

/** A collection longer than this is one the launcher could feel. */
export const TIDY_LONGEST_MS = 150;

/** Only the first few clean-ups of each start are written to the log. */
export const TIDY_LOGGED = 3;

/** The timers it sets; tests give a fake one. A real one is unref'd. */
export interface TidyClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(timer: unknown): void;
}

export interface TidyDeps {
  clock: TidyClock;
  /** The heap's total size now, in bytes. */
  heap(): number;
  /** A full collection, run there and then; null where one can't be had.
   *  Asked for once, at the first clean-up. */
  collector(): (() => void) | null;
  /** Whether nothing the person could feel a pause in is going on. */
  quiet(): boolean;
  log(line: string): void;
}

/** What one clean-up did, for the log. */
export type Tidied = { ms: number; before: number; after: number };

/** A size in megabytes, to a tenth. */
const mb = (bytes: number): string => (bytes / 1024 / 1024).toFixed(1);

/** The log's line for one clean-up. */
export const tidiedLine = ({ ms, before, after }: Tidied): string =>
  `Memory tidied in ${Math.round(ms)} ms: heap ${mb(before)} MB, then ${mb(after)} MB.`;

/**
 * When the next clean-up may come, once a busy spell ends `now`: after a
 * quiet minute, and no sooner than `TIDY_EVERY_MS` after the last one.
 */
export function tidyDelay(now: number, lastAt: number | null): number {
  if (lastAt === null) return TIDY_QUIET_MS;
  return Math.max(TIDY_QUIET_MS, lastAt + TIDY_EVERY_MS - now);
}

/** Whether the heap has grown enough since the last clean-up left it at
 *  `left`; always, before the first. */
export const grownEnough = (heap: number, left: number | null): boolean =>
  left === null || heap - left >= TIDY_GROWTH_BYTES;

/** The core's clean-ups. Started once the core's work has; stopped as the
 *  core stops. */
export class Tidy {
  readonly #deps: TidyDeps;
  #timer: unknown = null;
  /** The collection, once asked for; null if it couldn't be had. */
  #collect: (() => void) | null | undefined = undefined;
  /** When the last clean-up was, and the heap it left. */
  #last: { at: number; left: number } | null = null;
  #done = 0;
  /** Tool jobs queued or running, as last told. */
  #jobs = 0;
  #started = false;
  /** The timer set is the start's own, for the first clean-up. */
  #first = false;
  /** Stopped, or given up for this run. */
  #over = false;

  constructor(deps: TidyDeps) {
    this.#deps = deps;
  }

  /** The core's work has started: the first clean-up comes in a while. */
  start(): void {
    if (this.#started || this.#over) return;
    this.#started = true;
    this.#arm(TIDY_FIRST_MS);
    this.#first = true;
  }

  /** How many tool jobs are queued or running now. The last one ending is
   *  the end of a busy spell. */
  jobs(count: number): void {
    const before = this.#jobs;
    this.#jobs = count;
    if (before > 0 && count === 0) this.#spellEnded();
  }

  /** The launcher's panel has hidden: the end of a busy spell. */
  hid(): void {
    this.#spellEnded();
  }

  /** The core is stopping: no clean-up from now on. */
  stop(): void {
    this.#over = true;
    this.#disarm();
  }

  /** Whether a clean-up is waiting on its timer, for tests. */
  get waiting(): boolean {
    return this.#timer !== null;
  }

  #spellEnded() {
    // Until the first has come, its own timer stands.
    if (!this.#started || this.#over) return;
    if (this.#first) return;
    this.#arm(tidyDelay(this.#deps.clock.now(), this.#last?.at ?? null));
  }

  /** One timer at most: a new end of a busy spell moves it on. */
  #arm(ms: number) {
    this.#disarm();
    this.#first = false;
    this.#timer = this.#deps.clock.setTimeout(() => {
      this.#timer = null;
      this.#first = false;
      this.#fire();
    }, ms);
  }

  #disarm() {
    if (this.#timer === null) return;
    this.#deps.clock.clearTimeout(this.#timer);
    this.#timer = null;
  }

  /** The timer came. If it isn't quiet now, or the heap hasn't grown
   *  enough, nothing happens: the next busy spell's end sets another. */
  #fire() {
    if (this.#over) return;
    const deps = this.#deps;
    try {
      if (!deps.quiet()) return;
      const before = deps.heap();
      if (!grownEnough(before, this.#last?.left ?? null)) return;
      const collect = this.#collector();
      if (!collect) return;
      const started = deps.clock.now();
      collect();
      const ms = deps.clock.now() - started;
      const after = deps.heap();
      this.#last = { at: deps.clock.now(), left: after };
      this.#done += 1;
      if (this.#done <= TIDY_LOGGED) {
        deps.log(tidiedLine({ ms, before, after }));
      }
      if (ms > TIDY_LONGEST_MS) {
        deps.log(
          `Tidying memory took ${Math.round(ms)} ms, long enough to be felt; no more this run.`,
        );
        this.#over = true;
      }
    } catch (error) {
      // Whatever went wrong, the core carries on as V8 alone would have it.
      deps.log(`Tidying memory failed; no more this run: ${String(error)}`);
      this.#over = true;
    }
  }

  #collector(): (() => void) | null {
    if (this.#collect === undefined) {
      this.#collect = this.#deps.collector();
      if (!this.#collect) {
        this.#deps.log("Memory can't be tidied here: V8 gave no collection.");
        this.#over = true;
      }
    }
    return this.#collect;
  }
}

/** What of the core its clean-ups look at. */
export interface TidiedCore {
  launcher: {
    service: {
      visible(): boolean;
      onHidden(listener: () => void): unknown;
    };
  } | null;
  local: { tools: { underWay(): readonly unknown[] } };
  work: { live(): boolean };
}

/**
 * The clean-ups of a core whose work has just started, in its own process:
 * quiet is the launcher hidden, no tool job queued or running, nothing live
 * (Speak to Type, a recording, a meeting) and the core not stopping, each
 * as the core already knows it. The rest is given in tests.
 */
export function tidyCore(
  core: TidiedCore,
  {
    stopping,
    log,
    clock = realTidyClock,
    heap = heapTotal,
    collector = takeCollector,
  }: Pick<TidyDeps, 'log'> &
    Partial<Pick<TidyDeps, 'clock' | 'heap' | 'collector'>> & {
      stopping: () => boolean;
    },
): Tidy {
  const tidy = new Tidy({
    clock,
    heap,
    collector,
    log,
    quiet: () =>
      !stopping() &&
      !(core.launcher?.service.visible() ?? false) &&
      core.local.tools.underWay().length === 0 &&
      !core.work.live(),
  });
  // Heard until the core stops; once it is stopping, a hide does nothing.
  // A clean-up is never worth the core not starting: without this, only
  // the last job ending brings one.
  try {
    core.launcher?.service.onHidden(() => tidy.hid());
  } catch (error) {
    log(`The launcher hiding won't bring a memory clean-up: ${String(error)}`);
  }
  tidy.start();
  return tidy;
}

/** The collection V8 makes when it is nearly out of room. A plain one leaves
 *  a good part of what can go for later ones, which an idle core never
 *  makes; this takes about as long, some 10 ms. */
const THOROUGH = {
  type: 'major',
  execution: 'sync',
  flavor: 'last-resort',
} as const;

/**
 * V8's full collection, taken once: the flag that offers it, then the
 * function from a new context, the only one made after the flag is set.
 * Null if either fails.
 */
export function takeCollector(): (() => void) | null {
  try {
    setFlagsFromString('--expose-gc');
    const gc: unknown = runInNewContext('gc');
    if (typeof gc !== 'function') return null;
    return () => void gc(THOROUGH);
  } catch {
    return null;
  }
}

/** The heap's total size now, in bytes. */
export const heapTotal = (): number => getHeapStatistics().total_heap_size;

/** Real timers, never what keeps the process alive. */
export const realTidyClock: TidyClock = {
  now: () => performance.now(),
  setTimeout: (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};
