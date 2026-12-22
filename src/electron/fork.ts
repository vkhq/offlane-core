// SPDX-License-Identifier: GPL-3.0-or-later
// The core's own workers: the PDF, image and translation engines' processes,
// started with the binary that runs the core, from the core's own files,
// and ended with it. Every worker the core starts goes through here, so:
//
// - only a file inside the core's own folder is started, never one the app
//   or anything else ships beside it;
// - a worker can be stopped from the moment it is made (see
//   ../utilityWorker.ts);
// - what a worker writes goes to the core's own log rather than to the
//   streams the core was started with: a core outlives the app that started
//   it, and a worker writing to a pipe nobody reads any more would die of it;
// - a warning Node itself prints for a worker (a deprecation, an
//   experimental feature) is logged as a warning, as the core's own are,
//   and not as the error the rest of that stream is;
// - once the core stops, every worker still running is ended and no other
//   is started, whatever an engine still asks for.
//
// Electron's `utilityProcess.fork` is passed in (./index.ts gives it), so
// this file imports no Electron value and the core's composition and the
// tests use it under plain Node.
import path from 'node:path';

import { stoppable } from '../utilityWorker';
import type { CoreFork } from './types';

/** The core's workers, and ending them. */
export interface CoreWorkers {
  /** Starts a worker from a file inside the core's own folder. */
  fork: CoreFork;
  /** How many have started and not yet ended. */
  running(): number;
  /** Ends every worker still running, and refuses any asked for after. */
  stopAll(): void;
}

/** What is used of a worker's output streams. */
type Output = {
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
};

/** A line longer than this is cut: a worker can't fill the core's memory
 *  by never ending one. */
const LONGEST_LINE = 4096;

/** How a line a worker wrote is logged: what it prints as information,
 *  what it writes to its error stream as an error, and a warning from Node
 *  on that stream as a warning. */
export type WorkerLogLevel = 'info' | 'warn' | 'error';

/**
 * The first line of a warning as Node prints it to the error stream: the
 * program's name and process number in brackets, a code for some, and a
 * kind that ends in "Warning", as in
 * `(node:412) [DEP0005] DeprecationWarning: Buffer() is deprecated…`.
 */
const WARNING_LINE =
  /^\([\w .-]{1,64}:\d{1,10}\) (?:\[\w{1,32}\] )?\w{0,64}Warning: /;

/** The line Node adds under a process's first warning, saying which flag
 *  shows where it came from. */
const WARNING_HINT =
  /^\(Use `[^`]{1,256} --trace-(?:deprecation|warnings) \.\.\.` to show where the warning was created\)$/;

/**
 * Whether a line from a worker's error stream is Node's own word about a
 * warning rather than an error. Node prints a warning there by itself, in
 * one fixed form, so the form is all there is to go by; anything else on
 * that stream stays an error.
 */
export function isNodeWarning(line: string): boolean {
  return WARNING_LINE.test(line) || WARNING_HINT.test(line);
}

/** Whether `file` lies inside `dir`, by their paths alone: both come from
 *  the core's own code, never from a caller. */
export function insideFolder(dir: string, file: string): boolean {
  if (!path.isAbsolute(dir) || !path.isAbsolute(file)) return false;
  const relative = path.relative(path.resolve(dir), path.resolve(file));
  return (
    relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
  );
}

/** Splits what a stream sends into lines, each given to `line` without its
 *  ending; `end` gives what is left. */
export function lineSplitter(line: (text: string) => void): {
  push(chunk: Buffer | string): void;
  end(): void;
} {
  let rest = '';
  const give = (text: string) => {
    const trimmed = text.replace(/\r$/, '');
    if (trimmed.trim() !== '') line(trimmed);
  };
  return {
    push(chunk) {
      rest += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let at = rest.indexOf('\n');
      while (at !== -1) {
        give(rest.slice(0, at).slice(0, LONGEST_LINE));
        rest = rest.slice(at + 1);
        at = rest.indexOf('\n');
      }
      if (rest.length > LONGEST_LINE) {
        give(rest.slice(0, LONGEST_LINE));
        rest = '';
      }
    },
    end() {
      give(rest);
      rest = '';
    },
  };
}

/**
 * The core's workers, started with `start` (Electron's
 * `utilityProcess.fork`, or a fake in tests) from files inside `coreDir`.
 * Each worker's output goes to `log` with the worker's name before it, at
 * the level it is logged at.
 */
export function coreWorkers(
  start: CoreFork,
  options: {
    coreDir: string;
    log?: (line: string, level: WorkerLogLevel) => void;
  },
): CoreWorkers {
  const { coreDir } = options;
  const log =
    options.log ??
    ((line: string, level: WorkerLogLevel) => {
      if (level === 'error') console.error(line);
      else if (level === 'warn') console.warn(line);
      else console.log(line);
    });
  const live = new Set<{ kill(): boolean }>();
  let stopped = false;

  const forward = (
    output: Output | null | undefined,
    name: string,
    stream: 'out' | 'err',
  ) => {
    if (!output) return { end: () => {} };
    const lines = lineSplitter((text) => {
      const level =
        stream === 'out' ? 'info' : isNodeWarning(text) ? 'warn' : 'error';
      try {
        log(`[${name}] ${text}`, level);
      } catch {
        // A log that can't be written loses the line, not the worker.
      }
    });
    output.on('data', (chunk) => lines.push(chunk));
    // A stream that fails is the worker's end, which `exit` tells.
    output.on('error', () => {});
    return lines;
  };

  const fork: CoreFork = (file, args, forkOptions) => {
    if (stopped) throw new Error('Offlane is stopping.');
    if (!insideFolder(coreDir, file)) {
      throw new Error('That worker isn’t part of Offlane.');
    }
    const child = stoppable(
      start(file, args, { ...forkOptions, stdio: 'pipe' }),
    );
    live.add(child);
    const name = forkOptions.serviceName;
    const out = forward(child.stdout, name, 'out');
    const err = forward(child.stderr, name, 'err');
    child.once('exit', () => {
      live.delete(child);
      out.end();
      err.end();
    });
    return child;
  };

  return {
    fork,
    running: () => live.size,
    stopAll() {
      stopped = true;
      for (const child of Array.from(live)) {
        live.delete(child);
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      }
    },
  };
}
