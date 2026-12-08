// SPDX-License-Identifier: GPL-3.0-or-later
// System Alerts: each is said once as its condition starts, never again
// while it still holds, and again only after it has cleared by a margin.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type AlertId,
  type AlertMemory,
  type AlertReading,
  alertNote,
  checkAlerts,
  DEFAULT_ALERTS,
  NO_ALERTS,
  readAlertSettings,
} from '../../../shared/system/alerts';
import { bytes } from '../../../shared/system/gauges';

const MIN = 60_000;

/** Feeds readings in turn: what was said at each. */
function run(
  readings: AlertReading[],
  on = DEFAULT_ALERTS,
  start: AlertMemory = NO_ALERTS,
): { said: AlertId[][]; memory: AlertMemory } {
  let memory = start;
  const said: AlertId[][] = [];
  for (const reading of readings) {
    const result = checkAlerts(memory, reading, on);
    memory = result.memory;
    said.push(result.say);
  }
  return { said, memory };
}

const disk = (at: number, gb: number): AlertReading => ({
  at,
  diskFree: gb * 1e9,
});
const battery = (
  at: number,
  percent: number | null,
  onBattery = true,
): AlertReading => ({ at, battery: { percent, onBattery } });
const cpu = (at: number, busy: number): AlertReading => ({ at, cpuBusy: busy });

describe('the disk', () => {
  test('under 10 GB is said once, however long it stays so', () => {
    const { said } = run([disk(0, 50), disk(1, 9.5), disk(2, 9), disk(3, 8)]);
    assert.deepEqual(said, [[], ['disk'], [], []]);
  });

  test('back over 10 GB but under 12 says nothing new when it drops again', () => {
    const { said } = run([disk(0, 9), disk(1, 11), disk(2, 9.9)]);
    assert.deepEqual(said, [['disk'], [], []]);
  });

  test('cleared at 12 GB, it is said again the next time', () => {
    const { said } = run([disk(0, 9), disk(1, 12), disk(2, 9.9)]);
    assert.deepEqual(said, [['disk'], [], ['disk']]);
  });

  test('a reading without the disk changes nothing', () => {
    const { said, memory } = run([disk(0, 9), { at: 1 }, disk(2, 9)]);
    assert.deepEqual(said, [['disk'], [], []]);
    assert.deepEqual(memory.said, ['disk']);
  });
});

describe('the battery', () => {
  test('under 15% while unplugged is said once', () => {
    const { said } = run([
      battery(0, 30),
      battery(1, 14),
      battery(2, 12),
      battery(3, 9),
    ]);
    assert.deepEqual(said, [[], ['battery'], [], []]);
  });

  test('plugged in, a low battery says nothing', () => {
    const { said } = run([battery(0, 5, false), battery(1, 4, false)]);
    assert.deepEqual(said, [[], []]);
  });

  test('plugging in clears it, so unplugged low again says it again', () => {
    const { said } = run([
      battery(0, 10),
      battery(1, 11, false),
      battery(2, 11),
    ]);
    assert.deepEqual(said, [['battery'], [], ['battery']]);
  });

  test('rising to between 15% and 20% doesn’t clear it', () => {
    const { said } = run([battery(0, 14), battery(1, 17), battery(2, 14)]);
    assert.deepEqual(said, [['battery'], [], []]);
  });

  test('a Mac without one has nothing to say', () => {
    const { said } = run([{ at: 0, battery: null }]);
    assert.deepEqual(said, [[]]);
  });

  test('a charge that can’t be read changes nothing', () => {
    const { said, memory } = run([battery(0, 10), battery(1, null)]);
    assert.deepEqual(said, [['battery'], []]);
    assert.deepEqual(memory.said, ['battery']);
  });
});

