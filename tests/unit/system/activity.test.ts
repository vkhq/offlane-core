// SPDX-License-Identifier: GPL-3.0-or-later
// The Activity Board's maths, on fixture counters: each part's power from
// its energy counters, the graphics processor's busy share from its states,
// the battery's health, a reading told from the one before, the apps that
// used the most, and the history's pages. A channel this Mac doesn't have
// gives "not available" (null), never a wrong number or a throw.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ActivityCounters,
  type ActivitySample,
  activitySample,
  appPathOf,
  batteryState,
  coreShare,
  gpuBusy,
  HISTORY_PAGE_MAX,
  historyPage,
  joulesPer,
  powerDraw,
  type ReportCounters,
  thermalOf,
  topActivityApps,
  watts,
} from '../../../shared/system/activity';
import type {
  PowerSource,
  ProcessUsage,
} from '../../../shared/system/readings';

const close = (actual: number | null | undefined, expected: number) => {
  assert.ok(typeof actual === 'number', `${actual} is a number`);
  assert.ok(
    Math.abs(actual - expected) < 1e-9,
    `${actual} is about ${expected}`,
  );
};

/** A Mac whose parts each have a whole counter, in the units macOS uses. */
const report = (
  cpuMj: number,
  gpuMj: number,
  aneMj = 0,
  states: [string, number][] = [],
): ReportCounters => ({
  energy: [
    { name: 'CPU Energy', unit: 'mJ', value: cpuMj },
    { name: 'GPU Energy', unit: 'mJ', value: gpuMj },
    { name: 'ANE', unit: 'mJ', value: aneMj },
    { name: 'DRAM', unit: 'mJ', value: 0 },
  ],
  gpuStates: states.map(([name, residency]) => ({ name, residency })),
});

describe('power from energy counters', () => {
  test('each part draws its energy over the span, in watts', () => {
    const draw = powerDraw(report(1000, 500), report(4000, 2500, 200), 2000);
    assert.ok(draw);
    close(draw.cpu, 1.5);
    close(draw.gpu, 1);
    close(draw.ane, 0.1);
    close(draw.dram, 0);
    close(draw.total, 2.6);
  });

  test('a part’s whole counter wins over its clusters, which aren’t counted twice', () => {
    const at = (whole: number, e: number, p: number): ReportCounters => ({
      energy: [
        { name: 'CPU Energy', unit: 'mJ', value: whole },
        { name: 'ECPU', unit: 'mJ', value: e },
        { name: 'PCPU', unit: 'mJ', value: p },
      ],
      gpuStates: [],
    });
    const draw = powerDraw(at(0, 0, 0), at(3000, 1000, 2000), 1000);
    close(draw?.cpu, 3);
    close(draw?.total, 3);
  });

  test('without a whole counter, the clusters are added up', () => {
    const at = (e: number, p: number): ReportCounters => ({
      energy: [
        { name: 'ECPU', unit: 'uJ', value: e },
        { name: 'PCPU', unit: 'uJ', value: p },
      ],
      gpuStates: [],
    });
    const draw = powerDraw(at(0, 0), at(1_000_000, 3_000_000), 2000);
    close(draw?.cpu, 2);
    assert.equal(draw?.gpu, null);
  });

  test('units are read as they are given', () => {
    assert.equal(joulesPer('mJ'), 1e-3);
    assert.equal(joulesPer('uJ'), 1e-6);
    assert.equal(joulesPer('µJ'), 1e-6);
    assert.equal(joulesPer('nJ'), 1e-9);
    assert.equal(joulesPer('J'), 1);
    assert.equal(joulesPer('kWh'), null);
    const at = (value: number, unit: string): ReportCounters => ({
      energy: [{ name: 'GPU Energy', unit, value }],
      gpuStates: [],
    });
    close(powerDraw(at(0, 'nJ'), at(5e9, 'nJ'), 1000)?.gpu, 5);
  });

  test('a unit not known is passed over, not read wrong', () => {
    const at = (value: number): ReportCounters => ({
      energy: [{ name: 'GPU Energy', unit: 'furlongs', value }],
      gpuStates: [],
    });
    assert.equal(powerDraw(at(0), at(1000), 1000), null);
  });

  test('a missing channel is not available, the rest still told', () => {
    const before: ReportCounters = {
      energy: [{ name: 'CPU Energy', unit: 'mJ', value: 0 }],
      gpuStates: [],
    };
    const after: ReportCounters = {
      energy: [{ name: 'CPU Energy', unit: 'mJ', value: 2000 }],
      gpuStates: [],
    };
    const draw = powerDraw(before, after, 1000);
    close(draw?.cpu, 2);
    assert.equal(draw?.gpu, null);
    assert.equal(draw?.ane, null);
    assert.equal(draw?.dram, null);
  });

  test('no channels at all, a counter that went back, or no time: nothing', () => {
    const none: ReportCounters = { energy: [], gpuStates: [] };
    assert.equal(powerDraw(none, none, 1000), null);
    assert.equal(powerDraw(report(5000, 0), report(1000, 0), 1000)?.cpu, null);
    assert.equal(powerDraw(report(0, 0), report(1000, 1000), 0), null);
    // A channel that only came now has nothing to be told from.
    assert.equal(powerDraw(none, report(1000, 1000), 1000), null);
  });
});

