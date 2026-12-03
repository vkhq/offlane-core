// Things to do at a time, kept in launcher.json so they outlive a restart.
// Nothing runs while Offlane isn't: what came due meanwhile runs as it starts,
// or as the Mac wakes. No Electron import, so unit tests can load it.
import { randomUUID } from 'node:crypto';

import type { Job } from '../../../shared/launcher/timers';

/** The time, and a wait: passed in, so tests have their own. */
export interface Clock {
  now(): number;
  /** Calls back after `ms`; what it answers with calls that off. */
  wait(ms: number, then: () => void): () => void;
}

const realClock: Clock = {
  now: Date.now,
  wait: (ms, then) => {
    const timer = setTimeout(then, ms);
    return () => clearTimeout(timer);
  },
};

/** The longest wait at once: a long one is done in parts, so a changed clock
 *  is noticed, and as setTimeout takes no more than 24 days. */
const MAX_WAIT = 3_600_000;

export interface SchedulerDeps {
  /** What is kept, which is what counts: a reset empties it. */
  load: () => readonly Job[];
  save: (jobs: Job[]) => void;
  /** Does a job that is due; it is no longer kept by then. */
  run: (job: Job) => void;
  /** What is kept has changed. */
  changed?: () => void;
  clock?: Clock;
}

export class Scheduler {
  private readonly clock: Clock;
  private callOff: (() => void) | null = null;
  private started = false;

  constructor(private readonly deps: SchedulerDeps) {
    this.clock = deps.clock ?? realClock;
  }

  /** Runs what is due, and waits for the next: at start, as the Mac wakes,
   *  and once what is kept was changed elsewhere. */
  arm(): void {
    this.started = true;
    this.callOff?.();
    this.callOff = null;
    this.runDue();
    this.waitForNext();
  }

  schedule(kind: string, at: number, payload: Job['payload'] = {}): Job {
    const job: Job = { id: randomUUID(), at: Math.round(at), kind, payload };
    this.keep([...this.deps.load(), job]);
    return job;
  }

  /** Whether there was one to cancel. */
  cancel(id: string): boolean {
    const jobs = this.deps.load();
    const left = jobs.filter((job) => job.id !== id);
    if (left.length === jobs.length) return false;
    this.keep(left);
    return true;
  }

  /** Those to come, the soonest first. */
  list(): Job[] {
    return [...this.deps.load()].sort((a, b) => a.at - b.at);
  }

  /** Waits no more. */
  stop(): void {
    this.started = false;
    this.callOff?.();
    this.callOff = null;
  }

  private keep(jobs: Job[]): void {
    this.deps.save(jobs);
    this.waitForNext();
    this.deps.changed?.();
  }

  private runDue(): void {
    for (;;) {
      const [next] = this.list();
      if (!next || next.at > this.clock.now()) return;
      // First, so one that fails, or ends the app, isn't run for ever.
      this.deps.save(this.deps.load().filter(({ id }) => id !== next.id));
      try {
        this.deps.run(next);
      } catch (error) {
        console.error(`[launcher] scheduled ${next.kind} failed:`, error);
      }
      this.deps.changed?.();
    }
  }

  private waitForNext(): void {
    if (!this.started) return;
    this.callOff?.();
    this.callOff = null;
    const [next] = this.list();
    if (!next) return;
    const ms = Math.min(Math.max(next.at - this.clock.now(), 0), MAX_WAIT);
    this.callOff = this.clock.wait(ms, () => this.arm());
  }
}
