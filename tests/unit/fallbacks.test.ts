import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  arrangeFallbacks,
  DEFAULT_NO_MATCH,
  fallbackItems,
  fallbackUrl,
  filesViewQuery,
  SEARCH_FILES_ID,
} from '../../shared/launcher/fallbacks';
import { parseScope } from '../../shared/launcher/query';
import { rank } from '../../shared/launcher/rank';
import { settingItems, settingUrl } from '../../shared/launcher/settingsPanes';

const run = (itemId: string, action = 'open') =>
  checkRunRequest({ itemId, action, query: 'x' }, new Set());

test('what was typed goes into the link whole', () => {
  assert.equal(
    fallbackUrl('fallback:google', ' a&b=c #d/../$& '),
    'https://www.google.com/search?q=a%26b%3Dc%20%23d%2F..%2F%24%26',
  );
  assert.equal(fallbackUrl('fallback:define', 'café'), 'dict://caf%C3%A9');
  assert.equal(fallbackUrl('fallback:google', '   '), null);
  assert.equal(fallbackUrl(SEARCH_FILES_ID, 'x'), null);
  for (const id of ['fallback:nope', 'fallback:constructor', 'constructor']) {
    assert.equal(fallbackUrl(id, 'x'), null);
    assert.equal(run(id), null);
  }
});

test('every fallback but Search in Files is run by main', () => {
  for (const { id } of fallbackItems) {
    assert.equal(run(id) !== null, id !== SEARCH_FILES_ID, id);
  }
});

test('Search in Files keeps its id, comes first by default, and still follows a saved order and hiding', () => {
  assert.equal(SEARCH_FILES_ID, 'fallback:files');
  const first = arrangeFallbacks(fallbackItems, DEFAULT_NO_MATCH)[0];
  assert.equal(first.id, SEARCH_FILES_ID);
  assert.equal(first.title, 'Search in Files');
  assert.equal(
    arrangeFallbacks(fallbackItems, {
      order: ['fallback:google', SEARCH_FILES_ID],
      hidden: [],
    })[1].id,
    SEARCH_FILES_ID,
  );
  assert.ok(
    arrangeFallbacks(fallbackItems, {
      order: [],
      hidden: [SEARCH_FILES_ID],
    }).every(({ id }) => id !== SEARCH_FILES_ID),
  );
});

test('↵ on Search in Files opens the files view with what was typed', () => {
  for (const typed of ['report', '  budget report.pdf ', 'f a', 'kind:pdf x']) {
    assert.deepEqual(parseScope(filesViewQuery(typed)), {
      scope: 'files',
      text: typed.trim(),
    });
  }
  assert.equal(filesViewQuery('report'), 'f report');
});

test('a settings pane opens by its own id, and only a listed one', () => {
  const sound = settingItems.find(({ title }) => title === 'Sound');
  assert.ok(sound);
  assert.equal(
    settingUrl(sound.id),
    'x-apple.systempreferences:com.apple.Sound-Settings.extension',
  );
  assert.deepEqual(run(sound.id)?.kind, 'setting');
  assert.equal(run('setting:com.example.other'), null);
  assert.equal(run(sound.id, 'trash'), null);
  assert.deepEqual(
    describeActions({ kind: 'setting', itemId: sound.id }).map(
      ({ title }) => title,
    ),
    [
      'Open Settings',
      'Set Alias…',
      'Set Hotkey…',
      'Copy Deep Link',
      'Pin',
      'Unpin',
      'Hide from Launcher',
      'Reset Ranking',
    ],
  );
  assert.equal(
    new Set(settingItems.map(({ id }) => id)).size,
    settingItems.length,
  );
  assert.equal(rank('dark mode', settingItems)[0]?.title, 'Appearance');
  assert.equal(rank('volume', settingItems)[0]?.title, 'Sound');
});
