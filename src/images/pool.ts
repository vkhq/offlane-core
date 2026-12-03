// Runs image jobs in worker processes (worker.ts), so a picture that crashes
// or hangs libvips fails its own job and nothing else.
//
// A worker starts on first use, and runs one job at a time, so cancelling a
// job can kill its worker without touching another job. A worker that
// crashes fails its job alone; the next job starts a new one. One left idle
// for a minute ends, and every one ends with the app. What a worker says is
// checked against the job it was given.
//
// No Electron import: the app passes in how a worker is started
// (`utilityProcess.fork`), and tests a fake.
import path from 'node:path';

import { brand } from '../../shared/brand';
import { checkFromWorker, type ImageJob, type ImageResult } from './messages';
import { stoppable } from '../utilityWorker';
import { ImageError } from './plan';

/** A started worker, as Electron's UtilityProcess is. */
export type WorkerHandle = {
  postMessage: (message: unknown) => void;
  kill: () => boolean | void;
  on: ((event: 'message', listener: (message: unknown) => void) => unknown) &
    ((event: 'exit', listener: (code: number) => void) => unknown);
};

/** Runs image jobs; the pool, or in tests anything that does the same. */
export type ImageRunner = {
  run: (
    job: ImageJob,
    options: { signal: AbortSignal; onProgress?: (percent: number) => void },
  ) => Promise<ImageResult>;
};

/** A timer, as `setTimer` gives it. */
type Timer = unknown;