describe('the graphics processor’s busy share', () => {
  test('time in any state but idle, of all of it', () => {
    const before = [
      { name: 'OFF', residency: 1000 },
      { name: 'P1', residency: 0 },
      { name: 'P2', residency: 0 },
    ];
    const after = [
      { name: 'OFF', residency: 1750 },
      { name: 'P1', residency: 150 },
      { name: 'P2', residency: 100 },
    ];
    close(gpuBusy(before, after), 0.25);
  });

  test('idle by any of its names', () => {
    for (const idle of ['IDLE', 'Idle', 'DOWN', ' OFF ']) {
      close(
        gpuBusy(
          [
            { name: idle, residency: 0 },
            { name: 'P1', residency: 0 },
          ],
          [
            { name: idle, residency: 3 },
            { name: 'P1', residency: 1 },
          ],
        ),
        0.25,
      );
    }
  });

  test('no states, no time, or a residency that went back: not available', () => {
    assert.equal(gpuBusy([], []), null);
    const still = [{ name: 'OFF', residency: 5 }];
    assert.equal(gpuBusy(still, still), null);
    assert.equal(
      gpuBusy(
        [
          { name: 'OFF', residency: 5 },
          { name: 'P1', residency: 9 },
        ],
        [
          { name: 'OFF', residency: 9 },
          { name: 'P1', residency: 2 },
        ],
      ),
      null,
    );
  });
});

const power: PowerSource = {
  onBattery: true,
  percent: 62,
  charging: false,
  charged: false,
  minutesLeft: 200,
  minutesToFull: -1,
};

describe('the battery’s health', () => {
  test('what it holds now, of what it held new, with its cycles and warmth', () => {
    const state = batteryState(power, {
      cycleCount: 312,
      designCapacity: 5000,
      maxCapacity: 4500,
      temperature: 3015,
    });
    close(state.health, 0.9);
    assert.equal(state.worn, false);
    assert.equal(state.cycleCount, 312);
    assert.equal(state.temperature, 30.15);
    assert.equal(state.percent, 62);
    assert.equal(state.minutesLeft, 200);
  });

  test('under four fifths is worn', () => {
    const state = batteryState(power, {
      cycleCount: 1100,
      designCapacity: 5000,
      maxCapacity: 3900,
      temperature: null,
    });
    assert.equal(state.worn, true);
    assert.equal(state.temperature, null);
  });

  test('a new battery may hold a little over, but not a reading gone wrong', () => {
    const over = (max: number) =>
      batteryState(power, {
        cycleCount: 1,
        designCapacity: 5000,
        maxCapacity: max,
        temperature: null,
      }).health;
    close(over(5100), 1.02);
    assert.equal(over(50_000), null);
  });

  test('without its controller’s say, the charge is still told', () => {
    const state = batteryState(power, null);
    assert.equal(state.health, null);
    assert.equal(state.worn, false);
    assert.equal(state.cycleCount, null);
    assert.equal(state.percent, 62);
    const odd = batteryState(power, {
      cycleCount: -4,
      designCapacity: 0,
      maxCapacity: Number.NaN,
      temperature: Number.POSITIVE_INFINITY,
    });
    assert.equal(odd.cycleCount, null);
    assert.equal(odd.health, null);
    assert.equal(odd.designCapacity, null);
    assert.equal(odd.temperature, null);
  });
});

