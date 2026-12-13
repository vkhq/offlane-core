// SPDX-License-Identifier: GPL-3.0-or-later
// A watch on the Mac helper: one helper started as `offlane-helper
// watch-audio` (or `capture-microphone`) that writes a line each time what
// it watches changes, for as long as it is wanted. It is apart from the runner's requests (./run.ts):
// it has no time limit and holds none of their places, so a watch never
// keeps a recognition or a transcript waiting.
//
// Its stdin is left open, and the helper ends once it closes, so a core
// that goes, however it goes, never leaves one behind. Every line is checked
// as a request's lines are; one that doesn't fit ends the watch. Ending
// again after that is for its owner to decide. No Electron import.
import { type ChildProcess, spawn } from 'node:child_process';

import {
  checkWatchMessage,
  checkWatchRequest,
  parseWatchLine,
} from '../../shared/helper/checks';
import type {
  HelperWatchCommand,
  HelperWatchMessages,
  HelperWatchRequests,
  HelperWatchStates,
} from '../../shared/helper/protocol';
import { stopChild } from '../signal';
import { HelperError, type HelperProgram, lineReader, PASSED_ON } from './run';

/** What a watch tells of: each new state, and its end, once. */
export interface WatchListener<C extends HelperWatchCommand = 'watch-audio'> {
  onState: (state: HelperWatchStates[C]) => void;
  /** Told once, unless the watch was stopped by its owner. */
  onEnd: (error: HelperError) => void;
}

/** A watch under way; stopping it ends its helper. */
export interface HelperWatch {
  stop(): void;
}

/** A watch that can also be ended gently: its stdin is closed and what the
 *  helper still writes is told, until it ends or has had its time. */
export interface FinishingWatch extends HelperWatch {
  /** Settles once the watch has ended, however it ended; never rejects. */
  finish(): Promise<void>;
}

/** A watch that can be told something as it watches. */
export interface SendingWatch<
  C extends HelperWatchCommand = HelperWatchCommand,
> extends FinishingWatch {
  /** Tells the helper something as it watches, as a line on its stdin:
   *  false where the watch has ended or is finishing, or the message isn't
   *  one this watch takes. */
  send(message: HelperWatchMessages[C]): boolean;
}

/** Starts a watch; a test's stands in for the helper's. */
export type StartWatch = (
  command: 'watch-audio',
  listener: WatchListener,
) => HelperWatch;

export interface WatchDeps {
  /** Where the helper is, or null where there is none. */
  program: () => HelperProgram | null;
  env?: Record<string, string>;
  /** How long a helper has to end after SIGTERM before it is killed. */
  graceMs?: number;
}

const notHere = 'The Mac helper isn’t available here.';
const confused = 'The Mac helper said something unexpected.';
const tooMuch = 'The Mac helper said too much.';
const crashed = 'The Mac helper stopped unexpectedly.';

/** Characters of stderr kept, for the end's error. */
const STDERR_KEPT = 4096;

/** Starts the helper watching for `command`, telling `listener` of each
 *  line. Where there is no helper, or the request isn't one the watch
 *  takes, the end is told at once. */