export type PoolDeps = {
  /** Starts a worker. */
  fork: () => WorkerHandle;
  /** How many workers at most; as many jobs run at once. */
  size?: number;
  /** How long an idle worker is kept, in ms. */
  idleMs?: number;
  /** How long one job may take before its worker is stopped, in ms. */
  timeoutMs?: number;
  /** For tests with a fake clock. */
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

type Task = {
  id: string;
  job: ImageJob;
  resolve: (result: ImageResult) => void;
  reject: (error: Error) => void;
  onProgress?: (percent: number) => void;
  /** Takes its listener off the job's signal. */
  release: () => void;
};

type Slot = {
  worker: WorkerHandle | null;
  task: Task | null;
  idle: Timer | null;
  deadline: Timer | null;
};

/** Said when a worker ends in the middle of a job. */
const crashed =
  'This image couldn’t be worked on. It may be damaged, or too large for this Mac’s memory.';
const confused = 'Something went wrong while working on this image.';
const tooLong = 'This image took too long to work on.';

export class ImagePool implements ImageRunner {
  private slots: Slot[];
  private pending: Task[] = [];
  private nextId = 1;

  constructor(private deps: PoolDeps) {
    this.slots = Array.from({ length: Math.max(1, deps.size ?? 2) }, () => ({
      worker: null,
      task: null,
      idle: null,
      deadline: null,
    }));
  }

  private setTimer(run: () => void, ms: number): Timer {
    return this.deps.setTimer
      ? this.deps.setTimer(run, ms)
      : setTimeout(run, ms);
  }

  private clearTimer(timer: Timer | null) {
    if (timer === null) return;
    if (this.deps.clearTimer) this.deps.clearTimer(timer);
    else clearTimeout(timer as ReturnType<typeof setTimeout>);
  }

  /** How many workers are running, for tests. */
  get workers() {
    return this.slots.filter((slot) => slot.worker).length;
  }

  run(
    job: ImageJob,
    {
      signal,
      onProgress,
    }: { signal: AbortSignal; onProgress?: (percent: number) => void },
  ): Promise<ImageResult> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) {
        reject(new ImageError('Cancelled'));
        return;
      }
      const cancel = () => this.cancel(task);
      const task: Task = {
        id: `job-${this.nextId++}`,
        job,
        resolve,
        reject,
        onProgress,
        release: () => signal.removeEventListener('abort', cancel),
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.pending.push(task);
      this.pump();
    });
  }

  /** Ends every worker, and every job with "Cancelled": the app is
   *  quitting. */
  stop() {
    for (const task of this.pending.splice(0)) {
      this.settle(task, new ImageError('Cancelled'));
    }
    for (const slot of this.slots) {
      const { task } = slot;
      this.end(slot);
      if (task) this.settle(task, new ImageError('Cancelled'));
    }
  }

  private pump() {
    for (const slot of this.slots) {
      if (this.pending.length === 0) return;
      if (slot.task) continue;
      const task = this.pending.shift()!;
      this.clearTimer(slot.idle);
      slot.idle = null;
      let worker = slot.worker;
      if (!worker) {
        try {
          worker = this.start(slot);
        } catch {
          this.settle(task, new ImageError(confused));
          continue;
        }
      }
      slot.task = task;
      slot.deadline = this.setTimer(
        () => this.fail(slot, tooLong),
        this.deps.timeoutMs ?? 10 * 60_000,
      );
      worker.postMessage({ type: 'run', id: task.id, job: task.job });
    }
  }

  private start(slot: Slot): WorkerHandle {
    const worker = this.deps.fork();
    slot.worker = worker;
    worker.on('message', (raw) => {
      // A worker already let go of has nothing more to say.
      if (slot.worker !== worker) return;
      const { task } = slot;
      if (!task) return this.fail(slot, confused);
      const message = checkFromWorker(raw, task.id, task.job.dir);
      if (!message) return this.fail(slot, confused);
      switch (message.type) {
        case 'progress':
          task.onProgress?.(message.percent);
          return;
        case 'done':
          return this.finish(slot, message.result);
        case 'failed':
          return this.finish(slot, new ImageError(message.message));
      }
    });
    worker.on('exit', () => {
      if (slot.worker !== worker) return;
      slot.worker = null;
      this.clearTimer(slot.idle);
      slot.idle = null;
      const { task } = slot;
      if (task) this.finish(slot, new ImageError(crashed));
    });
    return worker;
  }

  /** A job's end: its answer, and the worker kept for a minute. */
  private finish(slot: Slot, outcome: ImageResult | Error) {
    const { task } = slot;
    slot.task = null;
    this.clearTimer(slot.deadline);
    slot.deadline = null;
    if (task) this.settle(task, outcome);
    if (slot.worker) {
      slot.idle = this.setTimer(() => {
        if (!slot.task) this.end(slot);
      }, this.deps.idleMs ?? 60_000);
    }
    this.pump();
  }

  /** Ends a job's worker, which can't be trusted any more, and its job with
   *  `message`. */
  private fail(slot: Slot, message: string) {
    const { task } = slot;
    this.end(slot);
    if (task) this.settle(task, new ImageError(message));
    this.pump();
  }

  /** Stops a slot's worker and forgets it and its job. */
  private end(slot: Slot) {
    const { worker } = slot;
    slot.worker = null;
    slot.task = null;
    this.clearTimer(slot.idle);
    this.clearTimer(slot.deadline);
    slot.idle = null;
    slot.deadline = null;
    try {
      worker?.kill();
    } catch {
      // Already gone.
    }
  }

  private cancel(task: Task) {
    const waiting = this.pending.indexOf(task);
    if (waiting !== -1) {
      this.pending.splice(waiting, 1);
      this.settle(task, new ImageError('Cancelled'));
      return;
    }
    const slot = this.slots.find((one) => one.task === task);
    if (!slot) return;
    // Killed outright: whatever it was writing is in the job's folder,
    // which the caller deletes.
    this.end(slot);
    this.settle(task, new ImageError('Cancelled'));
    this.pump();
  }

  private settle(task: Task, outcome: ImageResult | Error) {
    task.release();
    if (outcome instanceof Error) task.reject(outcome);
    else task.resolve(outcome);
  }
}

let runner: ImageRunner | null = null;

/** Puts in another runner (tests: one that works in-process or a fake);
 *  null goes back to the app's own. */
export function setImageRunner(next: ImageRunner | null) {
  runner = next;
}

/**
 * The runner image tools use: one set in tests, or else, in the app, a pool
 * of utility processes, started on first use and ended with the app.
 */
export function imageRunner(): ImageRunner {
  runner ??= appPool();
  return runner;
}

/** The app's own pool. Electron is loaded only here, when there is one. */
function appPool(): ImagePool {
  if (!process.versions.electron) {
    throw new ImageError('Image tools only run in the app.');
  }
  const { app, utilityProcess } =
    require('electron') as typeof import('electron');
  // Built beside main's own bundle (webpack.main.config.ts).
  const worker = path.join(__dirname, 'image-worker.cjs');
  const pool = new ImagePool({
    fork: () =>
      stoppable(
        utilityProcess.fork(worker, [], {
          serviceName: `${brand.productName} Images`,
          // libvips's warnings about a picture are its own business.
          env: { ...process.env, VIPS_WARNING: '0' },
        }),
      ),
  });
  app.on('will-quit', () => pool.stop());
  return pool;
}
