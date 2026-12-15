// Runs PDF jobs, each in a worker process of its own (worker/index.ts), so a
// file that crashes or hangs the engine fails its own job and nothing else,
// and memory the engine leaks goes when the job ends.
//
// At most two jobs run at once; the rest wait their turn. Cancelling a job
// kills its process; one that takes too long is killed too. What a worker
// says is checked against the job it was given, and a worker that says
// anything else is killed and its job failed. Every one ends with the core.
//
// No Electron import: the core passes in how a worker is started (its own
// wrapper of `utilityProcess.fork`, ../electron/fork.ts), and tests a fake.
import path from 'node:path';

import { brand } from '../../shared/brand';
import {
  type JobSecrets,
  type PdfJob,
  checkJob,
  checkSecrets,
  isJobPath,
  jobInputs,
  secretWords,
} from '../../shared/pdf/jobs';
import {
  CANCELLED,
  PdfError,
  type PdfJobResult,
  checkFromJob,
  checkStarted,
} from './messages';
import { appProcesses } from '../appProcesses';

/** A started worker, as Electron's UtilityProcess is. */
export type WorkerHandle = {
  postMessage: (message: unknown) => void;
  kill: () => boolean | void;
  on: ((event: 'message', listener: (message: unknown) => void) => unknown) &
    ((event: 'exit', listener: (code: number) => void) => unknown);
};

/** Which kind of work a worker is started for. */
export type WorkerRole = 'job' | 'reader';

export type JobOptions = {
  /** The folder the job writes in, which the caller makes and clears. */
  dir: string;
  signal: AbortSignal;
  onProgress?: (percent: number) => void;
  /** The passwords the job needs, which go beside it, never in it. */
  secrets?: JobSecrets;
};

/** Runs PDF jobs; the pool, or in tests anything that does the same. */
export type PdfJobRunner = {
  run: (job: PdfJob, options: JobOptions) => Promise<PdfJobResult>;
};

/** A timer, as `setTimer` gives it. */
type Timer = unknown;

