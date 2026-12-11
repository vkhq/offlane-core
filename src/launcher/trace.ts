// SPDX-License-Identifier: GPL-3.0-or-later
// The core's half of the launcher's trace (see shared/launcher/trace.ts): a
// search is timed part by part from the request's arrival to its answer,
// and one line is written to the core's log. Off unless the core was
// started with OFFLANE_TRACE=launcher; then nothing is timed or written, and
// each part runs just as it would without the trace.

import { randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import {
  isTraceId,
  type TraceRecord,
  traceLine,
  traceOn,
} from '../../shared/launcher/trace';

/** One search's trace. */
export interface SearchTrace {
  /** Runs `part`, timing it as `name`; what it gives or throws is passed
   *  on unchanged. A part timed twice is counted once, with both times. */
  time<T>(name: string, part: () => T): T;
  /** The answer is being written: the line goes to the log. Only the first
   *  call writes. */
  sent(): void;
}

/** Makes a trace for each search. */
export interface LauncherTracer {
  /** A trace for a search of `query`, beginning now. `traceId` is the
   *  launcher's id for it, if it sent one. */
  start(query: string, traceId?: string): SearchTrace;
}

/** The trace of a search while tracing is off: each part just runs. */
export const NO_TRACE: SearchTrace = {
  time: (_name, part) => part(),
  sent: () => {},
};

/** A tracer that times nothing. */
export const NO_TRACER: LauncherTracer = { start: () => NO_TRACE };

export interface TracerDeps {
  /** The process's environment: the trace is on only for
   *  OFFLANE_TRACE=launcher. */
  env?: Readonly<Record<string, string | undefined>>;
  /** Writes a line to the core's log. */
  write?: (line: string) => void;
  /** Now, in ms since 1970, with a fraction of a ms. */
  now?: () => number;
  /** A new trace id, for a search that came without one. */
  newId?: () => string;
}

/** Now, in ms since 1970, to a fraction of a ms, from a clock that only
 *  goes forward while the process runs. */
const preciseNow = () => performance.timeOrigin + performance.now();

/** A trace id of the core's own: 8 lowercase hex characters. */
const randomId = () => randomBytes(4).toString('hex');

/** The core's tracer: NO_TRACER unless the environment turns it on. */
export function launcherTracer({
  env = process.env,
  write = (line) => console.info(line),
  now = preciseNow,
  newId = randomId,
}: TracerDeps = {}): LauncherTracer {
  if (!traceOn(env)) return NO_TRACER;
  return {
    start(query, traceId) {
      const at = now();
      const ms: Record<string, number> = {};
      let error = false;
      let written = false;
      return {
        time(name, part) {
          const began = now();
          try {
            return part();
          } catch (thrown) {
            error = true;
            throw thrown;
          } finally {
            ms[name] = (ms[name] ?? 0) + (now() - began);
          }
        },
        sent() {
          if (written) return;
          written = true;
          const record: TraceRecord = {
            side: 'core',
            id: isTraceId(traceId) ? traceId : newId(),
            q: query,
            at,
            ms: { ...ms, sent: now() - at },
            ...(error && { error: true }),
          };
          try {
            write(traceLine(record));
          } catch {
            // A log that can't be written loses the line; the search it
            // traced is answered all the same.
          }
        },
      };
    },
  };
}
