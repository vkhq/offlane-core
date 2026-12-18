// SPDX-License-Identifier: GPL-3.0-or-later
// The first letter typed into the launcher, after the empty query's
// suggestions, is answered about as fast as the letters after it, by a core
// that has never been typed into: what only a typed query uses is made ready
// as the launcher turns on. Each try is a new process (child.ts), as that
// is the only core that hasn't been typed into, over the launcher's test
// fixtures. The whole suite runs at once, so the first letter is judged by
// the best of several tries, against the middle of every later key's time,
// and may take half again as long as a later key or a little longer, as on
// a shared machine a millisecond either way is noise. A first letter that
// pays for making things ready runs to many times a later key, far past
// either.
// What each search finds is checked against what it found before any of it
// was made ready, so making it ready changes nothing found, nor its order.

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

import type { Searched } from './child';

const run = promisify(execFile);

/** The words typed, each in a show of its own: the first is typed into a
 *  core that has never been typed into. */
const WORDS = [
  'safari',
  'notes',
  'calendar',
  'term',
  'don',
  'port 3000',
  'wiki',
  'pre',
  'zz',
  's',
];

/** How many new cores are typed into: enough that a busy machine is
 *  unlikely to slow every one of them. */
const TRIES = 7;

/** How much longer than a later key the first letter may take, as a
 *  share of it. */
const MOST = 1.5;

/** How much longer than a later key the first letter may take, in
 *  milliseconds, however quick a later key is: below this, a busy machine's
 *  noise is as large as what is measured. */
const SLACK_MS = 2;

/** What each search found before anything was made ready, as it is
 *  named in child.ts: only the lists that held something. */
const RANKS: Readonly<Record<string, Partial<Searched['found']>>> = {
  '': {
    items: [
      'app:com.apple.Safari',
      'app:com.apple.iCal',
      'app:com.apple.Notes',
    ],
  },
  s: {
    items: [
      'app:com.apple.Safari',
      'folder:desktop',
      'folder:documents',
      'folder:downloads',
      'folder:movies',
      'folder:pictures',
      'app:com.apple.Notes',
      'snippet:Address',
      'folder:home',
    ],
  },
  sa: { items: ['app:com.apple.Safari'] },
  saf: { items: ['app:com.apple.Safari'] },
  safa: { items: ['app:com.apple.Safari'] },
  safar: { items: ['app:com.apple.Safari'] },
  safari: { items: ['app:com.apple.Safari'] },
  n: {
    items: [
      'app:com.apple.Notes',
      'folder:documents',
      'folder:downloads',
      'app:com.apple.iCal',
      'app:com.apple.Terminal',
      'snippet:Greeting',
    ],
  },
  no: { items: ['app:com.apple.Notes'] },
  not: { items: ['app:com.apple.Notes'] },
  note: { items: ['app:com.apple.Notes'] },
  notes: { items: ['app:com.apple.Notes'] },
  c: { items: ['app:com.apple.iCal', 'folder:documents', 'folder:pictures'] },
  ca: { items: ['app:com.apple.iCal'] },
  cal: { items: ['app:com.apple.iCal'] },
  cale: { items: ['app:com.apple.iCal'] },
  calen: { items: ['app:com.apple.iCal'] },
  calend: { items: ['app:com.apple.iCal'] },
  calenda: { items: ['app:com.apple.iCal'] },
  calendar: { items: ['app:com.apple.iCal'] },
  t: {
    items: [
      'app:com.apple.Terminal',
      'folder:desktop',
      'folder:documents',
      'folder:pictures',
      'app:com.apple.Notes',
      'snippet:Greeting',
    ],
  },
  te: { items: ['app:com.apple.Terminal', 'app:com.apple.Notes'] },
  ter: { items: ['app:com.apple.Terminal'] },
  term: { items: ['app:com.apple.Terminal'] },
  d: {
    items: [
      'folder:desktop',
      'folder:documents',
      'folder:downloads',
      'app:com.apple.iCal',
      'snippet:Address',
      'folder:movies',
    ],
  },
  do: { items: ['folder:documents', 'folder:downloads', 'folder:desktop'] },
  don: { items: ['folder:downloads', 'folder:documents'] },
  p: { items: ['folder:pictures', 'app:com.apple.Preview', 'folder:desktop'] },
  po: { items: ['folder:pictures'] },
  por: {},
  port: {},
  'port ': {},
  'port 3': { phrase: ['phrase:port:open'] },
  'port 30': { phrase: ['phrase:port:open'] },
  'port 300': { phrase: ['phrase:port:open'] },
  'port 3000': { phrase: ['phrase:port:open'] },
  w: { items: ['folder:downloads', 'app:com.apple.Preview'] },
  wi: {},
  wik: {},
  wiki: {},
  pr: { items: ['app:com.apple.Preview', 'folder:pictures'] },
  pre: { items: ['app:com.apple.Preview', 'folder:pictures'] },
  z: {},
  zz: {},
};

/** One new core, typed into. */
async function typeInto(): Promise<Searched[][]> {
  const { stdout } = await run(
    process.execPath,
    [
      '--import',
      'tsx',
      path.join(__dirname, 'child.ts'),
      JSON.stringify(WORDS),
    ],
    { cwd: path.resolve(__dirname, '..', '..'), timeout: 120_000 },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '[]') as Searched[][];
}

/** The middle of `values`. */
const middle = (values: readonly number[]) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
};

/** Only the lists that held something, as RANKS has them. */
const held = (found: Searched['found']) =>
  Object.fromEntries(
    Object.entries(found).filter(([, rows]) => rows.length > 0),
  );

test('the first letter is answered about as fast as a later key, and finds the same', async (t) => {
  const firsts: number[] = [];
  const laters: number[] = [];
  for (let attempt = 0; attempt < TRIES; attempt++) {
    const shows = await typeInto();
    assert.deepEqual(
      shows.map((show) => show.map(({ query }) => query)),
      WORDS.map((word) =>
        Array.from({ length: word.length + 1 }, (_, at) => word.slice(0, at)),
      ),
    );
    for (const show of shows) {
      for (const { query, found } of show) {
        assert.deepEqual(held(found), RANKS[query], `found for "${query}"`);
      }
    }
    // The first show's first letter is the one a new core pays for.
    firsts.push(shows[0][1].ms);
    for (const show of shows) {
      for (const { query, ms } of show.slice(2)) {
        if (query.trim().length > 1) laters.push(ms);
      }
    }
  }
  const first = Math.min(...firsts);
  const later = middle(laters);
  const limit = Math.max(MOST * later, later + SLACK_MS);
  t.diagnostic(
    `first letter ${first.toFixed(2)} ms (best of ${firsts.map((ms) => ms.toFixed(2)).join(', ')}), a later key ${later.toFixed(2)} ms (middle of ${laters.length}), at most ${limit.toFixed(2)} ms`,
  );
  assert.ok(
    first <= limit,
    `The first letter took ${first.toFixed(2)} ms, a later key ${later.toFixed(2)} ms.`,
  );
});
