// SPDX-License-Identifier: GPL-3.0-or-later
// Security Check: what each program printed, read from fixed texts; the
// sentence above the rows, which names only what was read; and the list,
// whose rows only ever open a setting. Every program is a fake.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { RunResult } from '../../../shared/launcher/types';
import type { ListView } from '../../../shared/launcher/views';
import {
  readFileVault,
  readFirewall,
  readGatekeeper,
  readSip,
  SECURITY_CHECKS,
  securitySaid,
} from '../../../shared/system/security';
import { SecurityCheckList } from '../../../src/launcher/features/securityCheck';
import { CARDS } from '../../../src/launcher/system/cards';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { Views } from '../../../src/launcher/views';

describe('reading each program', () => {
  test('FileVault', () => {
    assert.equal(readFileVault('FileVault is On.\n'), 'on');
    assert.equal(readFileVault('FileVault is Off.\n'), 'off');
    assert.equal(
      readFileVault(
        'FileVault is On.\nEncryption in progress: Percent completed = 23.4\n',
      ),
      'on',
    );
    assert.equal(
      readFileVault('FileVault is On.\nDecryption in progress: 10\n'),
      'off',
    );
    assert.equal(readFileVault(''), 'unknown');
  });

  test('the firewall', () => {
    assert.equal(readFirewall('Firewall is enabled. (State = 1)\n'), 'on');
    assert.equal(readFirewall('Firewall is blocking all. (State = 2)\n'), 'on');
    assert.equal(readFirewall('Firewall is disabled. (State = 0)\n'), 'off');
    assert.equal(readFirewall('Firewall is disabled.\n'), 'off');
    assert.equal(readFirewall('?'), 'unknown');
  });

  test('Gatekeeper and System Integrity Protection', () => {
    assert.equal(readGatekeeper('assessments enabled\n'), 'on');
    assert.equal(readGatekeeper('assessments disabled\n'), 'off');
    assert.equal(
      readSip('System Integrity Protection status: enabled.\n'),
      'on',
    );
    assert.equal(
      readSip('System Integrity Protection status: disabled.\n'),
      'off',
    );
    assert.equal(
      readSip(
        'System Integrity Protection status: unknown (Custom Configuration).\n\nConfiguration:\n\tKext Signing: disabled\n',
      ),
      'unknown',
    );
    assert.equal(
      readSip(
        'System Integrity Protection status: enabled (Custom Configuration).\n',
      ),
      'off',
    );
  });

  test('the sentence names only what was read', () => {
    const [vault, wall, keeper, sip] = SECURITY_CHECKS;
    assert.equal(
      securitySaid([
        { check: vault, guard: 'on' },
        { check: wall, guard: 'on' },
      ]),
      'Every protection is on',
    );
    assert.equal(
      securitySaid([
        { check: vault, guard: 'on' },
        { check: sip, guard: 'unknown' },
      ]),
      'Every protection that could be read is on',
    );
    assert.equal(
      securitySaid([
        { check: wall, guard: 'off' },
        { check: keeper, guard: 'off' },
        { check: vault, guard: 'off' },
      ]),
      'Firewall, Gatekeeper and FileVault are off',
    );
    assert.equal(
      securitySaid([{ check: sip, guard: 'unknown' }]),
      'Your Mac’s protections couldn’t be read',
    );
  });

  test('its phrases are read as its card', () => {
    for (const text of ['security check', 'Firewall', 'is filevault on']) {
      assert.equal(readPhrase(CARDS, text, 'en-GB')?.card, 'security-check');
    }
  });
});

describe('the list', () => {
  const PRINTED: Record<string, string> = {
    filevault: 'FileVault is On.\n',
    firewall: 'Firewall is disabled. (State = 0)\n',
    gatekeeper: 'assessments enabled\n',
    sip: 'System Integrity Protection status: enabled.\n',
  };

  test('says what is off, and each row opens its setting', async () => {
    const opened: string[] = [];
    const list = new SecurityCheckList({
      read: async (check) => PRINTED[check.id] ?? null,
      openSetting: async (url) => {
        opened.push(url);
        return { kind: 'done', hide: true };
      },
      views: new Views(() => {}),
    });
    const result = (await list.open()) as RunResult;
    assert.ok(result.kind === 'push' && result.view.type === 'list');
    const view = result.view as ListView;
    const [summary] = view.sections[0].items;
    assert.equal(summary.title, 'Firewall is off');
    assert.deepEqual(
      view.sections[1].items.map(({ title, subtitle }) => [title, subtitle]),
      [
        ['FileVault', 'On · Your disk is encrypted'],
        ['Firewall', 'Off · ↵ opens its setting'],
        ['Gatekeeper', 'On · Apps are checked before they first open'],
        [
          'System Integrity Protection',
          'On · macOS’s own files can’t be changed',
        ],
      ],
    );
    const run = (id: string) =>
      list.run({ itemId: id, action: 'open', query: '' } as ProcessRun);
    await run(summary.id);
    assert.deepEqual(opened, [
      'x-apple.systempreferences:com.apple.preference.security?Firewall',
    ]);
    const sip = view.sections[1].items[3];
    const said = await run(sip.id);
    assert.equal(
      said.kind === 'done' && said.toast,
      'System Integrity Protection is changed only from macOS Recovery',
    );
    list.clear();
    assert.equal(list.has(sip.id), false);
  });
});
