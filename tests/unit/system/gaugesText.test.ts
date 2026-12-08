// SPDX-License-Identifier: GPL-3.0-or-later
// What the menu bar's gauges and their menus say: the numbers as words, the
// battery's time, and the top five apps for each measure.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  batteryLines,
  batteryTitle,
  bytes,
  gaugesOf,
  hoursMinutes,
  isGaugeId,
  memoryLines,
  networkTitle,
  percent,
  rate,
  topCpu,
  topEnergy,
  topMemory,
  topTraffic,
} from '../../../shared/system/gauges';
import type { AppUsage, PowerSource } from '../../../shared/system/readings';

const app = (name: string, more: Partial<AppUsage> = {}): AppUsage => ({
  name,
  cpuNs: 0,
  memory: 0,
  energyNj: null,
  ...more,
});

const power = (more: Partial<PowerSource>): PowerSource => ({
  onBattery: false,
  percent: 80,
  charging: false,
  charged: false,
  minutesLeft: -1,
  minutesToFull: -1,
  ...more,
});

describe('the gauges', () => {
  test('only gauges there are, each once, in their order', () => {
    assert.deepEqual(gaugesOf(['network', 'cpu', 'cpu', 'gpu']), [
      'cpu',
      'network',
    ]);
    assert.deepEqual(gaugesOf('cpu'), []);
    assert.equal(isGaugeId('battery'), true);
    assert.equal(isGaugeId('fan'), false);
  });
});

describe('numbers as words', () => {
  test('a share is a whole percentage, kept within 0 and 100', () => {
    assert.equal(percent(0.124), '12%');
    assert.equal(percent(0.996), '100%');
    assert.equal(percent(1.4), '100%');
    assert.equal(percent(-1), '0%');
  });

  test('bytes are said as Finder says them', () => {
    assert.equal(bytes(0), '0 bytes');
    assert.equal(bytes(1), '1 byte');
    assert.equal(bytes(812_000), '812 KB');
    assert.equal(bytes(1_234_000), '1.2 MB');
    assert.equal(bytes(16e9), '16 GB');
    assert.equal(bytes(999_999), '1.0 MB');
    assert.equal(bytes(9_960), '10 KB');
  });

  test('a speed under a kilobyte doesn’t flicker', () => {
    assert.equal(rate(0), '0 KB/s');
    assert.equal(rate(300), '0 KB/s');
    assert.equal(rate(700), '1 KB/s');
    assert.equal(rate(12_400), '12 KB/s');
    assert.equal(rate(1_200_000), '1.2 MB/s');
    assert.equal(rate(Number.NaN), '0 KB/s');
  });

  test('the network says what comes down, then what goes up', () => {
    assert.equal(networkTitle(1_200_000, 4_000), '↓ 1.2 MB/s ↑ 4.0 KB/s');
  });

  test('minutes are said as a clock', () => {
    assert.equal(hoursMinutes(135), '2:15');
    assert.equal(hoursMinutes(5), '0:05');
    assert.equal(hoursMinutes(-3), '0:00');
  });
});

describe('the battery', () => {
  test('on battery it says the time left', () => {
    assert.equal(
      batteryTitle(power({ onBattery: true, minutesLeft: 135 })),
      '2:15',
    );
  });

  test('while the time is worked out, and on power, it says the charge', () => {
    assert.equal(batteryTitle(power({ onBattery: true, percent: 64 })), '64%');
    assert.equal(batteryTitle(power({ percent: 97.6 })), '98%');
    assert.equal(batteryTitle(power({ percent: null })), '–');
  });

  test('its menu says the charge, the time and the source', () => {
    assert.deepEqual(
      batteryLines(power({ onBattery: true, minutesLeft: 90 })),
      ['80%, on battery', 'Time left: 1:30', 'Power source: Battery'],
    );
    assert.deepEqual(batteryLines(power({ onBattery: true })), [
      '80%, on battery',
      'Time left: working it out',
      'Power source: Battery',
    ]);
    assert.deepEqual(
      batteryLines(power({ charging: true, minutesToFull: 45 })),
      ['80%, charging', 'Time to full: 0:45', 'Power source: Power Adapter'],
    );
    assert.deepEqual(batteryLines(power({ charged: true, percent: 100 })), [
      '100%, charged',
      'Power source: Power Adapter',
    ]);
    assert.deepEqual(batteryLines(power({})), [
      '80%, not charging',
      'Power source: Power Adapter',
    ]);
  });
});

