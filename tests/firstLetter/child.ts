// SPDX-License-Identifier: GPL-3.0-or-later
// A core started afresh, as the launcher's test server starts one over its
// fixtures, typing words into the launcher one letter at a time, each word
// in a show of its own after the empty query's suggestions. It says on one
// line of its output, as JSON, how long the core took over each search, in
// milliseconds, and what each search found, in order. Run once a try by
// firstLetter.test.ts: only a new process shows what the first letter costs
// a core that has never been typed into. The test runs it with the
// engine's compilers turned off, as here, so that every key is run the
// same way; without those flags the later keys are compiled and quicker.
//
//   node --no-turbofan --no-maglev --no-sparkplug --import tsx \
//     tests/firstLetter/child.ts '<words as JSON>'

import { randomBytes } from 'node:crypto';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import type { LauncherItem, SearchResponse } from '../../shared/launcher/types';
import { startLauncherTestServer } from '../../src/launcher/testServer';

/** What one search took and found. */
export type Searched = {
  query: string;
  ms: number;
  /** The ids of each list it answered with, in order. Not the options in
   *  System Settings, which on a Mac are read from the Mac's own files. */
  found: {
    items: string[];
    outputs: string[];
    phrase: string[];
    fallbacks: string[];
  };
};

/** How long the person waits between keys: long enough that whatever the
 *  last search started is done before the next. */
const BETWEEN_KEYS_MS = 30;

const pause = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** A row as the snapshot names it: by its id, but a snippet, whose id is
 *  made anew each time the fixtures are, by its title. */
const nameOf = ({ id, title }: LauncherItem) =>
  id.startsWith('snippet:') ? `snippet:${title}` : id;

const names = (rows: readonly LauncherItem[] | undefined) =>
  (rows ?? []).map(nameOf);

async function main() {
  const words = JSON.parse(process.argv[2] ?? '[]') as string[];
  // Short, so the socket's path fits on a Mac, whose temporary folder is long.
  const folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olf-')));
  const server = await startLauncherTestServer({
    socket: path.join(folder, 's'),
    env: { OFFLANE_DEV_SECRET: randomBytes(32).toString('hex') },
    tmpdir: folder,
  });
  try {
    const service = server.core.launcher?.service;
    if (!service) throw new Error('The launcher isn’t there.');
    let requestId = 0;
    const shows: Searched[][] = [];
    for (const word of words) {
      service.state();
      service.shown();
      await pause(BETWEEN_KEYS_MS);
      const show: Searched[] = [];
      for (let typed = 0; typed <= word.length; typed++) {
        const query = word.slice(0, typed);
        const began = performance.now();
        const answer: SearchResponse = service.search({
          requestId: (requestId += 1),
          query,
        });
        const ms = performance.now() - began;
        show.push({
          query,
          ms,
          found: {
            items: names(answer.items.map(({ item }) => item)),
            outputs: names(answer.outputs),
            phrase: names(answer.phrase?.items),
            fallbacks: names(answer.fallbacks),
          },
        });
        await pause(BETWEEN_KEYS_MS);
      }
      service.hidden();
      shows.push(show);
      await pause(BETWEEN_KEYS_MS);
    }
    process.stdout.write(`${JSON.stringify(shows)}\n`);
  } finally {
    await server.stop();
    await rm(folder, { recursive: true, force: true });
  }
}

main().then(
  () => process.exit(0),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