describe('the CPU', () => {
  test('over 90% for two minutes is said, once', () => {
    const readings = [0, 30, 60, 90, 120, 150, 180, 210].map((s) =>
      cpu(s * 1000, 0.95),
    );
    const { said } = run(readings);
    // Busy from the first reading on: two minutes are up at 120 s.
    assert.deepEqual(said, [[], [], [], [], ['cpu'], [], [], []]);
  });

  test('busy for less than two minutes says nothing', () => {
    const { said } = run([
      cpu(0, 0.1),
      cpu(30_000, 0.95),
      cpu(60_000, 0.95),
      cpu(90_000, 0.95),
      cpu(120_000, 0.5),
      cpu(150_000, 0.95),
    ]);
    assert.ok(said.every((one) => one.length === 0));
  });

  test('a dip under 90% starts the two minutes again', () => {
    const { said } = run([
      cpu(0, 0.95),
      cpu(MIN, 0.95),
      cpu(1.5 * MIN, 0.85),
      cpu(2 * MIN, 0.95),
      cpu(3 * MIN, 0.95),
      cpu(4 * MIN, 0.95),
    ]);
    assert.deepEqual(said, [[], [], [], [], [], ['cpu']]);
  });

  test('said, it is said again only after it falls under 75%', () => {
    const busy = (from: number) =>
      [0, 1, 2, 3].map((m) => cpu((from + m) * MIN, 0.95));
    const { said } = run([
      ...busy(0),
      cpu(4 * MIN, 0.8),
      ...busy(5),
      cpu(9 * MIN, 0.5),
      ...busy(10),
    ]);
    assert.deepEqual(said.flat(), ['cpu', 'cpu']);
    // The first at two minutes; nothing after the dip to 80%; the second
    // two minutes after the busy minute that followed the fall to 50%,
    // as each reading tells of the minute before it.
    assert.deepEqual(said[2], ['cpu']);
    assert.deepEqual(said[11], ['cpu']);
  });

  test('a first reading with nothing to tell from starts the clock', () => {
    const { said } = run([
      { at: 0, cpuBusy: null },
      cpu(MIN, 0.95),
      cpu(2 * MIN, 0.95),
    ]);
    // The busy minute the second reading tells of began at the first.
    assert.deepEqual(said, [[], [], ['cpu']]);
  });

  test('a gap in readings, as the Mac slept, starts the stretch again', () => {
    const { said } = run([
      cpu(0, 0.95),
      cpu(MIN, 0.95),
      cpu(30 * MIN, 0.95),
      cpu(31 * MIN, 0.95),
      cpu(32 * MIN, 0.95),
    ]);
    assert.deepEqual(said, [[], [], [], [], ['cpu']]);
  });
});

describe('turning alerts off', () => {
  test('an alert turned off says nothing', () => {
    const { said } = run([disk(0, 1), battery(1, 1)], {
      ...DEFAULT_ALERTS,
      disk: false,
      battery: false,
    });
    assert.deepEqual(said, [[], []]);
  });

  test('turned off and on, one that still holds is said again', () => {
    const first = run([disk(0, 5)]);
    const off = run(
      [disk(1, 5)],
      { ...DEFAULT_ALERTS, disk: false },
      first.memory,
    );
    assert.deepEqual(off.memory.said, []);
    const back = run([disk(2, 5)], DEFAULT_ALERTS, off.memory);
    assert.deepEqual(back.said, [['disk']]);
  });

  test('settings that aren’t on or off are as they start', () => {
    assert.deepEqual(readAlertSettings(null), DEFAULT_ALERTS);
    assert.deepEqual(readAlertSettings({ disk: false, cpu: 'no', fan: true }), {
      disk: false,
      battery: true,
      cpu: true,
    });
  });
});

describe('what is said', () => {
  test('each alert has a title and a plain sentence', () => {
    assert.deepEqual(alertNote('disk', disk(0, 8.24), bytes), {
      title: 'Disk Almost Full',
      body: 'Only 8.2 GB is free on your startup disk.',
    });
    assert.deepEqual(alertNote('battery', battery(0, 12.4), bytes), {
      title: 'Battery Low',
      body: '12% left. Plug in your Mac soon.',
    });
    assert.equal(alertNote('cpu', cpu(0, 1), bytes).title, 'CPU Busy');
  });
});
