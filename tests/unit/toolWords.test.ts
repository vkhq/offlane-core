import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { rank } from '../../shared/launcher/rank';
import { appItems, commandItems, toolItems } from './launcherItems';

/** What each everyday word must find among the first three tools. */
const FINDS: [query: string, oneOf: string[]][] = [
  ['mp3', ['tool:extract-audio', 'tool:convert-audio']],
  ['mp4', ['tool:convert-video']],
  ['shrink', ['tool:compress-video']],
  ['noise', ['tool:clean-up-audio']],
  ['captions', ['tool:burn-in-subtitles']],
  ['join', ['tool:merge-videos']],
  ['ocr', ['tool:extract-text']],
  ['heic', ['tool:convert-images']],
  ['faster', ['tool:change-speed']],
  ['cut', ['tool:trim-video']],
];

describe('the words people type for a tool', () => {
  for (const [query, oneOf] of FINDS) {
    test(`"${query}" finds ${oneOf.join(' or ')}`, () => {
      const top = rank(query, toolItems, undefined, 3).map(({ id }) => id);
      assert.ok(
        oneOf.some((id) => top.includes(id)),
        `${query}: ${top.join(', ')}`,
      );
    });
  }

  test('every tool has some, in lower case, each once', () => {
    for (const { id, keywords } of toolItems) {
      assert.ok(keywords && keywords.length >= 4, id);
      assert.equal(new Set(keywords).size, keywords.length, id);
      for (const word of keywords) {
        assert.equal(word, word.toLowerCase(), `${id}: ${word}`);
      }
    }
  });

  test('no tool goes above an app or command that is named so', () => {
    const named = [...appItems, ...commandItems];
    for (const query of ['mail', 'notes', 'music', 'photos', 'trash']) {
      const top = rank(query, [...toolItems, ...named], undefined, 60);
      const first = top.findIndex(({ source }) => source !== 'tool');
      const tool = top.findIndex(({ source }) => source === 'tool');
      assert.ok(first >= 0, query);
      assert.ok(tool === -1 || first < tool, query);
    }
  });
});
