// QuickRuns over a queue in memory, for the tests of launcher runs.
import { EventEmitter } from 'node:events';
import path from 'node:path';

import {
  type QuickDeps,
  type QuickQueue,
  QuickRuns,
} from '../../src/launcher/features/quickrun';
import type { Launch } from '../../shared/launcher/launch';
import type { Options, ToolJob } from '../../shared/tools';

const mute: Launch = {
  kind: 'instant',
  action: 'Mute Video',
  words: { doing: 'Muting', done: 'Muted' },
};
const options = {
  muted: { kind: 'toggle', label: 'Muted', value: true },
} as unknown as Options;

/** QuickRuns over a queue whose jobs end when told to, a clock that moves
 *  when told to, and what it recorded and asked to be cancelled. */
export function runs(more: Partial<QuickDeps> = {}) {
  const events = new EventEmitter();
  const jobs = new Map<string, ToolJob>();
  /** The paths each job runs on, as a queue keeps them. */
  const inputs = new Map<string, string[]>();
  const cancelled: string[] = [];
  const started: { toolId: string; files: string[]; values: unknown }[] = [];
  const clock = { now: 1_000_000 };
  const state = { open: true };
  const sessions: (string | undefined)[] = [];
  /** Folders each job made for its outputs, by job id, as a test says. */
  const folders = new Map<string, string[]>();
  /** Folders each job owned whole, by job id, as a test says. */
  const owned = new Map<string, string[]>();
  const end = (id: string, change: Partial<ToolJob>) => {
    const job = { ...jobs.get(id)!, ...change };
    jobs.set(id, job);
    events.emit('job-updated', job);
  };
  const queue: QuickQueue = {
    run: (toolId, { files, values }) => {
      started.push({ toolId, files, values });
      return files.map((file) => {
        const job: ToolJob = {
          id: `${jobs.size}`,
          toolId,
          input: path.basename(file),
          status: 'queued',
          progress: null,
          outputs: [],
          createdAt: 0,
        };
        jobs.set(job.id, job);
        inputs.set(job.id, [file]);
        events.emit('job-updated', job);
        return job;
      });
    },
    cancel: (id) => {
      cancelled.push(id);
      end(id, { status: 'cancelled' });
    },
    optionsOf: () => options,
    outputsOf: (id) =>
      jobs.get(id)?.status === 'done'
        ? [`/out/${path.parse(jobs.get(id)!.input).name}-muted.mov`]
        : [],
    foldersOf: (id: string) =>
      jobs.get(id)?.status === 'done' ? (folders.get(id) ?? []) : [],
    ownedFoldersOf: (id: string) =>
      jobs.get(id)?.status === 'done' ? (owned.get(id) ?? []) : [],
    on: (event: string, listener: (value: never) => void) =>
      events.on(event, listener as (value: unknown) => void),
  };
  const quick = new QuickRuns({
    queue,
    ready: () => true,
    launchOf: (id) => (id === 'mute-video' ? mute : undefined),
    visible: () => state.open,
    changed: () => {},
    notify: () => {},
    now: () => clock.now,
    record: (run) => sessions.push(run.session),
    ...more,
  });
  return {
    quick,
    queue,
    jobs,
    inputs,
    events,
    end,
    cancelled,
    started,
    clock,
    state,
    sessions,
    folders,
    owned,
  };
}
