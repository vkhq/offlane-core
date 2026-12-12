// SPDX-License-Identifier: GPL-3.0-or-later
// What the speed bench reads from a core and what it writes out: the core's
// own time for each search, taken from its trace line, and the tables of
// each ref's times. Pure, so both are tested on known lines and numbers.

import { type Spread, spread } from './stats';

/** The prefix of every trace line, whichever side wrote it. */
const TRACE_PREFIX = 'launcher-trace ';

/** A search's id and the core's own time to its answer, from one line of
 *  the core's output; null for any other line, or one not the core's. */
export function coreSent(line: string): { id: string; sent: number } | null {
  const at = line.indexOf(TRACE_PREFIX);
  if (at < 0) return null;
  let record: unknown;
  try {
    record = JSON.parse(line.slice(at + TRACE_PREFIX.length));
  } catch {
    return null;
  }
  if (typeof record !== 'object' || record === null) return null;
  const { side, id, ms } = record as Record<string, unknown>;
  if (side !== 'core' || typeof id !== 'string') return null;
  const sent = (ms as Record<string, unknown> | undefined)?.sent;
  return typeof sent === 'number' && Number.isFinite(sent)
    ? { id, sent }
    : null;
}

/** One timed search. */
export interface Sample {
  query: string;
  /** The core's own time, from the request's arrival to its answer's
   *  write; null if its trace line never came. */
  sent: number | null;
  /** From the request's write to its answer's arrival, on the socket. */
  answer: number;
  /** To the last part of the answer: files that came after it, where they
   *  do; else the answer itself. */
  whole: number;
}

/** A query's figures, for one table. */
export interface QueryRow {
  query: string;
  sent: Spread;
  answer: Spread;
  whole: Spread;
  /** Whether files came after the answer, so `whole` is its own time. */
  later: boolean;
}

/** One ref's measures. */
export interface RefResult {
  name: string;
  /** The commit measured, and the core's version there. */
  commit: string;
  version: string;
  /** Files and folders the index listed once its first look ended, and
   *  how long that look took, in ms; null where it couldn't be told. */
  listed: number | null;
  firstLookMs: number | null;
  /** Whether the index's folders were read by its native part. */
  native: boolean;
  /** With the index idle, and while a second look runs. */
  idle: QueryRow[];
  looking: QueryRow[];
  /** What couldn't be measured, and why, in words for the summary. */
  notes: string[];
}

/** Gathers samples into a row for each query, in the order given. */
export function rows(
  queries: readonly string[],
  samples: readonly Sample[],
): QueryRow[] {
  return queries.map((query) => {
    const mine = samples.filter((sample) => sample.query === query);
    return {
      query,
      sent: spread(
        mine.flatMap((sample) => (sample.sent === null ? [] : [sample.sent])),
      ),
      answer: spread(mine.map((sample) => sample.answer)),
      whole: spread(mine.map((sample) => sample.whole)),
      later: mine.some((sample) => sample.whole > sample.answer),
    };
  });
}

/** A time in ms to one decimal; a dash for none. */
const ms = (value: number | null) => (value === null ? '–' : value.toFixed(1));

/** "median / p95", with the count where fewer runs than wanted landed. */
const cell = (figures: Spread, runs: number) =>
  figures.count === 0
    ? '–'
    : `${ms(figures.median)} / ${ms(figures.p95)}${
        figures.count < runs ? ` (${figures.count})` : ''
      }`;

/** A query as typed, in code, with its trailing space kept visible. */
const typed = (query: string) =>
  query.endsWith(' ') ? `\`${query}\` (nothing after)` : `\`${query}\``;

function table(list: readonly QueryRow[], runs: number): string[] {
  return [
    '| Query | core `sent` | answer on the socket | with the files after it |',
    '|---|---|---|---|',
    ...list.map(
      (row) =>
        `| ${typed(row.query)} | ${cell(row.sent, runs)} | ${cell(row.answer, runs)} | ${
          row.later ? cell(row.whole, runs) : 'none came'
        } |`,
    ),
  ];
}

/** A ref's tables, in Markdown, for the job's summary. */
export function markdown(result: RefResult, runs: number): string {
  const lines = [
    `### ${result.name}: \`${result.commit.slice(0, 7)}\`, core ${result.version}`,
    '',
    `Index: ${
      result.listed === null
        ? 'its size couldn’t be told'
        : `${result.listed.toLocaleString('en-GB')} entries`
    }${
      result.firstLookMs === null
        ? ''
        : `, first look ${(result.firstLookMs / 1000).toFixed(1)} s`
    }; folders read ${result.native ? 'natively' : 'by Node'}. ms, median / 95th percentile of ${runs} warm runs (fewer in brackets).`,
    '',
  ];
  if (result.idle.length > 0) {
    lines.push('**The index idle**', '', ...table(result.idle, runs), '');
  }
  if (result.looking.length > 0) {
    lines.push(
      '**While a second look runs**',
      '',
      ...table(result.looking, runs),
      '',
    );
  }
  for (const note of result.notes) lines.push(`- ${note}`);
  if (result.notes.length > 0) lines.push('');
  return lines.join('\n');
}
