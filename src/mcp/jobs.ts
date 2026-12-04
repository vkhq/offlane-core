// SPDX-License-Identifier: GPL-3.0-or-later
// Runs that take a while, as an AI app sees them. A tool call that starts
// jobs waits for them while they are quick, telling the app how far they have
// got, and answers with what they made. One that takes longer answers with
// its jobs' ids for the app to ask about later, or, for an app that takes
// tasks, with a task it polls.
//
// The app cancelling a call that is still waiting stops its jobs; once the
// call has been answered, its jobs are the person's and only an explicit
// cancel stops them. An app that goes away, or closes its connection, never
// stops them: they carry on, and Offlane shows them as any other.
//
// Every look at a job is a call to the core as the connection's grant, so
// which jobs an app may follow, and what it may read of them, is the method
// table's to decide, as it is for every other call.

import type { CallOutcome } from '../../shared/core/errors';
import type { ToolJobStatus } from '../../shared/tools';
import {
  cancelledByApp,
  type TaskContext,
  type TaskPoll,
  type TaskWork,
  type ToolAnswer,
  type ToolContext,
  type ToolResult,
} from './endpoint';

/** How long a call waits for its jobs before answering without them. */
export const QUICK_MS = 20_000;

/** How often a waiting call looks at its jobs. */
export const FOLLOW_EVERY_MS = 500;

/** Calls a core method as the connection's grant. */
export type Caller = (method: string, params?: unknown) => Promise<CallOutcome>;

/** One job as an AI app is told of it: never where its files are. */
export type JobState = {
  job: string;
  tool: string;
  /** `gone` once it is no longer listed: the person removed it. */
  status: ToolJobStatus | 'gone';
  /** 0–100, or null while it can't tell. */
  progress: number | null;
  /** The names of the files it wrote. */
  outputs: string[];
  error?: string;
  note?: string;
};

const ENDED: ReadonlySet<JobState['status']> = new Set([
  'done',
  'failed',
  'cancelled',
  'gone',
]);

export const ended = (state: JobState) => ENDED.has(state.status);

const STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'running',
  'done',
  'failed',
  'cancelled',
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The longest error or note passed on. */
const MAX_WORDS = 500;

const words = (value: unknown) =>
  typeof value === 'string' && value.length > 0
    ? value.slice(0, MAX_WORDS)
    : undefined;

/** A job as the core listed it, or null for anything that isn't one. */
export function jobStateOf(raw: unknown): JobState | null {
  if (!isRecord(raw) || typeof raw.id !== 'string') return null;
  if (typeof raw.status !== 'string' || !STATUSES.has(raw.status)) return null;
  const progress =
    typeof raw.progress === 'number' && Number.isFinite(raw.progress)
      ? Math.min(100, Math.max(0, raw.progress))
      : null;
  const error = words(raw.error);
  const note = words(raw.note);
  return {
    job: raw.id,
    tool: typeof raw.toolId === 'string' ? raw.toolId : '',
    status: raw.status as ToolJobStatus,
    progress,
    outputs: Array.isArray(raw.outputs)
      ? raw.outputs.filter((name): name is string => typeof name === 'string')
      : [],
    ...(error !== undefined && { error }),
    ...(note !== undefined && { note }),
  };
}

/** The core could not be asked about the jobs. */
export class JobsUnreadable extends Error {
  constructor() {
    super("The jobs couldn't be read.");
    this.name = 'JobsUnreadable';
  }
}

/**
 * Where each of `ids` has got, in the same order, as the grant may see
 * them. One it can't see, or that is no longer listed, is `gone`.
 */
export async function jobStates(
  call: Caller,
  ids: readonly string[],
): Promise<JobState[]> {
  const outcome = await call('jobs.list');
  if (!('result' in outcome) || !Array.isArray(outcome.result)) {
    throw new JobsUnreadable();
  }
  const found = new Map<string, JobState>();
  for (const raw of outcome.result) {
    const state = jobStateOf(raw);
    if (state && ids.includes(state.job)) found.set(state.job, state);
  }
  return ids.map(
    (job) =>
      found.get(job) ?? {
        job,
        tool: '',
        status: 'gone',
        progress: null,
        outputs: [],
      },
  );
}

/**
 * How far a set of jobs has got, out of 100, and a few words on it. An
 * ended job counts as whole, a queued one as not begun.
 */
export function progressOf(states: readonly JobState[]): {
  progress: number;
  message: string;
} {
  if (states.length === 0) return { progress: 0, message: 'Starting' };
  let sum = 0;
  let finished = 0;
  let running = 0;
  for (const state of states) {
    if (ended(state)) {
      sum += 100;
      finished += 1;
    } else if (state.status === 'running') {
      sum += state.progress ?? 0;
      running += 1;
    }
  }
  const progress = Math.floor(sum / states.length);
  let message: string;
  if (states.length > 1) {
    message = `${finished} of ${states.length} finished`;
  } else if (finished === 1) {
    message = 'Finished';
  } else if (running === 1) {
    message = states[0].progress === null ? 'Running' : `Running, ${progress}%`;
  } else {
    message = 'Queued';
  }
  return { progress, message };
}

/** Asks the core to stop each job that hasn't ended. */
async function cancelJobs(call: Caller, states: readonly JobState[]) {
  await Promise.all(
    states
      .filter((state) => !ended(state))
      .map((state) => call('jobs.cancel', { id: state.job })),
  );
}

