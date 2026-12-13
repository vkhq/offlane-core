// SPDX-License-Identifier: GPL-3.0-or-later
// What the Mac's own commands are found by: the words people type for
// staying awake, the Activity Board, Disk Tidy and the speed test, ranked
// over the real tools, commands and System Settings panes, so that a
// phrase finds its command first and nothing else is pushed aside.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { rankScored } from '../../../shared/launcher/rank';
import type { LauncherItem } from '../../../shared/launcher/types';
import {
  NO_CONTEXT,
  orderedAnswer,
  type ToolRow,
} from '../../../src/launcher/ordered';
import { toolItems } from '../launcherItems';

const NOW = Date.UTC(2026, 11, 13);

const APPS = ['Calculator', 'Disk Utility', 'Safari', 'Terminal'].map(
  (name): LauncherItem => ({
    id: `app:/Applications/${name}.app`,
    source: 'app',
    title: name,
    actions: ['open'],
  }),
);

const TOOLS: ToolRow[] = toolItems.map((item) => ({
  item,
  featured: false,
  readiness: { id: item.id.slice('tool:'.length) },
}));

/** The ids of the Results section for `query`, in order. */
function results(query: string): string[] {
  const learnt = { frecency: {}, affinity: {}, now: NOW };
  const answer = orderedAnswer({
    query,
    now: NOW,
    state: {
      enabledExternal: [],
      ready: TOOLS.map(({ readiness }) => readiness.id),
      cantRun: {},
      frecency: {},
      affinity: {},
      aliases: {},
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: true,
      pins: { pinned: [], hidden: [] },
      returnOnFile: 'open',
      hints: [],
    },
    tools: TOOLS,
    main: { items: rankScored(query, APPS, learnt, 60) },
    files: { items: [], done: true },
    shown: NO_CONTEXT,
  });
  const found = answer.sections.find(({ heading }) => heading === 'Results');
  return (found?.items ?? []).map(({ id }) => id);
}

const STAY_AWAKE = /^command:system-stay-awake(?!-stop)/;

describe('the Mac’s commands are found by what people type', () => {
  test('Stay Awake, by every spelling of don’t sleep, and by its program', () => {
    for (const query of [
      'don’t sleep',
      "don't sleep",
      'dont sleep',
      'caffeinate',
      'caffeine',
      'keep awake',
    ]) {
      assert.match(results(query)[0] ?? '', STAY_AWAKE, query);
    }
  });

  test('the Activity Board, by what it shows', () => {
    for (const query of ['activity board', 'cpu', 'processes', 'memory']) {
      assert.equal(results(query)[0], 'command:system-activity-board', query);
    }
  });

  test('Disk Tidy, by what it is for', () => {
    for (const query of ['disk tidy', 'disk space', 'free up space']) {
      assert.equal(results(query)[0], 'command:system-disk-tidy', query);
    }
  });

  test('Speed Test, by its name and Test Connection’s', () => {
    for (const query of ['speed test', 'test connection']) {
      assert.equal(results(query)[0], 'command:system-speed-test', query);
    }
  });

  test('window layouts keep their words', () => {
    assert.equal(results('top half')[0], 'command:window-top-half');
    assert.equal(results('top third')[0], 'command:window-top-third');
  });

  test('Disk Utility is still found by its name', () => {
    assert.equal(
      results('disk utility')[0],
      'app:/Applications/Disk Utility.app',
    );
  });
});
