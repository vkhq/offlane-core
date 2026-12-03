// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkItemId } from '../../shared/launcher/commands';
import {
  addSearch,
  MAX_PAST,
  pastSearch,
  recallStep,
  startsRecall,
} from '../../shared/launcher/pastSearches';

describe('past searches', () => {
  test('the newest first, each once, at most twenty', () => {
    let past: string[] = [];
    past = addSearch(past, 'gif');
    past = addSearch(past, ' trim ');
    past = addSearch(past, 'gif');
    assert.deepEqual(past, ['gif', 'trim']);
    for (let i = 0; i < 30; i += 1) past = addSearch(past, `s${i}`);
    assert.equal(past.length, MAX_PAST);
    assert.equal(past[0], 's29');
  });

  test('nothing empty, too long, or with a control character', () => {
    for (const text of ['', '   ', 'x'.repeat(201), 'a\nb', 'a\u0007', 7]) {
      assert.equal(pastSearch(text), null, JSON.stringify(text));
      assert.deepEqual(addSearch(['kept'], text), ['kept']);
    }
  });

  test('↑ goes back from the newest, stopping at the oldest', () => {
    const past = ['c', 'b', 'a'];
    let at = recallStep(past, null, -1);
    assert.deepEqual(at, { at: 0, text: 'c' });
    at = recallStep(past, 0, -1);
    assert.deepEqual(at, { at: 1, text: 'b' });
    at = recallStep(past, 2, -1);
    assert.deepEqual(at, { at: 2, text: 'a' });
    assert.equal(recallStep([], null, -1), null);
  });

  test('↓ comes forward, and past the newest the field is empty', () => {
    const past = ['c', 'b', 'a'];
    assert.deepEqual(recallStep(past, 2, 1), { at: 1, text: 'b' });
    assert.deepEqual(recallStep(past, 0, 1), { at: null, text: '' });
    // Not going through them: ↓ is the list's.
    assert.equal(recallStep(past, null, 1), null);
  });

  test('only from the first row of an empty field, with no card to go to', () => {
    const plain = { query: '', selected: 0, cards: false, busy: false };
    assert.equal(startsRecall(plain), true);
    assert.equal(startsRecall({ ...plain, query: 'x' }), false);
    assert.equal(startsRecall({ ...plain, selected: 2 }), false);
    assert.equal(startsRecall({ ...plain, cards: true }), false);
    assert.equal(startsRecall({ ...plain, busy: true }), false);
  });

  test('⌘, has a command to run: Launcher Settings', () => {
    assert.ok(checkItemId('command:launcher-settings', new Set()));
  });
});