/** What a run's ended jobs are answered with. */
export type Finish = (
  states: JobState[],
  call: Caller,
) => Promise<ToolResult> | ToolResult;

/** What a call is answered with while its jobs are still going. */
export type Pending = (states: JobState[]) => ToolResult;

const text = (value: string): ToolResult['content'] => [
  { type: 'text', text: value },
];

/**
 * The plain answer for ended jobs: each job's state and the names of what
 * it made. It is an error only when none of them did what was asked.
 */
export const finishedResult: Finish = (states) => ({
  content: text(JSON.stringify({ jobs: states })),
  structuredContent: { jobs: states },
  ...(!states.some((state) => state.status === 'done') && { isError: true }),
});

/** The plain answer while jobs go on: their ids, to ask about later. */
export const pendingResult: Pending = (states) => ({
  content: text(
    JSON.stringify({
      finished: false,
      jobs: states,
      note: 'Still running. Ask about these jobs by their ids to follow them.',
    }),
  ),
  structuredContent: { finished: false, jobs: states },
});

/**
 * A set of jobs as a task. Asked where it has got, it looks at the jobs as
 * the grant; once all have ended it is complete with their answer, or
 * cancelled if every one was cancelled or removed. Cancelling it stops the
 * jobs that haven't ended.
 */
export function jobsTask(
  ids: readonly string[],
  finish: Finish = finishedResult,
): TaskWork {
  const job = [...ids];
  return {
    async poll(ctx: TaskContext): Promise<TaskPoll> {
      const states = await jobStates(ctx.call, job);
      if (!states.every(ended)) {
        return { status: 'working', message: progressOf(states).message };
      }
      if (
        states.every(
          (state) => state.status === 'cancelled' || state.status === 'gone',
        )
      ) {
        return { status: 'cancelled' };
      }
      return { status: 'completed', result: await finish(states, ctx.call) };
    },
    async cancel(ctx: TaskContext) {
      await cancelJobs(ctx.call, await jobStates(ctx.call, job));
    },
  };
}

export type FollowOptions = {
  finish?: Finish;
  pending?: Pending;
  /** How long to wait for the jobs before answering without them. */
  quickMs?: number;
  everyMs?: number;
};

/** Waits `ms`, or less if `signal` fires. */
const wait = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
  });

/**
 * Waits for jobs a call started, telling the app how far they have got. If
 * they all end in time, the call is answered with them. If not, it is
 * answered with a task where the call takes one, or else with the jobs' ids;
 * either way the jobs go on. Should the app cancel the call while it waits,
 * the jobs are stopped too.
 */
export async function followJobs(
  ctx: ToolContext,
  ids: readonly string[],
  options: FollowOptions = {},
): Promise<ToolAnswer> {
  const finish = options.finish ?? finishedResult;
  const pending = options.pending ?? pendingResult;
  const quickMs = options.quickMs ?? QUICK_MS;
  const everyMs = options.everyMs ?? FOLLOW_EVERY_MS;
  const deadline = Date.now() + quickMs;
  const unknown = (): JobState[] =>
    ids.map((job) => ({
      job,
      tool: '',
      status: 'queued',
      progress: null,
      outputs: [],
    }));
  let states = unknown();

  for (;;) {
    // The app cancelled the call while it waited: what it started stops.
    // The connection going is no reason to: the jobs are the person's.
    if (ctx.signal.aborted) {
      if (cancelledByApp(ctx.signal)) await cancelJobs(ctx.call, states);
      return pending(states);
    }
    try {
      states = await jobStates(ctx.call, ids);
    } catch (error) {
      if (!(error instanceof JobsUnreadable)) throw error;
      // A grant that can't look at its own jobs can't be told how they
      // go; it is told what it started, and nothing is waited for.
      return pending(states);
    }
    if (states.every(ended)) return finish(states, ctx.call);
    const { progress, message } = progressOf(states);
    ctx.progress(progress, 100, message);

    const left = deadline - Date.now();
    if (left <= 0 && !ctx.signal.aborted) {
      return ctx.tasks ? { task: jobsTask(ids, finish) } : pending(states);
    }
    await wait(Math.min(everyMs, Math.max(left, 0)), ctx.signal);
  }
}

/** The ids of the jobs a `tools.run` answer started, or null if it isn't
 *  one. */
export function startedJobs(result: unknown): string[] | null {
  if (!Array.isArray(result) || result.length === 0) return null;
  const ids: string[] = [];
  for (const job of result) {
    if (!isRecord(job) || typeof job.id !== 'string') return null;
    ids.push(job.id);
  }
  return ids;
}

/**
 * Runs a tool as the grant, with `tools.run`'s params, and follows its jobs
 * as `followJobs` does. A run the core refuses is answered with the core's
 * own words, which never hold a path or a key.
 */
export async function runAndFollow(
  ctx: ToolContext,
  run: unknown,
  options: FollowOptions = {},
): Promise<ToolAnswer> {
  const outcome = await ctx.call('tools.run', run);
  if ('error' in outcome) {
    return { content: text(outcome.error.message), isError: true };
  }
  const ids = startedJobs(outcome.result);
  if (!ids) return { content: text('Nothing was started.'), isError: true };
  return followJobs(ctx, ids, options);
}