test('thermal states by macOS’s own numbers', () => {
  assert.equal(thermalOf(0), 'nominal');
  assert.equal(thermalOf(1), 'fair');
  assert.equal(thermalOf(2), 'serious');
  assert.equal(thermalOf(3), 'critical');
  for (const bad of [4, -1, 1.5, '0', null, undefined]) {
    assert.equal(thermalOf(bad), null, String(bad));
  }
});

const process = (
  pid: number,
  path: string,
  cpuNs: number,
  memory: number,
  energyNj: number | null = null,
): ProcessUsage => ({
  pid,
  name: path.split('/').at(-1) ?? '',
  path,
  cpuNs,
  memory,
  energyNj,
});

const counters = (
  at: number,
  over: Partial<ActivityCounters> = {},
): ActivityCounters => ({
  at,
  cpu: null,
  memory: null,
  power: null,
  battery: null,
  network: null,
  report: null,
  disk: null,
  space: null,
  thermal: null,
  processes: null,
  ...over,
});

describe('a reading told from the one before', () => {
  const memory = {
    total: 16e9,
    pageSize: 16384,
    free: 0,
    internal: 400_000,
    purgeable: 0,
    external: 0,
    wired: 100_000,
    compressed: 0,
  };
  const full = (at: number, n: number): ActivityCounters =>
    counters(at, {
      cpu: { user: 100 * n, system: 50 * n, idle: 850 * n, nice: 0 },
      memory,
      power,
      battery: {
        cycleCount: 10,
        designCapacity: 5000,
        maxCapacity: 5000,
        temperature: 2900,
      },
      network: [
        {
          name: 'en0',
          up: true,
          loopback: false,
          received: 2_000_000 * n,
          sent: 500_000 * n,
        },
      ],
      report: report(1000 * n, 400 * n, 0, [
        ['OFF', 900 * n],
        ['P1', 100 * n],
      ]),
      disk: { read: 4_000_000 * n, written: 1_000_000 * n },
      space: { free: 100e9, total: 500e9 },
      thermal: 'fair',
      processes: [],
    });

  test('every part, over a two-second span', () => {
    const sample = activitySample(full(10_000, 1), full(12_000, 2));
    assert.equal(sample.at, 12_000);
    assert.equal(sample.span, 2000);
    close(sample.cpu?.busy, 0.15);
    close(sample.cpu?.user, 0.1);
    close(sample.cpu?.system, 0.05);
    close(sample.gpu, 0.1);
    close(sample.power?.cpu, 0.5);
    close(sample.power?.gpu, 0.2);
    close(sample.network?.down, 1_000_000);
    close(sample.network?.up, 250_000);
    close(sample.disk?.read, 2_000_000);
    close(sample.disk?.written, 500_000);
    assert.equal(sample.disk?.free, 100e9);
    assert.equal(sample.disk?.total, 500e9);
    assert.equal(sample.thermal, 'fair');
    assert.equal(sample.battery?.health, 1);
    assert.ok(sample.memory && sample.memory.used > 0);
  });

  test('the first tells only what needs nothing before', () => {
    const sample = activitySample(null, full(12_000, 2));
    assert.equal(sample.span, 0);
    assert.equal(sample.cpu, null);
    assert.equal(sample.gpu, null);
    assert.equal(sample.power, null);
    assert.equal(sample.network, null);
    assert.equal(sample.disk?.read, null);
    assert.equal(sample.disk?.free, 100e9);
    assert.ok(sample.memory);
    assert.ok(sample.battery);
    assert.equal(sample.thermal, 'fair');
  });

  test('one not earlier is as if there were none', () => {
    const sample = activitySample(full(12_000, 1), full(12_000, 2));
    assert.equal(sample.span, 0);
    assert.equal(sample.cpu, null);
  });

  test('a Mac without reporting counters has no graphics or power, and nothing throws', () => {
    const sample = activitySample(
      { ...full(10_000, 1), report: null },
      { ...full(12_000, 2), report: null },
    );
    assert.equal(sample.gpu, null);
    assert.equal(sample.power, null);
    close(sample.cpu?.busy, 0.15);
  });

  test('a Mac where nothing could be read has nothing to show', () => {
    const sample = activitySample(counters(1000), counters(3000));
    assert.deepEqual(sample, {
      at: 3000,
      span: 2000,
      cpu: null,
      gpu: null,
      power: null,
      memory: null,
      battery: null,
      thermal: null,
      disk: null,
      network: null,
    });
  });

  test('a disk counter that went back tells nothing for the span', () => {
    const sample = activitySample(
      { ...full(10_000, 1), disk: { read: 9e9, written: 9e9 } },
      full(12_000, 1),
    );
    assert.equal(sample.disk?.read, null);
    assert.equal(sample.disk?.written, null);
  });
});

