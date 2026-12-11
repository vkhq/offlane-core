// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's trace: one line per search, saying how long each part of it
// took, so the time from a key press to the rows drawn can be measured part
// by part. The core, the Electron launcher and the native launcher each
// write their own half of a search's trace, joined by the id the launcher
// made for it. This is the record's shape and its one-line format, shared
// so all three write the same; it imports nothing, as the app's pages use it.

/** Each line starts with this, so the lines can be picked out of a log. */
export const TRACE_PREFIX = 'launcher-trace ';

/** What the trace is turned on by: `OFFLANE_TRACE=launcher` in the
 *  process's environment. */
export const TRACE_VARIABLE = 'OFFLANE_TRACE';
export const TRACE_VALUE = 'launcher';

/** Which side of a search wrote the line. */
export type TraceSide = 'core' | 'classic' | 'native';

/** One search's trace, as one side saw it. */
export interface TraceRecord {
  side: TraceSide;
  /** The search's id: 8 lowercase hex characters. */
  id: string;
  /** The query as typed. */
  q: string;
  /** When the side's first point was, in ms since 1970 (decimals allowed):
   *  the request's arrival in the core, the key's input event in a
   *  launcher. */
  at: number;
  /** In ms: in the core, each part's duration and `sent`, the time from
   *  `at` to the answer's write; in a launcher, each point's time from
   *  `at`. */
  ms: Readonly<Record<string, number>>;
  /** Set when a part threw. It was still timed. */
  error?: true;
}

/** Whether the environment turns the launcher's trace on. */
export function traceOn(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  return env[TRACE_VARIABLE] === TRACE_VALUE;
}

/** Whether `id` is a search's trace id: 8 lowercase hex characters. */
export function isTraceId(id: unknown): id is string {
  return typeof id === 'string' && /^[0-9a-f]{8}$/.test(id);
}

/** A time in ms, to a tenth; never below nothing, as a clock that was set
 *  back mid-search would otherwise say. */
export function traceMs(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.round(ms * 10) / 10;
}

/** The record as one line of the log: the prefix, then the record as JSON,
 *  in the order the format names, with every time rounded to a tenth. A
 *  query with a line break in it stays on one line, as JSON escapes it. */
export function traceLine(record: TraceRecord): string {
  const ms: Record<string, number> = {};
  for (const [part, time] of Object.entries(record.ms)) {
    ms[part] = traceMs(time);
  }
  const at = Number.isFinite(record.at) ? Math.round(record.at * 10) / 10 : 0;
  return `${TRACE_PREFIX}${JSON.stringify({
    side: record.side,
    id: record.id,
    q: record.q,
    at,
    ms,
    ...(record.error && { error: true }),
  })}`;
}
