// SPDX-License-Identifier: GPL-3.0-or-later
// Answer rows: My IP Address, Disk Space, Uptime, Battery and New UUID.
// What each phrase is read as; what each value says; that nothing is run or
// asked for as the person types, the public address and the battery's
// health only once their rows are run; and that ↵ copies what was shown.
// Every reading is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkRunRequest } from '../../../shared/launcher/commands';
import {
  type PhraseMatch,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import {
  batteryAnswer,
  diskAnswer,
  healthLines,
  readBatteryHealth,
  uptimeText,
} from '../../../shared/system/answers';
import type { PowerSource } from '../../../shared/system/readings';
import { batteryFeature } from '../../../src/launcher/system/battery';
import { CARDS } from '../../../src/launcher/system/cards';
import { diskSpaceFeature } from '../../../src/launcher/system/diskSpace';
import { myIpFeature } from '../../../src/launcher/system/myIp';
import type {
  PhraseFeature,
  PhraseRun,
} from '../../../src/launcher/system/phrases';
import { uptimeFeature } from '../../../src/launcher/system/uptime';
import { uuidFeature } from '../../../src/launcher/system/uuid';
import { Views } from '../../../src/launcher/views';

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

const run = (action: PhraseRun['action'] = 'copy-result') =>
  ({ action }) as PhraseRun;

/** A copy, as the core's is: the panel goes. */
function copier() {
  const copied: string[] = [];
  const copy = (text: string): RunResult => {
    copied.push(text);
    return { kind: 'done', hide: true };
  };
  return { copied, copy };
}

describe('the phrases', () => {
  test('each is read as its card', () => {
    const named: [string, string][] = [
      ['my ip', 'my-ip'],
      ['IP', 'my-ip'],
      ['what’s my ip', 'my-ip'],
      ['whats my ip address', 'my-ip'],
      ['public ip', 'my-ip'],
      ['ifconfig', 'my-ip'],
      ['disk space', 'disk-space'],
      ['free space', 'disk-space'],
      ['storage', 'disk-space'],
      ['df -h', 'disk-space'],
      ['uptime', 'uptime'],
      ['how long has my mac been on', 'uptime'],
      ['battery', 'battery'],
      ['battery health', 'battery'],
      ['pmset -g batt', 'battery'],
      ['uuid', 'uuid'],
      ['uuidgen', 'uuid'],
      ['new guid', 'uuid'],
    ];
    for (const [text, card] of named) assert.equal(read(text).card, card, text);
  });

  test('nothing near them is', () => {
    for (const text of [
      'ip 192.168.1.1',
      'disk',
      'disk tidy',
      'battery 50',
      'uuid 5',
      'up',
      'zip',
    ]) {
      assert.equal(readPhrase(CARDS, text), null, text);
    }
  });
});

describe('what each says', () => {
  test('uptime', () => {
    assert.equal(uptimeText(30), 'Up 0 minutes');
    assert.equal(uptimeText(61), 'Up 1 minute');
    assert.equal(uptimeText(3 * 3600 + 12 * 60), 'Up 3 hours 12 minutes');
    assert.equal(uptimeText(3600), 'Up 1 hour');
    assert.equal(uptimeText(86_400 + 3 * 3600), 'Up 1 day 3 hours');
    assert.equal(uptimeText(2 * 86_400), 'Up 2 days');
    assert.equal(uptimeText(46 * 86_400 + 500), 'Up 46 days');
  });

  test('disk space', () => {
    assert.deepEqual(diskAnswer(245e9, 994e9), {
      title: '245 GB free',
      subtitle: 'Of 994 GB on the startup disk, 75% used',
    });
    assert.equal(diskAnswer(0, 0).title, '0 bytes free');
  });

  test('the battery', () => {
    const power = (more: Partial<PowerSource>): PowerSource => ({
      onBattery: false,
      percent: 82,
      charging: false,
      charged: false,
      minutesLeft: -1,
      minutesToFull: -1,
      ...more,
    });
    assert.deepEqual(
      batteryAnswer(power({ onBattery: true, minutesLeft: 192 })),
      {
        title: '82%',
        subtitle: 'On battery, 3:12 left',
      },
    );
    assert.equal(
      batteryAnswer(power({ onBattery: true })).subtitle,
      'On battery, working out the time left',
    );
    assert.equal(
      batteryAnswer(power({ charging: true, minutesToFull: 45 })).subtitle,
      'Charging, full in 0:45',
    );
    assert.equal(
      batteryAnswer(power({ charged: true, percent: 100 })).subtitle,
      'Charged, on the power adapter',
    );
    assert.equal(
      batteryAnswer(power({})).subtitle,
      'On the power adapter, not charging',
    );
    assert.equal(batteryAnswer(power({ percent: null })).title, 'Battery');
  });

  test('the battery’s health, from system_profiler', () => {
    const text = JSON.stringify({
      SPPowerDataType: [
        {
          _name: 'spbattery_information',
          sppower_battery_health_info: {
            sppower_battery_cycle_count: 123,
            sppower_battery_health: 'Good',
            sppower_battery_health_maximum_capacity: '89%',
          },
        },
        { _name: 'sppower_ac_charger_information' },
      ],
    });
    const health = readBatteryHealth(text);
    assert.deepEqual(health, {
      condition: 'Good',
      maximum: '89%',
      cycles: 123,
    });
    assert.ok(health);
    assert.deepEqual(healthLines(health), [
      { label: 'Condition', value: 'Good' },
      { label: 'Maximum Capacity', value: '89%' },
      { label: 'Cycle Count', value: '123' },
    ]);
    // A Mac without a battery, and text that isn't system_profiler's.
    assert.equal(readBatteryHealth('{"SPPowerDataType":[{}]}'), null);
    assert.equal(readBatteryHealth('not json'), null);
    // Odd values aren't shown.
    assert.deepEqual(
      readBatteryHealth(
        JSON.stringify({
          SPPowerDataType: [
            {
              sppower_battery_health_info: {
                sppower_battery_cycle_count: -4,
                sppower_battery_health: '<b>x</b>',
              },
            },
          ],
        }),
      ),
      { condition: null, maximum: null, cycles: null },
    );
  });
});

/** The rows a feature makes for a phrase, and that each is an answer row
 *  any face can show: a title, and ↵. */
function rowsFor(feature: PhraseFeature, text: string): LauncherItem[] {
  const rows = feature.rows(read(text));
  for (const row of rows) {
    assert.equal(row.source, 'phrase');
    assert.ok(row.title.length > 0 && row.actions.length > 0);
    assert.ok(
      checkRunRequest(
        { itemId: row.id, action: row.actions[0], query: text },
        new Set(),
        new Set([row.id]),
      ),
      `${row.id} ${row.actions[0]}`,
    );
  }
  return rows;
}

describe('the rows', () => {
  test('My IP: the local addresses at once; the public one only once run', async () => {
    const { copied, copy } = copier();
    let asked = 0;
    const staying: string[] = [];
    const feature = myIpFeature({
      local: () => ['192.168.1.21'],
      publicAddress: async () => {
        asked += 1;
        return '203.0.113.7';
      },
      copy,
      copyStaying: (text) => staying.push(text),
    });
    const rows = rowsFor(feature, 'my ip');
    assert.deepEqual(
      rows.map(({ title, command }) => [title, command]),
      [
        ['192.168.1.21', 'ipconfig getifaddr en0'],
        ['Public IP Address', 'curl https://api.ipify.org'],
      ],
    );
    assert.equal(rowsFor(feature, 'public ip')[0].title, 'Public IP Address');
    assert.equal(asked, 0);
    assert.deepEqual(await feature.run(run(), read('my ip'), rows[0]), {
      kind: 'done',
      hide: true,
    });
    assert.deepEqual(copied, ['192.168.1.21']);
    assert.equal(asked, 0);
    const said = await feature.run(run(), read('my ip'), rows[1]);
    assert.equal(asked, 1);
    assert.deepEqual(staying, ['203.0.113.7']);
    assert.ok(said.kind === 'done' && said.toast?.includes('203.0.113.7'));
  });

  test('My IP: no public row where it may not be asked; said if not found', async () => {
    const { copy } = copier();
    const quiet = myIpFeature({ local: () => [], copy, copyStaying: () => {} });
    assert.deepEqual(quiet.rows(read('my ip')), []);
    const offline = myIpFeature({
      local: () => [],
      publicAddress: async () => null,
      copy,
      copyStaying: () => assert.fail('nothing to copy'),
    });
    const [row] = offline.rows(read('my ip'));
    const said = await offline.run(run(), read('my ip'), row);
    assert.ok(said.kind === 'done' && !said.hide && said.toast);
  });

  test('Disk Space: ↵ opens Disk Tidy, and it can be copied', async () => {
    const { copied, copy } = copier();
    let opened = 0;
    const feature = diskSpaceFeature({
      read: () => ({ free: 245e9, total: 994e9 }),
      openTidy: async () => {
        opened += 1;
        return { kind: 'done', hide: true };
      },
      copy,
    });
    const [row] = rowsFor(feature, 'disk space');
    assert.equal(row.title, '245 GB free');
    assert.equal(row.command, 'df -h');
    assert.deepEqual(row.actions, ['run', 'copy-result']);
    await feature.run(run('run'), read('disk space'), row);
    assert.equal(opened, 1);
    await feature.run(run('copy-result'), read('disk space'), row);
    assert.deepEqual(copied, ['245 GB free']);
    const unread = diskSpaceFeature({
      read: () => null,
      openTidy: async () => ({ kind: 'done', hide: true }),
      copy,
    });
    assert.deepEqual(unread.rows(read('df')), []);
  });

  test('Uptime: how long, and since when', async () => {
    const { copied, copy } = copier();
    const now = Date.UTC(2026, 11, 13, 12, 0);
    const feature = uptimeFeature({
      seconds: () => 46 * 86_400,
      copy,
      now: () => now,
      timeZone: () => 'UTC',
      locale: () => 'en-GB',
    });
    const [row] = rowsFor(feature, 'uptime');
    assert.equal(row.title, 'Up 46 days');
    assert.equal(row.subtitle, 'Since Wed 28 Oct, 12:00');
    await feature.run(run(), read('uptime'), row);
    assert.deepEqual(copied, ['Up 46 days']);
  });

  test('Battery: the charge at once; its health only once run', async () => {
    const { copied, copy } = copier();
    let reads = 0;
    const views = new Views(() => {});
    const feature = batteryFeature({
      power: () => ({
        onBattery: true,
        percent: 82,
        charging: false,
        charged: false,
        minutesLeft: 192,
        minutesToFull: -1,
      }),
      health: async () => {
        reads += 1;
        return { condition: 'Good', maximum: '89%', cycles: 123 };
      },
      copy,
      views,
    });
    const rows = rowsFor(feature, 'battery');
    assert.deepEqual(
      rows.map(({ title }) => title),
      ['82%', 'Battery Health'],
    );
    assert.equal(rows[1].command, 'system_profiler SPPowerDataType -json');
    assert.equal(rowsFor(feature, 'battery health')[0].title, 'Battery Health');
    assert.equal(reads, 0);
    await feature.run(run(), read('battery'), rows[0]);
    assert.deepEqual(copied, ['82%']);
    const shown = await feature.run(run('run'), read('battery'), rows[1]);
    assert.equal(reads, 1);
    assert.ok(shown.kind === 'push' && shown.view.type === 'detail');
    assert.deepEqual(shown.view.metadata?.at(-1), {
      label: 'Cycle Count',
      value: '123',
    });
    // No battery: no rows.
    const desktop = batteryFeature({
      power: () => null,
      health: async () => null,
      copy,
      views,
    });
    assert.deepEqual(desktop.rows(read('battery')), []);
  });

  test('New UUID: ↵ copies the one shown, then a new one is made', async () => {
    const { copied, copy } = copier();
    let made = 0;
    const feature = uuidFeature({
      make: () => `0000000${(made += 1)}-aaaa-4bbb-8ccc-dddddddddddd`,
      copy,
    });
    const [row] = rowsFor(feature, 'uuid');
    assert.equal(row.title, '00000001-AAAA-4BBB-8CCC-DDDDDDDDDDDD');
    // Typing goes on: the same one.
    const [again] = feature.rows(read('new uuid'));
    assert.equal(again.title, row.title);
    await feature.run(run(), read('uuid'), again);
    assert.deepEqual(copied, [row.title]);
    assert.notEqual(feature.rows(read('uuid'))[0].title, row.title);
  });
});
