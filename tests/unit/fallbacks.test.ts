import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  checkRunRequest,
  describeActions,
} from '../../shared/launcher/commands';
import {
  fallbackItems,
  fallbackUrl,
  SEARCH_FILES_ID,
} from '../../shared/launcher/fallbacks';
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

test('every fallback but Search Files is run by main', () => {
  for (const { id } of fallbackItems) {
    assert.equal(run(id) !== null, id !== SEARCH_FILES_ID, id);
  }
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
