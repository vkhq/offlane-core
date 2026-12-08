// SPDX-License-Identifier: GPL-3.0-or-later
// The Activity Board as it runs: read every two seconds only while a board
// is open, and every minute for a day's history while that is on; nothing
// read, and nothing kept, once the launcher or the history is off; a board
// closed with its connection. The native part, the clock and the timers are
// fakes.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ActivityLive,
  HISTORY_EVERY_MS,
  HISTORY_KEEP_MS,
  LIVE_EVERY_MS,
  type ReportCounters,
} from '../../../shared/system/activity';
import type { ProcessUsage } from '../../../shared/system/readings';
import type { LauncherNative } from '../../../src/native/launcher';
import { ActivityBoard } from '../../../src/system/activity';

const settle = async () => {
  for (let n = 0; n < 5; n++) {
    await new Promise<void>((done) => setImmediate(done));
  }
};

interface Options {
  native?: Partial<LauncherNative> | null;
  historyOn?: boolean;
}

function made(options: Options = {}) {
  const state = {
    now: 1_000_000_000,
    n: 0,
    active: true,
    historyOn: options.historyOn ?? true,
  };
  const reads: number[] = [];
  const safari = '/Applications/Safari.app/Contents/MacOS/Safari';
  const native: Partial<LauncherNative> =
    options.native === undefined
      ? {
          cpuTicks: () => {
            reads.push(state.now);
            return {
              user: 100 * state.n,
              system: 0,
              idle: 300 * state.n,
              nice: 0,
            };
          },
          memoryCounts: () => ({
            total: 16e9,
            pageSize: 16384,
            free: 0,
            internal: 100_000,
            purgeable: 0,
            external: 0,
            wired: 0,
            compressed: 0,
          }),
          powerSource: () => null,
          networkCounts: () => [],
          processUsage: (): ProcessUsage[] => [
            {
              pid: 10,
              name: 'Safari',
              path: safari,
              cpuNs: 1e9 * state.n,
              memory: 1e9,
              energyNj: 1e9 * state.n,
            },
          ],
          reportCounters: (): ReportCounters => ({
            energy: [{ name: 'GPU Energy', unit: 'mJ', value: 1000 * state.n }],
            gpuStates: [
              { name: 'OFF', residency: 3 * state.n },
              { name: 'P1', residency: state.n },
            ],
          }),
          batteryHealth: () => null,
          thermalState: () => 0,
          diskCounts: () => ({ read: 0, written: 0 }),
        }
      : (options.native ?? {});
  const timers = new Map<number, () => void>();
  const told: ActivityLive[] = [];
  const logged: string[] = [];
  const board = new ActivityBoard({
    native: () => (options.native === null ? null : (native as LauncherNative)),
    active: () => state.active,
    historyOn: () => state.historyOn,
    publish: (live) => told.push(live),
    space: async () => ({ free: 100e9, total: 500e9 }),
    every: (fn, ms) => {
      assert.ok(!timers.has(ms), `one timer every ${ms} ms`);
      timers.set(ms, fn);
      return () => timers.delete(ms);
    },
    now: () => state.now,
    log: (message) => logged.push(message),
  });
  /** Moves the clock on by `ms`, the counters by one step, and fires the
   *  timer that runs every `every`, that often unless said. */
  const tick = async (ms: number, every = ms) => {
    state.now += ms;
    state.n++;
    timers.get(every)?.();
    await settle();
  };
  return { board, state, timers, told, logged, reads, tick };
}

