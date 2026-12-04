// SPDX-License-Identifier: GPL-3.0-or-later
// The core's speed and memory, against its budgets, on a core put together
// as its own process does and served on a real socket (scripts/core-bench.ts
// measures the same on the Mac, where the budgets themselves are checked).
// Here the whole suite runs at once on a shared machine, so each timing is
// the best of several tries and is held to a few times its budget: enough to
// catch a change that makes the core an order slower, never one that only
// the machine did. What the core keeps is checked exactly: clients that come
// and go all day must leave nothing behind.

import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';

import {
  BENCH_APPS,
  type BenchCore,
  benchWorld,
  BUDGETS,
  appClient,
  growthPerDay,
  judgedGrowth,
  keptBytes,
  median,
  percentile,
  processTreeBytes,
  readBenchArgs,
  roundTrips,
  searchTimes,
  SMALL_METHODS,
  startBenchCore,
  thumbnails,
  transportBytes,
  visit,
} from '../scripts/core-bench';
import type { CoreClient } from '../src/client/client';

/** How much slower than its budget a timing may be here. */
const ROOM = 3;

/** The best of `tries` runs of `measure`. */
async function bestOf(tries: number, measure: () => Promise<number>) {
  let best = Infinity;
  for (let i = 0; i < tries; i++) best = Math.min(best, await measure());
  return best;
}

describe('the numbers the benchmark reports', () => {
  test('a median and a percentile', () => {
    assert.ok(Number.isNaN(median([])));
    assert.equal(median([5]), 5);
    assert.equal(median([3, 1, 2]), 2);
    assert.equal(median([4, 1, 3, 2]), 2);
    assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 0.9), 9);
    assert.equal(percentile([1, 2, 3], 1), 3);
    assert.equal(percentile([1, 2, 3], 0), 1);
  });

  test('growth is the trend of every sample, not the last against the first', () => {
    const hour = 3_600_000;
    const flat = Array.from({ length: 24 }, (_, i) => ({
      at: i * hour,
      bytes: 100e6 + (i % 2) * 1e6,
    }));
    assert.ok(Math.abs(growthPerDay(flat)) < 0.2e6);
    // One high sample at the end, as a collection about to happen leaves,
    // isn't a core that grows.
    const peak = [...flat, { at: 24 * hour, bytes: 112e6 }];
    assert.ok(growthPerDay(peak) < BUDGETS.growthPerDayBytes);
    // A megabyte an hour is.
    const growing = flat.map((s, i) => ({ ...s, bytes: s.bytes + i * 1e6 }));
    assert.ok(Math.abs(growthPerDay(growing) - 24e6) < 1e6);
    assert.equal(growthPerDay([]), 0);
    assert.equal(growthPerDay([{ at: 0, bytes: 1 }]), 0);
    assert.equal(
      growthPerDay([
        { at: 5, bytes: 1 },
        { at: 5, bytes: 9 },
      ]),
      0,
    );
  });

  test('growth is judged only after the first hour, and over an hour or more', () => {
    const minute = 60_000;
    const every = (minutes: number, until: number, perHour: number) =>
      Array.from({ length: Math.floor(until / minutes) + 1 }, (_, i) => ({
        at: i * minutes * minute,
        bytes: 100e6 + ((i * minutes) / 60) * perHour,
      }));
    // Less than two hours says nothing of a day.
    assert.equal(judgedGrowth([]), null);
    assert.equal(judgedGrowth(every(5, 30, 1e6)), null);
    assert.equal(judgedGrowth(every(5, 110, 1e6)), null);
    // Two hours or more is judged on what came after the first.
    const growing = judgedGrowth(every(5, 24 * 60, 1e6));
    assert.ok(growing !== null && Math.abs(growing - 24e6) < 1e5);
    // Filling caches in the first hour isn't growing.
    const settling = every(5, 24 * 60, 0).map((s) =>
      s.at < 60 * minute ? { ...s, bytes: s.bytes - 50e6 } : s,
    );
    assert.equal(judgedGrowth(settling), 0);
  });

  test('the apps the launcher searches through: as many as asked, each its own', () => {
    const { apps } = benchWorld();
    assert.equal(apps.length, BENCH_APPS);
    assert.equal(new Set(apps.map((app) => app.bundleId)).size, BENCH_APPS);
    assert.equal(new Set(apps.map((app) => app.name)).size, BENCH_APPS);
    // Every letter starts some of them, as with the apps on a Mac.
    const firsts = new Set(apps.map((app) => app.name[0].toLowerCase()));
    assert.equal(firsts.size, 26);
  });

  test('its command line: what it takes, and what it turns away', () => {
    assert.deepEqual(readBenchArgs([]), { mode: 'all', json: false });
    assert.deepEqual(readBenchArgs(['--json']), { mode: 'all', json: true });
    assert.deepEqual(readBenchArgs(['--soak', '24']), {
      mode: 'soak',
      hours: 24,
      every: 5,
      json: false,
    });
    assert.deepEqual(readBenchArgs(['--pid', '42', '--every', '10']), {
      mode: 'watch',
      pid: 42,
      hours: 24,
      every: 10,
      json: false,
    });
    assert.deepEqual(readBenchArgs(['--socket', '/tmp/core.sock', '--json']), {
      mode: 'remote',
      socket: '/tmp/core.sock',
      json: true,
    });
    for (const wrong of [
      ['--soak'],
      ['--soak', '0'],
      ['--soak', '-1'],
      ['--soak', 'day'],
      ['--soak', '1', '--hours', '2'],
      ['--pid', '1.5'],
      ['--pid', '42', '--hours', 'NaN'],
      ['--hours', '2'],
      ['--socket', 'relative.sock'],
      ['--soak', '1', '--pid', '42'],
      ['--pid', '42', '--socket', '/tmp/core.sock'],
      ['--soak', '1', '--soak', '2'],
      ['--every', '0'],
      ['--fast'],
    ]) {
      assert.ok('problem' in readBenchArgs(wrong), wrong.join(' '));
    }
  });

  test('a process’s memory, with what it started', async () => {
    const found = await processTreeBytes(process.pid);
    assert.ok(found);
    assert.ok(found.own > 1024 * 1024);
    assert.ok(found.all >= found.own);
    // A process that isn't there has none.
    assert.equal(await processTreeBytes(2 ** 22 + 7), null);
  });
});

