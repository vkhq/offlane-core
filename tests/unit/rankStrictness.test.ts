// SPDX-License-Identifier: GPL-3.0-or-later
// How strictly what is typed is matched (Settings › Launcher), on one
// fixture of rows ranked each way.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  isStrictness,
  matches,
  matchQuality,
  MIN_MATCH,
  minMatch,
  rank,
  rankScored,
  STRICTNESS,
  type Strictness,
} from '../../shared/launcher/rank';
import type { LauncherItem } from '../../shared/launcher/types';
import { AppSearch } from '../../src/launcher/search';
import type { AppEntry } from '../../src/launcher/providers/apps';

const row = (
  source: LauncherItem['source'],
  title: string,
  more: Partial<LauncherItem> = {},
): LauncherItem => ({
  id: `${source}:${title.toLowerCase().replace(/ /g, '-')}`,
  source,
  title,
  actions: ['open'],
  ...more,
});

/** The fixture: a few apps, tools and a command. */
const ITEMS: LauncherItem[] = [
  row('app', 'Safari'),
  row('app', 'Calendar'),
  row('app', 'System Settings'),
  row('app', 'Activity Monitor'),
  row('tool', 'Transcribe', {
    keywords: ['subtitles'],
    description: 'Writes down what is said in a recording.',
  }),
  row('tool', 'Compress Video', { keywords: ['smaller', 'shrink'] }),
  row('tool', 'Video to GIF', { keywords: ['animation'] }),
  row('command', 'Show History'),
];

const NOW = Date.UTC(2026, 11, 7);
const found = (query: string, strictness?: Strictness) =>
  rank(query, ITEMS, { frecency: {}, affinity: {}, strictness, now: NOW }).map(
    ({ title }) => title,
  );

describe('the ranking fixture, matched each way', () => {
  test('what a name starts with or holds is found each way, in one order', () => {
    for (const query of ['saf', 'video', 'vtg', 'history', 'shrink', 'moni']) {
      const usual = found(query);
      assert.ok(usual.length > 0, query);
      for (const strictness of STRICTNESS) {
        assert.deepEqual(
          found(query, strictness),
          usual,
          `${query}, ${strictness}`,
        );
      }
    }
  });

  test('a letter left out is forgiven as usual and loosely, never strictly', () => {
    const cases: [string, string][] = [
      ['trnscribe', 'Transcribe'],
      ['clndr', 'Calendar'],
      ['sfr', 'Safari'],
      ['cmprs', 'Compress Video'],
    ];
    for (const [query, title] of cases) {
      assert.deepEqual(found(query), [title], query);
      assert.deepEqual(found(query, 'default'), [title], query);
      assert.deepEqual(found(query, 'loose'), [title], query);
      assert.deepEqual(found(query, 'strict'), [], query);
    }
  });

  test('a slip of the finger is forgiven only loosely', () => {
    const cases: [string, string][] = [
      // Two letters swapped, one wrong, one added.
      ['safrai', 'Safari'],
      ['sagari', 'Safari'],
      ['saffari', 'Safari'],
      ['calandar', 'Calendar'],
      // At the start of a later word, and of a keyword.
      ['setings', 'System Settings'],
      ['subtitels', 'Transcribe'],
    ];
    for (const [query, title] of cases) {
      assert.ok(found(query, 'loose').includes(title), query);
      assert.deepEqual(found(query, 'strict'), [], query);
    }
    for (const query of ['safrai', 'sagari', 'saffari', 'calandar']) {
      assert.deepEqual(found(query), [], query);
    }
  });

  test('a slip trails everything that matches without one', () => {
    const items = [row('app', 'Safari'), row('app', 'Safe Storage')];
    // "safe" starts one and is a slip away from the start of the other.
    const scored = rankScored('safe', items, {
      frecency: { 'app:safari': [50, NOW] },
      affinity: {},
      strictness: 'loose',
      now: NOW,
    });
    assert.deepEqual(
      scored.map(({ item }) => item.title),
      ['Safe Storage', 'Safari'],
    );
    assert.ok(scored[1].score < scored[0].score);
  });

  test('loosely, a short query forgives no slip, and nonsense still finds nothing', () => {
    // Three letters are one letter away from too much.
    assert.deepEqual(found('sfa', 'loose'), found('sfa'));
    for (const strictness of STRICTNESS) {
      assert.deepEqual(found('zzqxv', strictness), [], strictness);
      assert.deepEqual(found('', strictness), [], strictness);
    }
  });

  test('a description is looked in as usual and loosely, never strictly', () => {
    assert.deepEqual(found('recording'), ['Transcribe']);
    assert.deepEqual(found('recording', 'loose'), ['Transcribe']);
    assert.deepEqual(found('recording', 'strict'), []);
  });

  test('strictly, a keyword still finds its row', () => {
    assert.deepEqual(found('anim', 'strict'), ['Video to GIF']);
    assert.deepEqual(found('small', 'strict'), ['Compress Video']);
  });

  test('an alias typed whole comes first however strictly it is matched', () => {
    for (const strictness of STRICTNESS) {
      const first = rank('sv', ITEMS, {
        frecency: {},
        affinity: {},
        aliases: { 'command:show-history': 'sv' },
        strictness,
        now: NOW,
      })[0];
      assert.equal(first?.title, 'Show History', strictness);
    }
  });
});

describe('how strictly', () => {
  test('not said is the usual way', () => {
    const item = row('app', 'Safari');
    assert.equal(
      matchQuality('sfr', item),
      matchQuality('sfr', item, 'default'),
    );
    assert.equal(minMatch(), MIN_MATCH);
    assert.equal(minMatch('strict'), MIN_MATCH);
    assert.ok(minMatch('loose') < MIN_MATCH);
    assert.deepEqual(
      rank('sfr', ITEMS).map(({ title }) => title),
      found('sfr', 'default'),
    );
  });

  test('matches() lists by the same bar', () => {
    const item = row('app', 'Safari');
    assert.equal(matches('safrai', item), false);
    assert.equal(matches('safrai', item, 'loose'), true);
    assert.equal(matches('sfr', item, 'strict'), false);
    assert.equal(matches('saf', item, 'strict'), true);
  });

  test('only the three choices are choices', () => {
    assert.deepEqual([...STRICTNESS], ['loose', 'default', 'strict']);
    for (const bad of ['exact', 'Strict', '', 2, null, undefined]) {
      assert.equal(isStrictness(bad), false, String(bad));
    }
  });
});

describe('the apps the service finds', () => {
  const app = (name: string): AppEntry => ({
    bundleId: `com.example.${name.toLowerCase()}`,
    path: `/Applications/${name}.app`,
    name,
    altNames: [],
    mtime: 1,
  });
  const apps = [app('Safari'), app('Calendar')];
  const search = (query: string, strictness?: Strictness) =>
    new AppSearch(
      () => apps,
      () => ({ frecency: {}, affinity: {}, strictness }),
      () => NOW,
    )
      .search({ requestId: 1, query })
      .items.map(({ item }) => item.title);

  test('are matched as strictly as Settings says', () => {
    assert.deepEqual(search('sfr'), ['Safari']);
    assert.deepEqual(search('sfr', 'strict'), []);
    assert.deepEqual(search('safrai'), []);
    assert.deepEqual(search('safrai', 'loose'), ['Safari']);
  });
});
