// SPDX-License-Identifier: GPL-3.0-or-later
// The maths that turns two of the Mac's counter readings into use, on
// fixture counters: the processor, memory, the network and each app.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  appOf,
  appUsage,
  counterStep,
  countsInterface,
  cpuUse,
  type InterfaceCounts,
  memoryUse,
  networkStep,
  type ProcessUsage,
} from '../../../shared/system/readings';

const iface = (
  name: string,
  received: number,
  sent: number,
  more: Partial<InterfaceCounts> = {},
): InterfaceCounts => ({
  name,
  up: true,
  loopback: false,
  received,
  sent,
  ...more,
});

const proc = (
  pid: number,
  path: string,
  cpuNs: number,
  more: Partial<ProcessUsage> = {},
): ProcessUsage => ({
  pid,
  name: path.split('/').at(-1) ?? '',
  path,
  cpuNs,
  memory: 0,
  energyNj: null,
  ...more,
});

describe('counters', () => {
  test('a step is how far a counter went', () => {
    assert.equal(counterStep(100, 350), 250);
    assert.equal(counterStep(7, 7), 0);
  });

  test('a 32-bit counter that went round counts what it went past', () => {
    assert.equal(counterStep(2 ** 32 - 10, 5), 15);
  });

  test('nonsense counts as nothing', () => {
    assert.equal(counterStep(Number.NaN, 5), 0);
    assert.equal(counterStep(5, Number.POSITIVE_INFINITY), 0);
    assert.equal(counterStep(2 ** 40, 5), 0);
  });
});

describe('the processor', () => {
  test('its use is the busy ticks of all those that passed', () => {
    const use = cpuUse(
      { user: 1000, system: 500, idle: 8000, nice: 0 },
      { user: 1060, system: 520, idle: 8120, nice: 0 },
    );
    assert.ok(use);
    assert.equal(use.busy, 0.4);
    assert.equal(use.user, 0.3);
    assert.equal(use.system, 0.1);
    assert.equal(use.idle, 0.6);
  });

  test('low-priority work counts as the user’s', () => {
    const use = cpuUse(
      { user: 0, system: 0, idle: 0, nice: 0 },
      { user: 10, system: 0, idle: 80, nice: 10 },
    );
    assert.equal(use?.user, 0.2);
    assert.equal(use?.busy, 0.2);
  });

  test('no ticks between the readings tells nothing', () => {
    const ticks = { user: 1, system: 1, idle: 1, nice: 1 };
    assert.equal(cpuUse(ticks, { ...ticks }), null);
  });

  test('ticks that went round still count', () => {
    const use = cpuUse(
      { user: 2 ** 32 - 50, system: 0, idle: 0, nice: 0 },
      { user: 50, system: 0, idle: 100, nice: 0 },
    );
    assert.equal(use?.busy, 0.5);
  });
});

describe('memory', () => {
  const counts = {
    total: 16e9,
    pageSize: 16384,
    free: 10_000,
    internal: 400_000,
    purgeable: 20_000,
    external: 150_000,
    wired: 100_000,
    compressed: 50_000,
  };

  test('used is apps, wired and compressed, as Activity Monitor counts', () => {
    const use = memoryUse(counts);
    assert.ok(use);
    assert.equal(use.apps, 380_000 * 16384);
    assert.equal(use.wired, 100_000 * 16384);
    assert.equal(use.compressed, 50_000 * 16384);
    assert.equal(use.used, 530_000 * 16384);
    assert.equal(use.cached, 170_000 * 16384);
    assert.equal(use.share, (530_000 * 16384) / 16e9);
  });

  test('used is never more than there is', () => {
    const use = memoryUse({ ...counts, total: 1e9 });
    assert.equal(use?.used, 1e9);
    assert.equal(use?.share, 1);
  });

  test('no total or page size tells nothing', () => {
    assert.equal(memoryUse({ ...counts, total: 0 }), null);
    assert.equal(memoryUse({ ...counts, pageSize: 0 }), null);
  });
});