describe('the board while it is open', () => {
  test('nothing is read every two seconds until a board opens', async () => {
    const { board, timers, told } = made({ historyOn: false });
    board.sync();
    await settle();
    assert.equal(timers.size, 0);
    assert.equal(told.length, 0);
  });

  test('open, it is read at once and every two seconds, each reading told', async () => {
    const { board, timers, told, tick } = made({ historyOn: false });
    assert.equal(board.watch('c1', true), null);
    await settle();
    assert.ok(timers.has(LIVE_EVERY_MS));
    // The first only starts it: there is nothing yet to tell use from.
    assert.equal(told.length, 1);
    assert.equal(told[0]?.span, 0);
    assert.equal(told[0]?.cpu, null);
    assert.deepEqual(told[0]?.apps.cpu, []);
    assert.equal(told[0]?.apps.memory[0]?.name, 'Safari');
    await tick(LIVE_EVERY_MS);
    assert.equal(told.length, 2);
    const live = told[1]!;
    assert.equal(live.span, LIVE_EVERY_MS);
    assert.equal(live.cpu?.busy, 0.25);
    assert.equal(live.gpu, 0.25);
    assert.equal(live.power?.gpu, 0.5);
    assert.equal(live.thermal, 'nominal');
    assert.equal(live.apps.cpu[0]?.text, '50%');
    assert.equal(live.apps.cpu[0]?.path, '/Applications/Safari.app');
    assert.equal(live.apps.energy[0]?.text, '500 mW');
    // A second watcher's open answers the latest, and starts nothing more.
    assert.deepEqual(board.watch('c2', true), live);
  });

  test('closed on every connection, nothing more is read or told', async () => {
    const { board, timers, told, tick } = made({ historyOn: false });
    board.watch('c1', true);
    board.watch('c2', true);
    await settle();
    board.watch('c1', false);
    assert.ok(timers.has(LIVE_EVERY_MS));
    board.forgetConnection('c2');
    assert.equal(timers.size, 0);
    assert.equal(board.watching(), false);
    const count = told.length;
    await tick(LIVE_EVERY_MS);
    assert.equal(told.length, count);
    // Opened again, it starts afresh: nothing from before is told from.
    board.watch('c3', true);
    await settle();
    assert.equal(told.at(-1)?.span, 0);
  });

  test('a connection that never opened one changes nothing', async () => {
    const { board, timers } = made({ historyOn: false });
    board.watch('c1', true);
    board.forgetConnection('other');
    assert.ok(timers.has(LIVE_EVERY_MS));
  });

  test('with the launcher off, nothing is read, and it starts again when on', async () => {
    const { board, state, timers, told } = made({ historyOn: false });
    state.active = false;
    board.watch('c1', true);
    await settle();
    assert.equal(timers.size, 0);
    assert.equal(told.length, 0);
    state.active = true;
    board.sync();
    await settle();
    assert.ok(timers.has(LIVE_EVERY_MS));
    assert.equal(told.length, 1);
  });

  test('a reading that ends after the board closed is told to nobody', async () => {
    const { board, told } = made({ historyOn: false });
    board.watch('c1', true);
    board.watch('c1', false);
    await settle();
    assert.equal(told.length, 0);
  });

  test('a native part without the board’s readings shows them as not available', async () => {
    const { board, told, tick } = made({
      historyOn: false,
      native: {
        cpuTicks: () => ({ user: 1, system: 1, idle: 1, nice: 0 }),
      },
    });
    board.watch('c1', true);
    await settle();
    await tick(LIVE_EVERY_MS);
    const live = told.at(-1)!;
    assert.equal(live.gpu, null);
    assert.equal(live.power, null);
    assert.equal(live.battery, null);
    assert.equal(live.thermal, null);
    assert.equal(live.memory, null);
    assert.deepEqual(live.apps, { cpu: [], memory: [], energy: [] });
  });

  test('a reading that throws is logged and read as nothing', async () => {
    const { board, told, logged, tick } = made({
      historyOn: false,
      native: {
        reportCounters: () => {
          throw new Error('No such channel');
        },
        thermalState: () => 9,
      },
    });
    board.watch('c1', true);
    await settle();
    await tick(LIVE_EVERY_MS);
    assert.equal(told.length, 2);
    assert.equal(told[1]?.gpu, null);
    assert.equal(told[1]?.power, null);
    assert.equal(told[1]?.thermal, null);
    assert.ok(logged.some((line) => line.includes('reading')));
  });

  test('with no native part at all, the disk is still told', async () => {
    const { board, told } = made({ historyOn: false, native: null });
    board.watch('c1', true);
    await settle();
    assert.equal(told[0]?.disk?.free, 100e9);
    assert.equal(told[0]?.cpu, null);
  });
});

