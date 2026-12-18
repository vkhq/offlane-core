import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import { byScore, rankScored } from '../../shared/launcher/rank';
import type { AppEntry } from '../../src/launcher/providers/apps';
import { AppSearch, appItem, MAX_APPS } from '../../src/launcher/search';
import { allItems } from './launcherItems';

const now = Date.UTC(2026, 10, 1);

const app = (name: string, bundleId: string, altNames: string[] = []) =>
  ({
    bundleId,
    path: `/Applications/${name}.app`,
    name,
    altNames,
    mtime: 5,
  }) satisfies AppEntry;

const apps: AppEntry[] = [
  app('Safari', 'com.apple.Safari'),
  app('Slack', 'com.tinyspeck.slackmacgap'),
  app('Visual Studio Code', 'com.microsoft.VSCode', ['Code']),
  app('System Settings', 'com.apple.systempreferences'),
  app('Notes', 'com.apple.Notes'),
  app('Numbers', 'com.apple.iWork.Numbers'),
  app('Music', 'com.apple.Music'),
  app('Mail', 'com.apple.mail'),
  app('Maps', 'com.apple.Maps'),
  app('Messages', 'com.apple.MobileSMS'),
  app('Migration Assistant', 'com.apple.MigrateAssistant'),
];

const nothingLearnt = () => ({ frecency: {}, affinity: {} });
const titles = (response: { items: { item: { title: string } }[] }) =>
  response.items.map(({ item }) => item.title);

describe('AppSearch', () => {
  test('"saf" finds Safari first, as an app row with its icon key', () => {
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    const response = search.search({ requestId: 7, query: 'saf' });
    assert.equal(response.requestId, 7);
    assert.equal(titles(response)[0], 'Safari');
    assert.deepEqual(response.items[0]?.item, {
      id: 'app:com.apple.Safari',
      source: 'app',
      title: 'Safari',
      keywords: [],
      icon: { type: 'cached', key: 'com.apple.Safari-5' },
      actions: [
        'open',
        'reveal',
        'copy-path',
        'show-info',
        'set-alias',
        'set-hotkey',
        'copy-deep-link',
        'pin',
        'unpin',
        'hide-item',
        'reset-ranking',
      ],
    });
  });

  test('another name matches: "code" finds Visual Studio Code', () => {
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    assert.equal(
      titles(search.search({ requestId: 1, query: 'code' }))[0],
      'Visual Studio Code',
    );
  });

  test(`at most ${MAX_APPS} apps an answer`, () => {
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    const many = Array.from({ length: 50 }, (_, i) =>
      app(`Many ${i}`, `com.example.many${i}`),
    );
    const crowded = new AppSearch(
      () => many,
      nothingLearnt,
      () => now,
    );
    assert.equal(
      crowded.search({ requestId: 1, query: 'm' }).items.length,
      MAX_APPS,
    );
    assert.ok(search.search({ requestId: 1, query: 'm' }).items.length >= 6);
  });

  test('an empty query gives the apps used most', () => {
    const search = new AppSearch(
      () => apps,
      () => ({
        frecency: {
          'app:com.apple.Notes': [3, now],
          'app:com.apple.mail': [1, now],
          'tool:trim-video': [9, now],
        },
        affinity: {},
      }),
      () => now,
    );
    const response = search.search({ requestId: 1, query: '' });
    assert.deepEqual(titles(response).slice(0, 2), ['Notes', 'Mail']);
    assert.ok(Math.abs((response.items[0]?.score ?? 0) - 3) < 0.01);
  });

  test('only apps it returned are known, until cleared', () => {
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    assert.equal(search.has('app:com.apple.Safari'), false);
    search.search({ requestId: 1, query: 'saf' });
    assert.equal(search.has('app:com.apple.Safari'), true);
    assert.equal(search.has('app:com.apple.Notes'), false);
    assert.equal(
      search.lookup('app:com.apple.Safari')?.path,
      '/Applications/Safari.app',
    );
    search.clear();
    assert.equal(search.has('app:com.apple.Safari'), false);
  });

  test('made ready, it hands out nothing, and finds as before', () => {
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    const fresh = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    search.warm('s');
    search.warm('saf');
    assert.equal(search.has('app:com.apple.Safari'), false);
    for (const query of ['', 's', 'sa', 'saf', 'm', 'code']) {
      assert.deepEqual(
        search.search({ requestId: 1, query }),
        fresh.search({ requestId: 1, query }),
        query,
      );
    }
  });

  test('a request that is not a search is refused', () => {
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    for (const bad of [
      null,
      'saf',
      { query: 'saf' },
      { requestId: 1.5, query: 'saf' },
      { requestId: '1', query: 'saf' },
      { requestId: 1, query: 3 },
      { requestId: 1, query: 'x'.repeat(1001) },
    ]) {
      assert.throws(() => search.search(bad), String(JSON.stringify(bad)));
    }
  });

  test("apps rank with the page's items by score, below an equal tool", () => {
    const tools = allItems;
    const search = new AppSearch(
      () => apps,
      nothingLearnt,
      () => now,
    );
    const merged = [
      ...rankScored('settings', tools),
      ...search.search({ requestId: 1, query: 'settings' }).items,
    ].sort(byScore);
    // "Settings" (the command) starts with it; System Settings has it as a
    // later word, so comes after.
    assert.deepEqual(
      merged.slice(0, 2).map(({ item }) => item.title),
      ['Settings', 'System Settings'],
    );
  });
});