describe('the network', () => {
  test('only real interfaces that are up count', () => {
    assert.equal(countsInterface(iface('en0', 0, 0)), true);
    assert.equal(countsInterface(iface('awdl0', 0, 0)), true);
    assert.equal(
      countsInterface(iface('lo0', 0, 0, { loopback: true })),
      false,
    );
    assert.equal(countsInterface(iface('utun3', 0, 0)), false);
    assert.equal(countsInterface(iface('bridge100', 0, 0)), false);
    assert.equal(countsInterface(iface('en1', 0, 0, { up: false })), false);
  });

  test('the bytes each way are added over the interfaces', () => {
    const step = networkStep(
      [iface('en0', 1000, 200), iface('en5', 0, 0), iface('utun0', 0, 0)],
      [
        iface('en0', 4000, 700),
        iface('en5', 100, 10),
        iface('utun0', 9e6, 9e6),
      ],
    );
    assert.deepEqual(step, { received: 3100, sent: 510 });
  });

  test('an interface that came or went between the readings is left out', () => {
    const step = networkStep(
      [iface('en0', 0, 0), iface('en7', 50, 50)],
      [iface('en0', 10, 20), iface('en8', 5e6, 5e6)],
    );
    assert.deepEqual(step, { received: 10, sent: 20 });
  });

  test('a counter that went round counts across the top', () => {
    const step = networkStep(
      [iface('en0', 2 ** 32 - 100, 0)],
      [iface('en0', 900, 0)],
    );
    assert.equal(step.received, 1000);
  });
});

describe('apps', () => {
  test('a process belongs to the outermost app it is in', () => {
    assert.equal(
      appOf(proc(1, '/Applications/Safari.app/Contents/MacOS/Safari', 0)),
      'Safari',
    );
    assert.equal(
      appOf(
        proc(
          2,
          '/Applications/Some Browser.app/Contents/Frameworks/Some Browser Framework.framework/Helpers/Some Browser Helper (Renderer).app/Contents/MacOS/Some Browser Helper (Renderer)',
          0,
        ),
      ),
      'Some Browser',
    );
  });

  test('one outside an app goes by its name', () => {
    assert.equal(appOf(proc(3, '/usr/libexec/trustd', 0)), 'trustd');
    assert.equal(appOf({ name: '', path: '' }), 'Unknown');
  });

  test('an app’s processes are added up between readings', () => {
    const safari = '/Applications/Safari.app/Contents/MacOS/Safari';
    const helper =
      '/Applications/Safari.app/Contents/XPCServices/Helper.xpc/Contents/MacOS/Helper';
    const apps = appUsage(
      [proc(10, safari, 1e9, { memory: 5 }), proc(11, helper, 2e9)],
      [
        proc(10, safari, 1.5e9, { memory: 100 }),
        proc(11, helper, 2.25e9, { memory: 50 }),
      ],
    );
    assert.deepEqual(apps, [
      { name: 'Safari', cpuNs: 0.75e9, memory: 150, energyNj: null },
    ]);
  });

  test('a new process counts from nothing', () => {
    const [app] = appUsage([], [proc(20, '/usr/bin/tool', 3e8)]);
    assert.equal(app.cpuNs, 3e8);
  });

  test('a pid used again by another program counts from nothing', () => {
    const [app] = appUsage(
      [proc(30, '/usr/bin/old', 9e9)],
      [proc(30, '/usr/bin/new', 1e8)],
    );
    assert.equal(app.name, 'new');
    assert.equal(app.cpuNs, 1e8);
  });

  test('energy is told where macOS keeps it', () => {
    const tool = '/usr/bin/tool';
    const [app] = appUsage(
      [proc(40, tool, 0, { energyNj: 1000 })],
      [proc(40, tool, 0, { energyNj: 4000 })],
    );
    assert.equal(app.energyNj, 3000);
  });
});