describe('the apps that used the most', () => {
  const safari = '/Applications/Safari.app/Contents/MacOS/Safari';
  const helper =
    '/Applications/Safari.app/Contents/XPCServices/WebContent.xpc/Contents/MacOS/WebContent';
  const editor = '/Applications/Editor.app/Contents/MacOS/Editor';
  const tool = '/usr/local/bin/tool';

  test('each app’s processes together, by processor, memory and energy', () => {
    const before = [
      process(1, safari, 0, 0, 0),
      process(2, helper, 0, 0, 0),
      process(3, editor, 0, 0, 0),
      process(4, tool, 0, 0, null),
    ];
    const after = [
      process(1, safari, 1e9, 500e6, 2e9),
      process(2, helper, 2e9, 1e9, 4e9),
      process(3, editor, 0.5e9, 2e9, 1e9),
      process(4, tool, 0.2e9, 10e6, null),
    ];
    const apps = topActivityApps(before, after, 2000);
    assert.deepEqual(
      apps.cpu.map((one) => [one.name, one.path, one.text]),
      [
        ['Safari', '/Applications/Safari.app', '150%'],
        ['Editor', '/Applications/Editor.app', '25%'],
        ['tool', null, '10%'],
      ],
    );
    close(apps.cpu[0]?.value, 1.5);
    assert.deepEqual(
      apps.memory.map((one) => [one.name, one.text]),
      [
        ['Editor', '2.0 GB'],
        ['Safari', '1.5 GB'],
        ['tool', '10 MB'],
      ],
    );
    // A program macOS keeps no energy for isn't listed for it.
    assert.deepEqual(
      apps.energy.map((one) => [one.name, one.text]),
      [
        ['Safari', '3.0 W'],
        ['Editor', '500 mW'],
      ],
    );
  });

  test('at most so many, and none that used nothing', () => {
    const before = Array.from({ length: 20 }, (_, n) =>
      process(n + 1, `/Applications/A${n}.app/Contents/MacOS/A`, 0, 0, 0),
    );
    const after = before.map((one, n) => ({
      ...one,
      cpuNs: n === 0 ? 0 : n * 1e6,
      memory: 1e6,
    }));
    const apps = topActivityApps(before, after, 1000, 5);
    assert.equal(apps.cpu.length, 5);
    assert.equal(apps.cpu[0]?.name, 'A19');
    assert.ok(!apps.cpu.some((one) => one.name === 'A0'));
    assert.equal(apps.energy.length, 0);
  });

  test('with no span, only memory is told', () => {
    const now = [process(1, safari, 1e9, 1e6, 1e9)];
    const apps = topActivityApps(now, now, 0);
    assert.deepEqual(apps.cpu, []);
    assert.deepEqual(apps.energy, []);
    assert.equal(apps.memory.length, 1);
  });

  test('an app’s bundle is the outermost one its program is in', () => {
    assert.equal(appPathOf({ path: helper }), '/Applications/Safari.app');
    assert.equal(
      appPathOf({ path: '/Users/someone/Apps/Tool.app/Contents/MacOS/Tool' }),
      '/Users/someone/Apps/Tool.app',
    );
    assert.equal(appPathOf({ path: tool }), null);
    assert.equal(appPathOf({ path: '' }), null);
    assert.equal(appPathOf({ path: 'Relative.app/Contents/MacOS/x' }), null);
    assert.equal(appPathOf({ path: '/.app/x' }), null);
  });

  test('words for watts and a core’s share', () => {
    assert.equal(watts(0.0123), '12 mW');
    assert.equal(watts(3.44), '3.4 W');
    assert.equal(watts(42.4), '42 W');
    assert.equal(watts(-1), '0 mW');
    assert.equal(coreShare(2.345), '235%');
    assert.equal(coreShare(-0.5), '0%');
  });
});