export type JobsDeps = {
  /** Starts a job worker. */
  fork: () => WorkerHandle;
  /** How many jobs run at once. */
  size?: number;
  /** How long one job may take before its worker is stopped, in ms. */
  timeoutMs?: number;
  /** How long a stopped job waits for its worker to end, in ms. */
  exitWaitMs?: number;
  /** For tests with a fake clock. */
  setTimer?: (run: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
};

type Task = {
  id: string;
  job: PdfJob;
  dir: string;
  secrets: JobSecrets;
  /** The passwords to look for in what the worker says. */
  words: string[];
  resolve: (result: PdfJobResult) => void;
  reject: (error: Error) => void;
  onProgress?: (percent: number) => void;
  /** Takes its listener off the job's signal. */
  release: () => void;
  worker: WorkerHandle | null;
  /** Kept when the worker is started; settled as it ends. */
  exited: Promise<void>;
  deadline: Timer | null;
};

/** Said when a worker ends in the middle of a job. */
const crashed =
  'This PDF couldn’t be worked on. It may be damaged, or too large for this Mac’s memory.';
const confused = 'Something went wrong while working on this PDF.';
const tooLong = 'This PDF took too long to work on.';
const refused = 'Offlane can’t work on this PDF.';

/** Ten minutes: the longest one job may take. */
export const JOB_TIMEOUT_MS = 10 * 60_000;

/** How long a job that was stopped waits for its worker to end before it
 *  gives its answer anyway: a worker that won't end must not keep the job
 *  open for ever. */
export const EXIT_WAIT_MS = 10_000;

export class PdfJobs implements PdfJobRunner {
  private waiting: Task[] = [];
  private running = new Set<Task>();
  private nextId = 1;

  constructor(private deps: JobsDeps) {}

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

  private get size() {
    return Math.max(1, this.deps.size ?? 2);
  }

  /** How many workers are running, for tests. */
  get workers() {
    return [...this.running].filter((task) => task.worker).length;
  }

  run(
    raw: PdfJob,
    { dir, signal, onProgress, secrets: rawSecrets }: JobOptions,
  ): Promise<PdfJobResult> {
    return new Promise((resolve, reject) => {
      // Checked here as the worker will check it, so a job it would turn
      // away never starts a process.
      const job = checkJob(raw);
      const secrets = job && checkSecrets(rawSecrets, jobInputs(job));
      if (!job || !secrets || !isJobPath(dir)) {
        reject(new PdfError(refused));
        return;
      }
      if (signal.aborted) {
        reject(new PdfError(CANCELLED));
        return;
      }
      const cancel = () => this.cancel(task);
      const task: Task = {
        id: `job-${this.nextId++}`,
        job,
        dir,
        secrets,
        words: secretWords(secrets),
        resolve,
        reject,
        onProgress,
        release: () => signal.removeEventListener('abort', cancel),
        worker: null,
        exited: Promise.resolve(),
        deadline: null,
      };
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.push(task);
      this.pump();
    });
  }

  /** Ends every worker, and every job with "Cancelled": the app is
   *  quitting. */
  stop() {
    for (const task of this.waiting.splice(0)) {
      this.settle(task, new PdfError(CANCELLED));
    }
    // A copy, as each one finished leaves the set.
    for (const task of Array.from(this.running)) {
      this.finish(task, new PdfError(CANCELLED));
    }
  }

  private pump() {
    while (this.running.size < this.size && this.waiting.length > 0) {
      const task = this.waiting.shift()!;
      this.running.add(task);
      try {
        this.start(task);
      } catch {
        this.finish(task, new PdfError(confused));
        continue;
      }
      task.deadline = this.setTimer(
        () => this.finish(task, new PdfError(tooLong)),
        this.deps.timeoutMs ?? JOB_TIMEOUT_MS,
      );
      task.worker?.postMessage({
        type: 'run',
        id: task.id,
        job: task.job,
        dir: task.dir,
        secrets: task.secrets,
      });
    }
  }

  private start(task: Task) {
    const worker = this.deps.fork();
    task.worker = worker;
    task.exited = new Promise((resolve) => worker.on('exit', () => resolve()));
    worker.on('message', (raw) => {
      // A worker already let go of has nothing more to say.
      if (task.worker !== worker) return;
      const started = checkStarted(raw);
      if (started?.type === 'ready') return;
      if (started?.type === 'unavailable') {
        return this.finish(task, new PdfError(started.message));
      }
      const message = checkFromJob(
        raw,
        task.id,
        task.dir,
        task.words,
        task.job,
      );
      if (!message) return this.finish(task, new PdfError(confused));
      switch (message.type) {
        case 'progress':
          task.onProgress?.(message.percent);
          return;
        case 'done':
          return this.finish(task, message.result);
        case 'failed':
          return this.finish(task, new PdfError(message.message));
      }
    });
    worker.on('exit', () => {
      if (task.worker !== worker) return;
      task.worker = null;
      this.finish(task, new PdfError(crashed));
    });
  }

  /**
   * A job's end: its worker stopped, as each job has a fresh one, and its
   * answer given. A job stopped before its worker was done (cancelled,
   * too long, or a wrong answer) is answered only once the worker has
   * ended, as it may still be writing in the job's folder, which the
   * caller removes on that answer.
   */
  private finish(task: Task, outcome: PdfJobResult | Error) {
    if (!this.running.delete(task)) return;
    this.clearTimer(task.deadline);
    task.deadline = null;
    const { worker } = task;
    task.worker = null;
    try {
      worker?.kill();
    } catch {
      // Already gone.
    }
    if (worker && outcome instanceof Error) {
      let wait: Timer | null = null;
      const waited = new Promise<void>((resolve) => {
        wait = this.setTimer(resolve, this.deps.exitWaitMs ?? EXIT_WAIT_MS);
      });
      Promise.race([task.exited, waited])
        .then(() => {
          this.clearTimer(wait);
          this.settle(task, outcome);
        })
        .catch(() => {});
    } else {
      this.settle(task, outcome);
    }
    this.pump();
  }

  private cancel(task: Task) {
    const waiting = this.waiting.indexOf(task);
    if (waiting !== -1) {
      this.waiting.splice(waiting, 1);
      this.settle(task, new PdfError(CANCELLED));
      return;
    }
    // Killed outright: whatever it was writing is in the job's folder,
    // which the caller deletes.
    this.finish(task, new PdfError(CANCELLED));
  }

  private settle(task: Task, outcome: PdfJobResult | Error) {
    task.release();
    if (outcome instanceof Error) task.reject(outcome);
    else task.resolve(outcome);
  }
}

/** How the core starts a PDF worker, or null outside the app's binary
 *  (see ../appProcesses.ts). */
export function appFork(role: WorkerRole): (() => WorkerHandle) | null {
  const app = appProcesses();
  if (!app) return null;
  // Built beside the core's own bundle.
  const worker = path.join(__dirname, 'pdf-worker.cjs');
  const serviceName =
    role === 'reader'
      ? `${brand.productName} PDF Reader`
      : `${brand.productName} PDF`;
  return () => app.fork(worker, [role], { serviceName });
}

/** Calls `stop` when the core shuts down. */
export function stopOnQuit(stop: () => void) {
  appProcesses()?.onShutdown(stop);
}

let runner: PdfJobRunner | null = null;

/** Puts in another runner (tests: one that works in-process or a fake);
 *  null goes back to the app's own. */
export function setPdfJobs(next: PdfJobRunner | null) {
  runner = next;
}

/**
 * The runner PDF tools use: one set in tests, or else, in the app, worker
 * processes started for each job and ended with the core.
 */
export function pdfJobs(): PdfJobRunner {
  if (runner) return runner;
  const fork = appFork('job');
  if (!fork) throw new PdfError('PDF tools only run in the app.');
  const jobs = new PdfJobs({ fork });
  stopOnQuit(() => jobs.stop());
  runner = jobs;
  return jobs;
}