describe('the core’s speed and memory, on a real socket', () => {
  let bench: BenchCore;
  let client: CoreClient;

  before(async () => {
    bench = await startBenchCore({ pdfPages: 80 });
    client = await appClient(bench.socket, bench.dev);
  });

  after(async () => {
    client?.close();
    await bench?.close();
  });

  test('serving the socket costs the idle core little memory', async () => {
    // First, before anything else has grown the core.
    const added = await transportBytes(bench);
    assert.ok(
      added < BUDGETS.transportBytes,
      `${(added / 1024 / 1024).toFixed(1)} MB`,
    );
  });

  test('a small method there and back', async () => {
    for (const method of SMALL_METHODS) {
      const best = await bestOf(3, async () =>
        median(await roundTrips(client, method, 300)),
      );
      assert.ok(
        best < BUDGETS.roundTripMs * ROOM,
        `${method}: ${best.toFixed(3)} ms`,
      );
    }
  });

  test('the launcher’s first answer to a typed letter, over 500 apps', async () => {
    const best = await bestOf(3, async () =>
      median(await searchTimes(client, 2)),
    );
    assert.ok(best < BUDGETS.searchMs * ROOM, `${best.toFixed(2)} ms`);
  });

  test('a PDF’s thumbnails through the socket, as fast as inside the process', async () => {
    const { inProcessMs, socketMs } = await thumbnails(bench, client, 3);
    // Both are the reader's drawing, page after page; the socket adds only
    // its frames. Here, with the room a busy machine needs.
    assert.ok(
      socketMs < inProcessMs * (1 + BUDGETS.thumbnailsSlower * ROOM),
      `${socketMs.toFixed(0)} against ${inProcessMs.toFixed(0)} ms`,
    );
  });

  test('clients coming and going all day leave nothing behind', async () => {
    // Visits as a day with the app closed has them: the app (as the
    // launcher) searching, following events and leaving a PDF open for the
    // core to let go of; an AI app listing what it may run. Each from a
    // process of its own.
    const visits = async (count: number) => {
      for (let i = 0; i < count; i++) {
        await visit(bench, 'app');
        await visit(bench, 'key');
      }
    };
    await visits(40);
    // The core lets a connection go a moment after it closes.
    const settle = async () => {
      for (let i = 0; i < 200 && bench.serving.clients().length > 1; i++) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    await settle();
    // Whichever is lower of a few readings, so one collection that left
    // something for later doesn't count.
    const before = Math.min(keptBytes(), keptBytes(), keptBytes());
    const count = 250;
    await visits(count);
    await settle();
    const grown = Math.min(keptBytes(), keptBytes(), keptBytes()) - before;
    // Only this test's own client is still connected.
    assert.equal(bench.serving.clients().length, 1);
    // What is kept now and then (the engine's notes on code it runs) is a
    // few hundred bytes a visit at first, and falls. Three quarters of a
    // kilobyte kept for each visit would be a megabyte every 1400 visits: a
    // core running for weeks would grow without end.
    assert.ok(
      grown / (count * 2) < 768,
      `${(grown / 1024).toFixed(0)} KB over ${count * 2} visits`,
    );
  });
});
