// SPDX-License-Identifier: GPL-3.0-or-later
// The queue pictures wait in to have their text read. It is of low
// priority: one picture at a time, with a pause after each, so the person's
// own work on the same engines is never held up for long. It keeps nothing
// itself: each source says which of its pictures is next and is told how
// reading went, so what waits outlives a restart where the source keeps
// it. Sources are asked in the order they were added.
//
// A picture that can't be read is its source's to hold back and try again
// later. When no engine could be used at all, no picture is at fault:
// nothing is read for a while, longer each time, and then it is tried
// again. No Electron import, so unit tests can load it.
import {
  type ReadBlame,
  type TextEngine,
  engineWait,
} from '../../../shared/launcher/screenshots';
import type { Clock } from '../scheduler';

/** A picture to read. */
export interface QueueItem {
  id: number;
  /** The picture's file; empty where its source lends one instead. */
  file: string;
  /** What the source knows this version of the picture by, so that text
   *  read from one since replaced isn't kept for the new one. */
  stamp: number;
}

/** A picture written out to be read, and what takes the file away again. */
export interface LentPicture {
  file: string;
  back(): Promise<void>;
}

/** Something with pictures to read. */
export interface QueueSource {
  /** Its next picture whose turn has come; null if none has. */
  next(now: number): QueueItem | null;
  /** When the first picture it holds back comes due; null if none. */
  nextDue(): number | null;
  /** For a source whose pictures aren't kept as files an engine can open:
   *  writes one out for as long as it is read. Null for one that is gone,
   *  which counts as the picture's fault. */
  lend?(item: QueueItem): Promise<LentPicture | null>;
  done(item: QueueItem, text: string, engine: TextEngine): void;
  /** The picture couldn't be read, and it was the picture's fault. */
  failed(item: QueueItem, now: number): void;
}

/** How reading one picture went. */
export type ReadOutcome =
  | { ok: true; text: string; engine: TextEngine }
  | { ok: false; blame: ReadBlame };

/** Reads the text in a picture; never throws for a picture it can't
 *  read. */
export type ReadPicture = (
  file: string,
  signal: AbortSignal,
) => Promise<ReadOutcome>;

/** How long nothing is read after each picture. */
export const PAUSE_MS = 500;

export interface ReadQueueDeps {
  read: ReadPicture;
  clock?: Clock;
  /** The pause after each picture, in place of PAUSE_MS. */
  pauseMs?: number;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    // Waiting to read a picture never keeps the process from ending.
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export class ReadQueue {
  private readonly clock: Clock;
  private readonly sources: QueueSource[] = [];
  private started = false;
  /** The loop under way, if one is. */
  private working: Promise<void> | null = null;
  /** Stops the read under way. */
  private abort: AbortController | null = null;
  /** Calls off the wait for the next thing to do. */
  private callOff: (() => void) | null = null;
  /** No engine could be used this many times in a row. */
  private engineFailures = 0;
  /** Nothing is read before this, after no engine could be used. */
  private heldUntil = 0;
  /** Something came in while the loop was under way. */
  private again = false;

  constructor(private readonly deps: ReadQueueDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Adds a source; what it answers with takes it away again. A picture
   *  of its being read then is finished, and the source told. */
  addSource(source: QueueSource): () => void {
    this.sources.push(source);
    this.poke();
    return () => {
      const at = this.sources.indexOf(source);
      if (at !== -1) this.sources.splice(at, 1);
    };
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.poke();
  }

  /** Stops reading at once: the picture being read is left waiting. */
  stop(): void {
    this.started = false;
    this.callOff?.();
    this.callOff = null;
    this.abort?.abort();
  }

  /** There may be something new to read. */
  poke(): void {
    if (!this.started) return;
    // A loop under way looks once more as it ends, in case it is ending.
    if (this.working) this.again = true;
    this.callOff?.();
    this.callOff = null;
    this.work();
  }

  /** An engine may be there now that wasn't: reading is tried at once. */
  retryEngines(): void {
    this.heldUntil = 0;
    this.poke();
  }

  /** Settles once nothing is being read: for tests, and for stopping. */
  async idle(): Promise<void> {
    while (this.working) await this.working;
  }

  private work(): void {
    if (this.working) return;
    this.working = this.loop()
      .catch((error) => {
        console.error('[launcher] Reading pictures’ text stopped:', error);
      })
      .finally(() => {
        this.working = null;
        if (!this.again) return;
        this.again = false;
        if (this.started) this.work();
      });
  }

  /** Waits for `ms`, then looks for work again. */
  private wake(ms: number): void {
    this.callOff?.();
    this.callOff = this.clock.wait(Math.max(0, ms), () => {
      this.callOff = null;
      if (this.started) this.work();
    });
  }

  /** The next picture of the first source that has one. */
  private pick(now: number): { source: QueueSource; item: QueueItem } | null {
    for (const source of this.sources) {
      const item = source.next(now);
      if (item) return { source, item };
    }
    return null;
  }

  private async loop(): Promise<void> {
    while (this.started) {
      const now = this.clock.now();
      if (this.heldUntil > now) return this.wake(this.heldUntil - now);
      const picked = this.pick(now);
      if (!picked) {
        const dues = this.sources
          .map((source) => source.nextDue())
          .filter((due): due is number => due !== null);
        if (dues.length > 0) this.wake(Math.min(...dues) - now);
        return;
      }
      const { source, item } = picked;
      const abort = new AbortController();
      this.abort = abort;
      let outcome: ReadOutcome = { ok: false, blame: 'picture' };
      let lent: LentPicture | null = null;
      try {
        lent = source.lend
          ? await source.lend(item)
          : { file: item.file, back: async () => {} };
        if (lent) outcome = await this.deps.read(lent.file, abort.signal);
      } catch {
        outcome = { ok: false, blame: 'picture' };
      } finally {
        this.abort = null;
        // However reading went, and when it was stopped too: a file lent
        // for it never outlives it.
        await lent?.back().catch((error) => {
          console.error(
            '[launcher] A picture lent to be read stayed behind:',
            error instanceof Error ? error.message : 'unknown error',
          );
        });
      }
      // Stopped while it was read: it stays as it was, to be read later.
      if (abort.signal.aborted) return;
      if (outcome.ok) {
        this.engineFailures = 0;
        source.done(item, outcome.text, outcome.engine);
      } else if (outcome.blame === 'picture') {
        this.engineFailures = 0;
        source.failed(item, this.clock.now());
      } else {
        this.engineFailures += 1;
        this.heldUntil = this.clock.now() + engineWait(this.engineFailures);
      }
      await this.pause();
    }
  }

  /** The pause after a picture, cut short by stopping. */
  private pause(): Promise<void> {
    const ms = this.deps.pauseMs ?? PAUSE_MS;
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const off = this.clock.wait(ms, () => {
        this.callOff = null;
        resolve();
      });
      // Called off, the loop goes on at once: to end, or to what is new.
      this.callOff = () => {
        off();
        resolve();
      };
    });
  }
}