describe('the history', () => {
  test('a reading a minute is kept, the first only starting it', async () => {
    const { board, timers, tick } = made();
    board.sync();
    await settle();
    assert.ok(timers.has(HISTORY_EVERY_MS));
    assert.equal(timers.has(LIVE_EVERY_MS), false);
    assert.deepEqual(board.history(), { samples: [], next: null });
    await tick(HISTORY_EVERY_MS);
    await tick(HISTORY_EVERY_MS);
    const { samples } = board.history();
    assert.equal(samples.length, 2);
    assert.equal(samples[0]?.span, HISTORY_EVERY_MS);
    assert.equal(samples[0]?.cpu?.busy, 0.25);
    // The history keeps no apps: only what the graphs draw.
    assert.equal('apps' in samples[0]!, false);
  });

  test('the board open doesn’t move the history’s span, nor it the board’s', async () => {
    const { board, told, tick } = made();
    board.watch('c1', true);
    await settle();
    for (let n = 0; n < 30; n++) await tick(LIVE_EVERY_MS);
    await tick(HISTORY_EVERY_MS);
    const { samples } = board.history();
    assert.equal(samples.length, 1);
    assert.equal(samples[0]?.span, 30 * LIVE_EVERY_MS + HISTORY_EVERY_MS);
    assert.ok(told.every((one) => one.span <= LIVE_EVERY_MS));
  });

  test('a day is kept, and no more', async () => {
    const { board, state, tick } = made();
    board.sync();
    await settle();
    const minutes = HISTORY_KEEP_MS / HISTORY_EVERY_MS;
    for (let n = 0; n < minutes + 100; n++) await tick(HISTORY_EVERY_MS);
    let all = 0;
    let oldest = Number.POSITIVE_INFINITY;
    let after: number | undefined;
    for (;;) {
      const page = board.history(after);
      all += page.samples.length;
      oldest = Math.min(oldest, ...page.samples.map((one) => one.at));
      if (page.next === null) break;
      after = page.next;
    }
    // A day back from now, both ends kept.
    assert.equal(all, minutes + 1);
    assert.equal(oldest, state.now - HISTORY_KEEP_MS);
  });

  test('after the Mac slept, the history starts again rather than tell a long span', async () => {
    const { board, tick } = made();
    board.sync();
    await settle();
    await tick(HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 1);
    // The timer fires late, hours after the one before.
    await tick(HISTORY_EVERY_MS * 300, HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 1);
    await tick(HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 2);
  });

  test('turned off, nothing more is read and what was kept is gone', async () => {
    const { board, state, timers, tick } = made();
    board.sync();
    await settle();
    await tick(HISTORY_EVERY_MS);
    await tick(HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 2);
    state.historyOn = false;
    board.sync();
    assert.equal(timers.has(HISTORY_EVERY_MS), false);
    assert.deepEqual(board.history(), { samples: [], next: null });
    // On again, it starts afresh.
    state.historyOn = true;
    board.sync();
    await settle();
    await tick(HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 1);
  });

  test('the launcher off lets go of the history too', async () => {
    const { board, state, timers, tick } = made();
    board.sync();
    await settle();
    await tick(HISTORY_EVERY_MS);
    await tick(HISTORY_EVERY_MS);
    state.active = false;
    board.sync();
    assert.equal(timers.size, 0);
    assert.equal(board.history().samples.length, 0);
  });

  test('forgotten, as a reset does, it starts again empty', async () => {
    const { board, tick } = made();
    board.sync();
    await settle();
    await tick(HISTORY_EVERY_MS);
    await tick(HISTORY_EVERY_MS);
    board.forget();
    assert.equal(board.history().samples.length, 0);
    // The next reading only starts it again.
    await tick(HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 0);
    await tick(HISTORY_EVERY_MS);
    assert.equal(board.history().samples.length, 1);
  });

  test('stopped for good, nothing is read, kept or started again', async () => {
    const { board, timers, tick } = made();
    board.watch('c1', true);
    await settle();
    await tick(HISTORY_EVERY_MS);
    board.stop();
    assert.equal(timers.size, 0);
    assert.equal(board.watching(), false);
    assert.equal(board.history().samples.length, 0);
    board.watch('c2', true);
    board.sync();
    assert.equal(timers.size, 0);
  });
});