export function watchHelper<C extends HelperWatchCommand>(
  deps: WatchDeps,
  command: C,
  listener: WatchListener<C>,
  request?: HelperWatchRequests[C],
): SendingWatch<C> {
  let ended = false;
  let child: ChildProcess | null = null;
  let stderr = '';
  /** Set once the owner asked it to finish: its ending is then no
   *  surprise, and settles this. */
  let finishing: Promise<void> | null = null;
  let finished = () => {};

  /** Ends the watch: its helper is told to stop, and made to if it won't.
   *  `error` is told to the listener; a stop by the owner tells nothing. */
  const end = (error: HelperError | null) => {
    if (ended) return;
    ended = true;
    finished();
    const running = child;
    if (running && running.exitCode === null && running.signalCode === null) {
      // Closing stdin is enough for the helper; the signal is for one that
      // doesn't read it.
      running.stdin?.end();
      try {
        stopChild(running, 'SIGTERM');
      } catch {
        // Already gone.
      }
      const force = setTimeout(() => {
        try {
          stopChild(running, 'SIGKILL');
        } catch {
          // Already gone.
        }
      }, deps.graceMs ?? 2000);
      force.unref();
      running.once('close', () => clearTimeout(force));
    }
    if (!error) return;
    try {
      listener.onEnd(
        stderr && !error.stderr
          ? new HelperError(error.code, error.message, stderr)
          : error,
      );
    } catch {
      // The owner's own mistake; the watch has ended all the same.
    }
  };

  /** Closes the helper's stdin, which tells it to write what it holds
   *  and end; it is stopped as any other if it takes too long. */
  const finish = (): Promise<void> => {
    if (finishing) return finishing;
    finishing = new Promise<void>((resolve) => {
      finished = resolve;
    });
    if (ended) {
      finished();
      return finishing;
    }
    child?.stdin?.end();
    const late = setTimeout(() => end(null), deps.graceMs ?? 2000);
    late.unref();
    void finishing.then(() => clearTimeout(late));
    return finishing;
  };
  const send = (message: HelperWatchMessages[C]): boolean => {
    const checked = checkWatchMessage(command, message);
    const stdin = child?.stdin;
    if (!checked || ended || finishing || !stdin?.writable) return false;
    stdin.write(`${JSON.stringify(checked)}\n`);
    return true;
  };
  const handle: SendingWatch<C> = { stop: () => end(null), finish, send };

  const checked = checkWatchRequest(command, request ?? {});
  if (!checked) {
    queueMicrotask(() => end(new HelperError('failed', 'Invalid request')));
    return handle;
  }
  const program = deps.program();
  if (!program) {
    // Told once the caller has its handle, as a watch that ended at once
    // would otherwise end before it began.
    queueMicrotask(() => end(new HelperError('unsupported-os', notHere)));
    return handle;
  }
  const env: Record<string, string> = {
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  };
  for (const name of PASSED_ON) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  Object.assign(env, deps.env);

  try {
    child = spawn(program.file, [...(program.args ?? []), command], {
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch {
    queueMicrotask(() => end(new HelperError('unsupported-os', notHere)));
    return handle;
  }
  const started = child;
  started.once('error', (error: NodeJS.ErrnoException) => {
    if (started.pid !== undefined) return;
    const missing = ['ENOENT', 'EACCES', 'ENOEXEC', 'ENOTDIR'];
    end(
      missing.includes(error.code ?? '')
        ? new HelperError('unsupported-os', notHere)
        : new HelperError('failed', crashed),
    );
  });

  const lines = lineReader(
    (text) => {
      if (ended) return;
      const line = parseWatchLine(command, text);
      if (!line) return end(new HelperError('failed', confused));
      if (line.type === 'error') {
        return end(new HelperError(line.code, line.message));
      }
      const state = line.type === 'devices' ? line.value : line;
      try {
        listener.onState(state as HelperWatchStates[C]);
      } catch (error) {
        // The owner's own mistake: the watch goes on.
        console.warn('[helper] A watch’s listener failed:', error);
      }
    },
    () => end(new HelperError('failed', tooMuch)),
    Infinity,
  );
  started.stdout?.on('data', (chunk: Buffer) => lines.push(chunk));
  started.stderr?.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_KEPT);
  });
  started.once('close', (code) => {
    lines.end();
    // Asked to finish, a helper that ends well has done as asked.
    end(finishing && code === 0 ? null : new HelperError('failed', crashed));
  });
  started.stdin?.on('error', () => {});
  // The request, and stdin left open: its closing tells the helper to end.
  started.stdin?.write(`${JSON.stringify(checked)}\n`);

  return handle;
}