describe('app run requests', () => {
  const toolIds = new Set<string>();
  const known = new Set(['app:com.apple.Safari']);

  test('an app main handed out passes, with its actions', () => {
    for (const action of ['open', 'reveal', 'copy-path', 'reset-ranking']) {
      assert.deepEqual(
        checkRunRequest(
          { itemId: 'app:com.apple.Safari', action, query: 'saf' },
          toolIds,
          known,
        ),
        { kind: 'app', itemId: 'app:com.apple.Safari', action, query: 'saf' },
      );
    }
  });

  test('an app main did not hand out, or a tool action on an app, is refused', () => {
    for (const request of [
      { itemId: 'app:com.apple.Notes', action: 'open', query: '' },
      { itemId: 'app:/bin/sh', action: 'open', query: '' },
      { itemId: 'app:com.apple.Safari', action: 'run', query: '' },
      { itemId: 'app:com.apple.Safari', action: 'open-background', query: '' },
    ]) {
      assert.equal(
        checkRunRequest(request, toolIds, known),
        null,
        JSON.stringify(request),
      );
    }
    // Without the item cache, no app at all.
    assert.equal(
      checkRunRequest(
        { itemId: 'app:com.apple.Safari', action: 'open', query: '' },
        toolIds,
      ),
      null,
    );
  });

  test('⌘K on an app lists Open, Reveal in Finder, what is done to one that runs, then Copy Path', () => {
    assert.deepEqual(
      describeActions({ kind: 'app', itemId: 'app:com.apple.Safari' }).map(
        ({ title, shortcut, group }) => [title, shortcut, group],
      ),
      [
        ['Open Application', '↵', 'main'],
        ['Reveal in Finder', '⌘↵', 'main'],
        ['Show Info', undefined, 'main'],
        ['Hide Application', undefined, 'main'],
        ['Quit Application', undefined, 'main'],
        ['Restart Application', undefined, 'main'],
        // Offered only for an app App Remover may take: never Safari.
        ['Remove App…', undefined, 'main'],
        ['Set Alias…', undefined, 'main'],
        ['Set Hotkey…', undefined, 'main'],
        ['Copy Deep Link', undefined, 'main'],
        ['Pin', '⌘⇧P', 'main'],
        ['Unpin', '⌘⇧P', 'main'],
        ['Hide from Launcher', undefined, 'main'],
        ['Reset Ranking', undefined, 'main'],
        ['Copy Path', undefined, 'file'],
        // Only while it runs, which main looks at as it lists them.
        ['Force Quit Application', undefined, 'danger'],
      ],
    );
  });

  test('appItem keeps no path for the page', () => {
    const item = appItem(apps[0]!);
    assert.ok(!JSON.stringify(item).includes('/Applications'));
  });
});

test('an app whose name starts with the query comes before a tool with a later word that does', () => {
  const search = new AppSearch(
    () => apps,
    nothingLearnt,
    () => now,
  );
  const order = [
    ...rankScored('s', allItems, undefined, 60),
    ...search.search({ requestId: 1, query: 's' }).items,
  ]
    .sort(byScore)
    .map(({ item }) => item.title);
  const at = (title: string) => order.indexOf(title);
  assert.ok(at('Slack') >= 0 && at('Slack') < at('Burn In Subtitles'));
  assert.ok(at('Sign PDF') < at('Slack'));
});
