// SPDX-License-Identifier: GPL-3.0-or-later
// What Crashed: reports are read from their file names alone, newest first,
// from the last month, and no two rows look the same.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ViewPatch } from '../../../shared/launcher/views';
import {
  crashRows,
  readReportName,
  readReports,
} from '../../../shared/system/crashes';
import { CARDS } from '../../../src/launcher/system/cards';
import { crashesFeature } from '../../../src/launcher/system/crashes';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import type { ProcessRun } from '../../../src/launcher/system/processLists';
import { ReadList } from '../../../src/launcher/system/readList';
import { Views } from '../../../src/launcher/views';

// Names as macOS writes them, old and new, and some that aren't reports.
const FILES = [
  'Figma-2026-12-12-162001.ips',
  'Google Chrome Helper (Renderer)-2026-12-13-090502.ips',
  'Google Chrome Helper (Renderer)-2026-12-13-090547.ips',
  'Safari.cpu_resource-2026-12-10-101010.ips',
  'Preview_2026-12-09-080000_MacBook-Pro.hang',
  'JetsamEvent-2026-12-08-120000.ips',
  'Old-2026-10-01-120000.ips',
  'Retired',
  '.DS_Store',
  'notes.txt',
];

// Noon on 13 December, as the Mac's clock shows it.
const TODAY = Date.UTC(2026, 11, 13, 12, 0, 0);

describe('report names', () => {
  test('what ran, what happened and when', () => {
    assert.equal(
      readReportName('ExcUserFault_agent-2026-12-13-172100.ips')?.name,
      'agent',
    );
    for (const analytics of [
      'SFA-local.json_2026-12-13-112000_Mac.diag',
      'proactive_event_tracker-com_apple_Trial-com_apple_triald_2026-12-13-112944_Mac.diag',
    ]) {
      assert.equal(readReportName(analytics), null);
    }
    assert.deepEqual(readReportName('Figma-2026-12-12-162001.ips'), {
      file: 'Figma-2026-12-12-162001.ips',
      name: 'Figma',
      kind: 'crash',
      wall: Date.UTC(2026, 11, 12, 16, 20, 1),
    });
    assert.equal(
      readReportName('Safari.cpu_resource-2026-12-10-101010.ips')?.kind,
      'use',
    );
    assert.equal(
      readReportName('Safari.cpu_resource-2026-12-10-101010.ips')?.name,
      'Safari',
    );
    assert.equal(
      readReportName('Preview_2026-12-09-080000_MacBook-Pro.hang')?.kind,
      'hang',
    );
    assert.equal(
      readReportName('JetsamEvent-2026-12-08-120000.ips')?.kind,
      'memory',
    );
    for (const file of [
      'Retired',
      '.DS_Store',
      'notes.txt',
      'x-2026-13-40-990000.ips',
    ]) {
      assert.equal(readReportName(file), null, file);
    }
  });

  test('the last month, newest first, no two rows alike', () => {
    const reports = readReports(FILES, TODAY);
    assert.deepEqual(
      reports.map(({ name }) => name),
      [
        'Google Chrome Helper (Renderer)',
        'Google Chrome Helper (Renderer)',
        'Figma',
        'Safari',
        'Preview',
        'JetsamEvent',
      ],
    );
    const rows = crashRows(reports, TODAY, 'en-GB');
    assert.deepEqual(rows.slice(0, 3), [
      {
        title: 'Google Chrome Helper (Renderer)',
        subtitle: 'Crashed today at 09:05:47',
      },
      {
        title: 'Google Chrome Helper (Renderer)',
        subtitle: 'Crashed today at 09:05:02',
      },
      { title: 'Figma', subtitle: 'Crashed yesterday at 16:20' },
    ]);
    assert.equal(
      rows[3].subtitle,
      'Used too much on Thursday 10 December at 10:10',
    );
    assert.equal(rows[5].title, 'Your Mac');
    assert.equal(
      new Set(rows.map((one) => `${one.title}${one.subtitle}`)).size,
      rows.length,
    );
  });
});

test('two in the same second are numbered', () => {
  const one = readReportName('drive-2026-12-12-090502.ips');
  const two = readReportName('drive-2026-12-12-090502.000.ips');
  assert.ok(one && two);
  const [first, second] = crashRows([one, two], TODAY, 'en-GB');
  assert.notEqual(first.subtitle, second.subtitle);
  assert.ok(second.subtitle.endsWith(' (2)'));
});

describe('the row', () => {
  test('nothing is read until it is run; a report opens by its path', async () => {
    const patches: ViewPatch[] = [];
    const list = new ReadList({
      views: new Views((patch) => patches.push(patch)),
      byHand: 'No',
    });
    let read = 0;
    const opened: string[] = [];
    const feature = crashesFeature({
      files: async () => {
        read += 1;
        return FILES;
      },
      pathOf: (file) => `/Users/a/Library/Logs/DiagnosticReports/${file}`,
      open: async (path) => {
        opened.push(path);
        return { kind: 'done', hide: true };
      },
      reveal: () => ({ kind: 'done', hide: true }),
      now: () => TODAY,
      timeZone: () => 'UTC',
      locale: () => 'en-GB',
      list,
    });
    const match = readPhrase(CARDS, 'what crashed');
    assert.equal(match?.card, 'crashed');
    const [row] = feature.rows(match);
    assert.equal(read, 0);
    await feature.run({ action: 'run' } as PhraseRun, match, row);
    await list.settled();
    const patch = patches[0];
    assert.ok(patch.op === 'set-items');
    const figma = patch.payload[0].items[2];
    assert.deepEqual(figma.actions, ['open', 'reveal']);
    await list.run({ itemId: figma.id, action: 'open' } as ProcessRun, 'panel');
    assert.deepEqual(opened, [
      '/Users/a/Library/Logs/DiagnosticReports/Figma-2026-12-12-162001.ips',
    ]);
  });
});
