import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { byScore, suggestScored } from '../../shared/launcher/rank';
import type { FrecencyTable } from '../../shared/launcher/frecency';
import type { AppEntry } from '../../main/launcher/service/providers/apps';
import {
  AppUsage,
  type AppUses,
  baselineScores,
  MAX_BASELINE,
  parseAppUses,
} from '../../main/launcher/service/providers/usage';
import { AppSearch } from '../../main/launcher/service/search';
import { allItems } from './launcherItems';

const DAY = 24 * 60 * 60 * 1000;
const now = Date.UTC(2026, 10, 30);

const app = (name: string, bundleId: string): AppEntry => ({
  bundleId,
  path: `/Applications/${name}.app`,
  name,
  altNames: [],
  mtime: 1,
});

const apps = [
  app('Chess', 'com.apple.Chess'),
  app('Chrome', 'com.google.Chrome'),
  app('Code', 'com.microsoft.VSCode'),
  app('Finder', 'com.apple.finder'),
  app('Old', 'com.example.old'),
  app('Safari', 'com.apple.Safari'),
];

const uses: AppUses = new Map([
  ['/Applications/Chrome.app', { count: 190, lastUsed: now }],
  ['/Applications/Code.app', { count: 316, lastUsed: now }],
  ['/Applications/Old.app', { count: 300, lastUsed: now - 60 * DAY }],
  ['/Applications/Safari.app', { count: 34, lastUsed: now - DAY }],
]);

/** The list before anything is typed, merged as the page merges it. */
function suggestions(frecency: FrecencyTable, at = now, counted = uses) {
  const search = new AppSearch(
    () => apps,
    () => ({ frecency, affinity: {} }),
    () => at,
    () => counted,
  );
  return [
    ...suggestScored(allItems, frecency, at),
    ...search.search({ requestId: 1, query: '' }).items,
  ]
    .sort((a, b) => b.score - a.score || byScore(a, b))
    .map(({ item }) => item.title);
}

test("parses mdfind's lines, skipping any without both values", () => {
  const parsed = parseAppUses(
    [
      '/Applications/Google Chrome.app   kMDItemUseCount = 191   kMDItemLastUsedDate = 2026-11-30 04:48:16 +0000',
      '/Applications/None.app   kMDItemUseCount = 3   kMDItemLastUsedDate = (null)',
      'nonsense',
      '',
    ].join('\n'),
  );
  assert.deepEqual(
    [...parsed],
    [
      [
        '/Applications/Google Chrome.app',
        { count: 191, lastUsed: Date.UTC(2026, 10, 30, 4, 48, 16) },
      ],
    ],
  );
});

describe('suggestions', () => {
  test('nothing used in the launcher: all apps, by use on this Mac', () => {
    assert.deepEqual(suggestions({}), [
      'Code',
      'Chrome',
      'Safari',
      'Old',
      'Finder',
    ]);
  });

  test('macOS counted nothing: the common apps', () => {
    assert.deepEqual(suggestions({}, now, new Map()), ['Finder', 'Safari']);
  });

  test('a tool used once goes above the apps, then fades among them', () => {
    const frecency: FrecencyTable = { 'tool:trim-video': [1, now] };
    assert.deepEqual(suggestions(frecency).slice(0, 2), ['Trim Video', 'Code']);
    const fresh = new Map(
      [...uses].map(([path, use]) => [
        path,
        { ...use, lastUsed: use.lastUsed + 21 * DAY },
      ]),
    );
    assert.deepEqual(suggestions(frecency, now + 21 * DAY, fresh).slice(0, 2), [
      'Code',
      'Chrome',
    ]);
  });

  test('used more, it goes higher: tools, commands and apps alike', () => {
    assert.deepEqual(
      suggestions({
        'tool:trim-video': [2, now],
        'command:history': [3, now],
        'app:com.apple.Safari': [4, now],
      }).slice(0, 4),
      ['Safari', 'History', 'Trim Video', 'Code'],
    );
  });
});

test('no app scores above MAX_BASELINE', () => {
  const scores = [...baselineScores(apps, uses, now).values()];
  assert.equal(Math.max(...scores), MAX_BASELINE);
});

test('AppUsage reads at most every 5 minutes; a failure keeps the last', async () => {
  let time = now;
  let reads = 0;
  const usage = new AppUsage(
    async () => {
      if (++reads === 2) throw new Error('mdfind failed');
      return uses;
    },
    () => time,
  );
  await usage.refresh();
  await usage.refresh();
  assert.equal(reads, 1);
  time += 6 * 60 * 1000;
  await usage.refresh();
  assert.equal(reads, 2);
  assert.equal(usage.current(), uses);
});
