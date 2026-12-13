// SPDX-License-Identifier: GPL-3.0-or-later
// Tidy the Clipboard, Encode and Decode, and Read It Aloud: each phrase opens
// what is already there, with the one asked for first, and reads nothing
// until its row is run.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { readPhrase } from '../../../shared/launcher/systemPhrases';
import type { ReshapeId } from '../../../shared/text/reshape';
import { CARDS } from '../../../src/launcher/system/cards';
import type { PhraseRun } from '../../../src/launcher/system/phrases';
import { readAloudFeature } from '../../../src/launcher/system/readAloud';
import {
  reshapeAsked,
  reshapeFeature,
} from '../../../src/launcher/system/reshape';

describe('reshape by name', () => {
  const cases: Array<[string, ReshapeId | undefined]> = [
    ['pretty json', 'json-tidy'],
    ['Sort Lines', 'sort-lines'],
    ['remove duplicates', 'unique-lines'],
    ['count words', 'count-words'],
    ['base64', 'base64-encode'],
    ['base64 -d', 'base64-decode'],
    ['url decode', 'url-decode'],
    ['tidy the clipboard', undefined],
  ];
  for (const [typed, id] of cases) {
    test(`“${typed}”`, async () => {
      const match = readPhrase(CARDS, typed);
      assert.equal(match?.card, 'reshape');
      assert.equal(reshapeAsked(match.phrase), id);
      const opened: Array<ReshapeId | undefined> = [];
      const feature = reshapeFeature(async (first) => {
        opened.push(first);
        return { kind: 'stay' } as never;
      });
      const [row] = feature.rows(match);
      assert.equal(row.actions[0], 'run');
      if (id === undefined) assert.equal(row.title, 'Reshape Text');
      else assert.notEqual(row.title, 'Reshape Text');
      assert.deepEqual(opened, []);
      await feature.run({ action: 'run' } as PhraseRun, match, row);
      assert.deepEqual(opened, [id]);
    });
  }

  test('nothing else is read as one', () => {
    for (const typed of [
      'json',
      'sort',
      'base64 decode this please',
      'count',
    ]) {
      assert.notEqual(readPhrase(CARDS, typed)?.card, 'reshape');
    }
  });
});

describe('read it aloud', () => {
  test('starts Read Aloud only once its row is run', async () => {
    const match = readPhrase(CARDS, 'read the clipboard');
    assert.equal(match?.card, 'read-aloud');
    let started = 0;
    const feature = readAloudFeature(async () => {
      started += 1;
      return { kind: 'stay' } as never;
    });
    const [row] = feature.rows(match);
    assert.equal(started, 0);
    await feature.run({ action: 'read-aloud' } as PhraseRun, match, row);
    assert.equal(started, 1);
  });
});
