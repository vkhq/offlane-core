// SPDX-License-Identifier: GPL-3.0-or-later
// Mac Details: macOS's version from fixed SystemVersion.plist text, the
// Mac's details from fixed system_profiler text with none of its other ids
// kept, and rows that copy what is known at once and run system_profiler
// only once their own row is run. The runner is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type PhraseMatch,
  readPhrase,
} from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import {
  memoryText,
  readHardware,
  readSystemVersion,
} from '../../../shared/system/macDetails';
import { CARDS } from '../../../src/launcher/system/cards';
import { macDetailsFeature } from '../../../src/launcher/system/macDetails';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { Views } from '../../../src/launcher/views';

const PLIST = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>BuildID</key>
	<string>0A1B2C3D</string>
	<key>ProductBuildVersion</key>
	<string>26A123</string>
	<key>ProductCopyright</key>
	<string>1983-2026 Apple Inc.</string>
	<key>ProductName</key>
	<string>macOS</string>
	<key>ProductVersion</key>
	<string>27.0.1</string>
</dict>
</plist>`;

const HARDWARE = JSON.stringify({
  SPHardwareDataType: [
    {
      _name: 'hardware_overview',
      activation_lock_status: 'activation_lock_disabled',
      boot_rom_version: '11881.1.1',
      chip_type: 'Apple M1 Pro',
      machine_model: 'MacBookPro18,3',
      machine_name: 'MacBook Pro',
      model_number: 'Z15G000DLB/A',
      number_processors: 'proc 10:8:2',
      physical_memory: '16 GB',
      platform_UUID: '00000000-1111-2222-3333-444444444444',
      provisioning_UDID: '00008000-000000000000001E',
      serial_number: 'C02XYZ123ABC',
    },
  ],
});

const read = (text: string): PhraseMatch => {
  const match = readPhrase(CARDS, text, 'en-GB');
  assert.ok(match, text);
  return match;
};

describe('reading them', () => {
  test('macOS’s version and build', () => {
    assert.deepEqual(readSystemVersion(PLIST), {
      version: '27.0.1',
      build: '26A123',
    });
    assert.equal(readSystemVersion('<plist></plist>'), null);
  });

  test('the Mac’s details, and none of its other ids', () => {
    const lines = readHardware(HARDWARE);
    assert.deepEqual(lines, [
      { label: 'Model', value: 'MacBook Pro' },
      { label: 'Model Identifier', value: 'MacBookPro18,3' },
      { label: 'Model Number', value: 'Z15G000DLB/A' },
      { label: 'Chip', value: 'Apple M1 Pro' },
      { label: 'Memory', value: '16 GB' },
      { label: 'Serial Number', value: 'C02XYZ123ABC' },
    ]);
    assert.ok(!JSON.stringify(lines).includes('4444'));
    assert.deepEqual(readHardware('nope'), []);
    assert.deepEqual(readHardware('{"SPHardwareDataType":[]}'), []);
  });

  test('memory as it is sold', () => {
    assert.equal(memoryText(16 * 1024 ** 3), '16 GB');
    assert.equal(memoryText(512 * 1024 ** 2), '512 MB');
  });
});

function setup(answer = HARDWARE) {
  const ran: string[] = [];
  const copied: string[] = [];
  const feature = macDetailsFeature({
    system: () => ({ version: '27.0.1', build: '26A123' }),
    chip: () => 'Apple M1 Pro',
    memory: () => 16 * 1024 ** 3,
    run: async (file, args, limits) => {
      assert.ok(limits.timeoutMs > 0 && limits.maxBytes > 0);
      ran.push([file, ...args].join(' '));
      return { stdout: answer, code: 0 };
    },
    views: new Views(() => {}),
    copy: (text): RunResult => {
      copied.push(text);
      return { kind: 'done', hide: true };
    },
  });
  return { feature, ran, copied };
}

const run = (action: PhraseRun['action']) => ({ action }) as PhraseRun;

describe('the rows', () => {
  test('what is known at once, each copied; nothing run to make them', async () => {
    const one = setup();
    const rows = one.feature.rows(read('macos version'));
    assert.deepEqual(
      rows.map(({ title, subtitle, actions }) => [
        title,
        subtitle,
        actions.join(),
      ]),
      [
        ['macOS 27.0.1', 'Build 26A123', 'copy-result'],
        ['Apple M1 Pro', 'Chip', 'copy-result'],
        ['16 GB', 'Memory', 'copy-result'],
        ['All Details…', 'Its model and serial number too', 'run'],
      ],
    );
    assert.equal(rows[0].command, 'sw_vers');
    assert.deepEqual(one.ran, []);
    await one.feature.run(run('copy-result'), read('macos version'), rows[0]);
    assert.deepEqual(one.copied, ['macOS 27.0.1']);
    assert.deepEqual(one.ran, []);
  });

  test('all of it once its row is run, first where it is asked for', async () => {
    const one = setup();
    const match = read('serial number');
    const [all] = one.feature.rows(match);
    assert.equal(all.title, 'All Details…');
    const shown = await one.feature.run(run('run'), match, all);
    assert.deepEqual(one.ran, [
      '/usr/sbin/system_profiler SPHardwareDataType -json',
    ]);
    assert.ok(shown.kind === 'push' && shown.view.type === 'detail');
    assert.deepEqual(shown.view.metadata?.at(-1), {
      label: 'macOS',
      value: '27.0.1 (26A123)',
    });
    assert.ok(
      shown.view.metadata?.some(({ value }) => value === 'C02XYZ123ABC'),
    );
  });

  test('said plainly where it can’t be read', async () => {
    const one = setup('');
    const [all] = one.feature.rows(read('mac info'));
    assert.deepEqual(await one.feature.run(run('run'), read('mac info'), all), {
      kind: 'done',
      hide: false,
      toast: 'The Mac’s details couldn’t be read',
    });
  });
});