describe('memory', () => {
  test('its menu says what is used and of what', () => {
    assert.deepEqual(
      memoryLines({
        total: 16e9,
        used: 10.2e9,
        apps: 6.1e9,
        wired: 2e9,
        compressed: 2.1e9,
        cached: 3e9,
        share: 0.6375,
      }),
      [
        'Used: 10 GB of 16 GB',
        'App memory: 6.1 GB',
        'Wired: 2.0 GB',
        'Compressed: 2.1 GB',
        'Cached files: 3.0 GB',
      ],
    );
  });
});

describe('the top apps', () => {
  const apps = [
    app('Safari', { cpuNs: 0.46e9, memory: 1.2e9, energyNj: 400 }),
    app('Mail', { cpuNs: 0.1e9, memory: 300e6, energyNj: 100 }),
    app('Music', { cpuNs: 0, memory: 200e6, energyNj: 0 }),
    app('Xcode', { cpuNs: 2.4e9, memory: 3e9, energyNj: 1500 }),
    app('Notes', { cpuNs: 0.02e9, memory: 90e6, energyNj: 0 }),
    app('Maps', { cpuNs: 0.04e9, memory: 150e6, energyNj: 0 }),
    app('Finder', { cpuNs: 0.06e9, memory: 80e6, energyNj: 0 }),
  ];

  test('processor time is a share of one core, as Activity Monitor says', () => {
    assert.deepEqual(topCpu(apps, 2000), [
      { name: 'Xcode', value: '120%' },
      { name: 'Safari', value: '23%' },
      { name: 'Mail', value: '5%' },
      { name: 'Finder', value: '3%' },
      { name: 'Maps', value: '2%' },
    ]);
  });

  test('those that used none are left out, and no time tells nothing', () => {
    assert.deepEqual(topCpu([app('Idle')], 2000), []);
    assert.deepEqual(topCpu(apps, 0), []);
  });

  test('memory is what each holds now', () => {
    assert.deepEqual(
      topMemory(apps).map(({ name, value }) => `${name} ${value}`),
      [
        'Xcode 3.0 GB',
        'Safari 1.2 GB',
        'Mail 300 MB',
        'Music 200 MB',
        'Maps 150 MB',
      ],
    );
  });

  test('energy is each one’s share of what all used', () => {
    assert.deepEqual(topEnergy(apps), [
      { name: 'Xcode', value: '75%' },
      { name: 'Safari', value: '20%' },
      { name: 'Mail', value: '5%' },
    ]);
  });

  test('where macOS keeps no energy, processor time stands in', () => {
    const noEnergy = [app('A', { cpuNs: 3 }), app('B', { cpuNs: 1 })];
    assert.deepEqual(topEnergy(noEnergy), [
      { name: 'A', value: '75%' },
      { name: 'B', value: '25%' },
    ]);
    assert.deepEqual(topEnergy([app('A')]), []);
  });

  test('ties go by name, so the menu stays still', () => {
    const tied = [app('B', { memory: 5 }), app('A', { memory: 5 })];
    assert.deepEqual(
      topMemory(tied).map(({ name }) => name),
      ['A', 'B'],
    );
  });

  test('the network adds up an app’s processes, both ways', () => {
    assert.deepEqual(
      topTraffic([
        { name: 'Safari', down: 1_000_000, up: 2_000 },
        { name: 'Mail', down: 5_000, up: 0 },
        { name: 'Safari', down: 200_000, up: 2_000 },
        { name: 'Quiet', down: 0, up: 0 },
      ]),
      [
        { name: 'Safari', value: '↓ 1.2 MB/s ↑ 4.0 KB/s' },
        { name: 'Mail', value: '↓ 5.0 KB/s ↑ 0 KB/s' },
      ],
    );
  });
});
