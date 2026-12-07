// SPDX-License-Identifier: GPL-3.0-or-later
// What a diagnostics file says besides its logs, which logs and which of
// their entries go in, and what it is called.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  diagnosticsName,
  isLogName,
  recentEntries,
  summaryText,
  versionsLine,
} from '../../../shared/diagnostics/report';

const facts = {
  app: '2.1.0',
  core: '1.7.0',
  macOS: '15.4.1',
  chip: 'Apple M2 Pro',
  permissions: [
    { name: 'accessibility', state: 'granted' },
    { name: 'finder', state: 'unasked' },
    { name: 'system-events', state: 'denied' },
  ],
} as const;

describe('a diagnostics file', () => {
  test('takes only logs from the logs folder', () => {
    for (const name of ['core.log', 'core.log.4', 'main.log', 'a-b_c.1.log']) {
      assert.ok(isLogName(name), name);
    }
    for (const name of [
      'core.log.bak',
      'notes.txt',
      '.hidden.log',
      'a/b.log',
      '../core.log',
      'core log.log',
      'log',
    ]) {
      assert.ok(!isLogName(name), name);
    }
  });

  test('keeps entries from the last days, with the lines under them', () => {
    const since = Date.parse('2026-12-04T12:00:00Z');
    const log = [
      '2026-12-04T11:59:59.999Z info  too old',
      '    its second line',
      '2026-12-04T12:00:00.000Z warn  just in time',
      '    its second line',
      '2026-12-03T00:00:00.000Z info  out of order and old',
      '2026-12-07T00:00:00.000Z error newest',
    ].join('\n');
    assert.equal(
      recentEntries(log, since),
      [
        '2026-12-04T12:00:00.000Z warn  just in time',
        '    its second line',
        '2026-12-07T00:00:00.000Z error newest',
      ].join('\n'),
    );
  });

  test('keeps undated lines only when the file itself is recent', () => {
    const since = Date.parse('2026-12-04T12:00:00Z');
    assert.equal(recentEntries('no date\nnone here', since), '');
    assert.equal(
      recentEntries('no date\nnone here', since, true),
      'no date\nnone here',
    );
    // A dated line decides for those after it, whatever the file's age.
    assert.equal(
      recentEntries(
        'undated\n[2026-12-01 10:00:00.000] [info] old\nunder it',
        since,
        true,
      ),
      'undated',
    );
  });

  test('is named by when it was made, and again if that is taken', () => {
    const at = new Date(2026, 11, 7, 9, 5, 3);
    assert.equal(
      diagnosticsName(at),
      'Offlane Diagnostics 2026-12-07 09.05.03.zip',
    );
    assert.equal(
      diagnosticsName(at, 1),
      'Offlane Diagnostics 2026-12-07 09.05.03 2.zip',
    );
  });

  test('says what Offlane and the Mac are, and each permission', () => {
    const text = summaryText(facts, new Date('2026-12-07T09:05:03Z'), [
      'core.log',
    ]);
    assert.equal(
      text,
      [
        'Offlane Diagnostics',
        'Made: 2026-12-07T09:05:03.000Z',
        'Offlane: 2.1.0',
        'Core: 1.7.0',
        'macOS: 15.4.1',
        'Chip: Apple M2 Pro',
        '',
        'Permissions:',
        '  Accessibility: granted',
        '  Automation: Finder: unasked',
        '  Automation: System Events: denied',
        '',
        'Logs: the last 3 days, with paths, file names, email addresses, keys and quoted text taken out.',
        '  core.log',
        '',
      ].join('\n'),
    );
    assert.equal(
      versionsLine(facts),
      'Offlane 2.1.0 (core 1.7.0), macOS 15.4.1, Apple M2 Pro',
    );
  });

  test('says so when the Mac told it nothing', () => {
    const text = summaryText(
      { ...facts, chip: '', permissions: [] },
      new Date(0),
      [],
    );
    assert.match(text, /Chip: unknown\n/);
    assert.match(text, /Permissions:\n {2}unknown\n/);
    assert.match(text, /taken out\.\n {2}none\n/);
  });
});
