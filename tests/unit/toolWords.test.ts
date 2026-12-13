import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { matches, matchQuality, named, rank } from '../../shared/launcher/rank';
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
  // Trimming, or cutting by words or pauses: each a cut.
  ['cut', ['tool:trim-video', 'tool:trim-audio', 'tool:cut-by-words']],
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

describe('one matcher for every search', () => {
  /** As Quick Search, Home and What's Next? see a tool. */
  const tool = (id: string) => {
    const item = toolItems.find((one) => one.id === `tool:${id}`)!;
    return named({
      name: item.title,
      keywords: item.keywords,
      description: item.description,
    });
  };
  /** The tools each of them lists for a query, in the order given. */
  const listed = (query: string) =>
    toolItems
      .filter((item) => matches(query, tool(item.id.slice('tool:'.length))))
      .map(({ id }) => id);

  test('“shrink” and “hiss” find their tools in every search', () => {
    assert.ok(listed('shrink').includes('tool:compress-video'));
    assert.ok(listed('hiss').includes('tool:clean-up-audio'));
    // And in the launcher's own, and so its ⌘K panel's.
    assert.ok(
      rank('shrink', toolItems, undefined, 3).some(
        ({ id }) => id === 'tool:compress-video',
      ),
    );
  });

  test('a word of a description finds a tool, below its name and words', () => {
    assert.ok(listed('proportions').includes('tool:resize-images'));
    const byDescription = matchQuality('proportions', tool('resize-images'));
    assert.ok(byDescription < matchQuality('scale', tool('resize-images')));
    assert.ok(byDescription < matchQuality('resize', tool('resize-images')));
  });

  test('not for three letters or fewer, nor the middle of a word', () => {
    assert.equal(matches('pro', tool('resize-images')), false);
    assert.equal(matches('roportions', tool('resize-images')), false);
  });

  test('nothing without a description is searched by one', () => {
    const app = { title: 'Mail' };
    assert.equal(matchQuality('proportions', app), 0);
  });
});

test('words that say nothing of a tool don’t list tools by their description', () => {
  for (const word of ['with', 'from', 'your', 'into']) {
    const found = rank(word, toolItems, undefined, 60);
    assert.ok(
      found.every(
        (item) => matchQuality(word, { ...item, description: undefined }) > 0,
      ),
      word,
    );
  }
});