describe('the history’s pages', () => {
  const samples: ActivitySample[] = Array.from({ length: 1000 }, (_, n) => ({
    at: (n + 1) * 60_000,
    span: 60_000,
    cpu: null,
    gpu: null,
    power: null,
    memory: null,
    battery: null,
    thermal: null,
    disk: null,
    network: null,
  }));

  test('the oldest first, a page at a time, to the end', () => {
    const seen: number[] = [];
    let after: number | undefined;
    for (let pages = 0; pages < 10; pages++) {
      const page = historyPage(samples, after);
      seen.push(...page.samples.map((one) => one.at));
      if (page.next === null) break;
      after = page.next;
    }
    assert.deepEqual(
      seen,
      samples.map((one) => one.at),
    );
  });

  test('no page is longer than the most allowed', () => {
    assert.equal(historyPage(samples, undefined).samples.length, 360);
    assert.equal(historyPage(samples, undefined, 10_000).samples.length, 360);
    assert.equal(historyPage(samples, undefined, 0).samples.length, 1);
    assert.equal(HISTORY_PAGE_MAX, 360);
  });

  test('after the last, or with none kept, the page is empty', () => {
    assert.deepEqual(historyPage(samples, 1000 * 60_000), {
      samples: [],
      next: null,
    });
    assert.deepEqual(historyPage([], undefined), { samples: [], next: null });
  });

  test('a page that reaches the end says so', () => {
    const page = historyPage(samples, 990 * 60_000, 50);
    assert.equal(page.samples.length, 10);
    assert.equal(page.next, null);
  });

  test('a page well under the socket’s cap, with every part filled in', () => {
    const fat: ActivitySample = {
      at: 1_700_000_000_000,
      span: 60_000,
      cpu: { busy: 0.123456, user: 0.1, system: 0.023456 },
      gpu: 0.33333,
      power: { cpu: 1.2345, gpu: 0.5432, ane: 0.01, dram: 0.2, total: 1.9877 },
      memory: {
        total: 16e9,
        used: 9.87654e9,
        apps: 6e9,
        wired: 2e9,
        compressed: 1.87654e9,
        cached: 3e9,
        share: 0.617283,
      },
      battery: batteryState(power, {
        cycleCount: 300,
        designCapacity: 5000,
        maxCapacity: 4400,
        temperature: 3100,
      }),
      thermal: 'nominal',
      disk: {
        free: 123456789012,
        total: 494384795648,
        read: 1234567.89,
        written: 98765.4321,
      },
      network: { down: 1234567.891, up: 12345.678 },
    };
    const page = historyPage(
      Array.from({ length: 2000 }, (_, n) => ({ ...fat, at: fat.at + n })),
      undefined,
    );
    assert.ok(JSON.stringify(page).length < 512 * 1024);
  });
});
