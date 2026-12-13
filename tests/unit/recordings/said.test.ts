// SPDX-License-Identifier: GPL-3.0-or-later
// Search Recordings' rules: words cut into passages with their moments,
// what was kept read back as untrusted, and what is shown, a page at a
// time.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkItemId } from '../../../shared/launcher/commands';
import {
  hitSubtitle,
  isSaidId,
  MAX_PASSAGE_TEXT,
  MAX_PASSAGES,
  orderHits,
  passagesFromCues,
  passagesFromText,
  passagesFromWords,
  readSaidItem,
  SAID_MORE_ID,
  SAID_MOST,
  SAID_PAGE,
  type SaidHit,
  saidItemId,
  saidSections,
  saidTitle,
  shownCount,
} from '../../../shared/recordings/said';
import type { TimedWord } from '../../../shared/text/words';

/** Words said one after another, a third of a second each. */
const said = (text: string, from = 0, step = 0.3): TimedWord[] =>
  text.split(' ').map((word, at) => ({
    text: word,
    start: from + at * step,
    end: from + at * step + step * 0.8,
  }));

describe('passages from words with times', () => {
  test('a passage starts when its first word does', () => {
    const passages = passagesFromWords({
      words: said('so we agreed to ship on friday'),
      language: 'en',
      engine: 'macos',
    });
    assert.deepEqual(passages, [
      { at: 0, text: 'so we agreed to ship on friday' },
    ]);
  });

  test('a pause, a sentence ending, or too many words starts another', () => {
    const words = [
      ...said('Good morning to you all.'),
      ...said('the budget comes first', 1.5),
      // A pause of more than a second and a half.
      ...said('then the launch', 10),
      ...said(Array.from({ length: 20 }, (_, n) => `w${n}`).join(' '), 20),
    ];
    const passages = passagesFromWords({
      words,
      language: 'en',
      engine: 'whisper-base',
    });
    assert.deepEqual(
      passages.map(({ at }) => at),
      [0, 1.5, 10, 20, 20 + 16 * 0.3],
    );
    assert.equal(passages[0].text, 'Good morning to you all.');
    assert.equal(passages[2].text, 'then the launch');
    assert.equal(passages[3].text.split(' ').length, 16);
  });

  test('a language written without spaces is joined without them', () => {
    const passages = passagesFromWords({
      words: [
        { text: '会议', start: 1, end: 1.4 },
        { text: '开始', start: 1.4, end: 1.8 },
      ],
      language: 'zh-Hans',
      engine: 'macos',
    });
    assert.deepEqual(passages, [{ at: 1, text: '会议开始' }]);
  });

  test('no words, no passages', () => {
    assert.deepEqual(
      passagesFromWords({ words: [], language: 'en', engine: 'macos' }),
      [],
    );
  });
});

describe('passages from transcripts', () => {
  test('a meeting’s lines start at their times', () => {
    const text =
      'Meeting 2026-12-09 at 10.15.32\n\n[0:00:03] Me: Morning, everyone.\n[1:02:09] Others: See you.\n';
    assert.deepEqual(passagesFromText(text), [
      { at: null, text: 'Meeting 2026-12-09 at 10.15.32' },
      { at: 3, text: 'Me: Morning, everyone.' },
      { at: 3729, text: 'Others: See you.' },
    ]);
  });

  test('a transcript’s paragraphs with minutes and seconds', () => {
    assert.deepEqual(passagesFromText('[1:05] Hello there\r\n\r\nNo time'), [
      { at: 65, text: 'Hello there' },
      { at: null, text: 'No time' },
    ]);
  });

  test('a time that isn’t one is part of the words', () => {
    assert.deepEqual(passagesFromText('[0:99:00] odd'), [
      { at: null, text: '[0:99:00] odd' },
    ]);
  });

  test('a long paragraph is cut, each part starting with it', () => {
    const long = `[0:10] ${'word '.repeat(200)}`;
    const passages = passagesFromText(long);
    assert.ok(passages.length > 1);
    for (const passage of passages) {
      assert.equal(passage.at, 10);
      assert.ok(passage.text.length <= MAX_PASSAGE_TEXT);
    }
  });

  test('control characters never reach a passage', () => {
    assert.deepEqual(passagesFromText('a\u0007b\u001bc'), [
      { at: null, text: 'abc' },
    ]);
  });

  test('subtitle cues, one passage to each', () => {
    assert.deepEqual(
      passagesFromCues([
        { start: 1.5, end: 3, text: 'First\nline' },
        { start: 4, end: 5, text: '   ' },
      ]),
      [{ at: 1.5, text: 'First line' }],
    );
  });

  test('no more than the most passages are made', () => {
    const text = 'a\n'.repeat(MAX_PASSAGES + 10);
    assert.equal(passagesFromText(text).length, MAX_PASSAGES);
  });
});

describe('what was kept, read back', () => {
  test('a sound item is read as it was', () => {
    const item = {
      source: 'library',
      title: 'Talk',
      modified: 5,
      passages: [{ at: 1, text: 'hello' }],
    };
    assert.deepEqual(readSaidItem(item), item);
  });

  test('anything else is refused or passed over', () => {
    assert.equal(readSaidItem(null), null);
    assert.equal(readSaidItem([]), null);
    assert.equal(
      readSaidItem({ source: 'disk', title: 'x', modified: 1, passages: [] }),
      null,
    );
    assert.equal(
      readSaidItem({ source: 'library', title: 7, modified: 1, passages: [] }),
      null,
    );
    assert.equal(
      readSaidItem({
        source: 'library',
        title: 'x',
        modified: 1.5,
        passages: [],
      }),
      null,
    );
    assert.deepEqual(
      readSaidItem({
        source: 'history',
        title: 'x',
        modified: 1,
        passages: [
          { at: -1, text: 'bad time' },
          { at: 2, text: 42 },
          'junk',
          { at: Number.NaN, text: 'no time' },
        ],
      })?.passages,
      [
        { at: null, text: 'bad time' },
        { at: null, text: 'no time' },
      ],
    );
  });

  test('a title is kept on one line', () => {
    assert.equal(saidTitle('Two\nlines'), 'Two lines');
    assert.equal(saidTitle('   '), 'Recording');
  });
});

describe('what is shown', () => {
  const hit = (order: number, modified = 1): SaidHit => ({
    title: 'Weekly',
    source: 'library',
    at: order,
    text: `passage ${order}`,
    modified,
    order,
  });

  test('the newest recording first, each one’s in the order said', () => {
    const ordered = orderHits([hit(2, 1), hit(1, 1), hit(5, 9)]);
    assert.deepEqual(
      ordered.map(({ order, modified }) => [modified, order]),
      [
        [9, 5],
        [1, 1],
        [1, 2],
      ],
    );
  });

  test('a page at a time, with a row for more', () => {
    const found = Array.from({ length: 120 }, (_, at) => hit(at));
    let count = 0;
    const hand = () => saidItemId((count += 1));
    const first = saidSections(found, 0, hand)[0].items;
    assert.equal(first.length, SAID_PAGE + 1);
    const more = first.at(-1);
    assert.equal(more?.id, SAID_MORE_ID);
    assert.equal(more?.title, `Show ${SAID_PAGE} More`);
    assert.deepEqual(more?.actions, ['show-more']);
    assert.deepEqual(first[0].actions, ['open-moment', 'leave-out']);
    assert.equal(first[0].subtitle, 'Weekly · 0:00');

    const second = saidSections(found, 1, hand)[0].items;
    assert.equal(second.length, 2 * SAID_PAGE + 1);
    assert.equal(second.at(-1)?.title, 'Show 20 More');

    // The last page has no row for more.
    const last = saidSections(found, 2, hand)[0].items;
    assert.equal(last.length, 120);
    assert.ok(last.every(({ id }) => id !== SAID_MORE_ID));
  });

  test('never more than the most, however many are found', () => {
    assert.equal(shownCount(SAID_MOST + 500, 1000), SAID_MOST);
    const found = Array.from({ length: SAID_MOST + 5 }, (_, at) => hit(at));
    const rows = saidSections(found, 1000, () => saidItemId(1))[0].items;
    assert.equal(rows.length, SAID_MOST);
  });

  test('nothing found shows nothing', () => {
    assert.deepEqual(
      saidSections([], 0, () => 'x'),
      [],
    );
  });

  test('a passage with no time shows only its recording', () => {
    assert.equal(hitSubtitle({ title: 'Talk', at: null }), 'Talk');
    assert.equal(hitSubtitle({ title: 'Talk', at: 3729 }), 'Talk · 1:02:09');
  });

  test('a row’s id is only one main hands out', () => {
    assert.ok(isSaidId(saidItemId(7)));
    assert.ok(isSaidId(SAID_MORE_ID));
    assert.ok(!isSaidId('said:0'));
    assert.ok(!isSaidId('said:/Users/me/Talk.m4a'));
    assert.ok(!isSaidId('said:'));
    // Checked against what main has out: none is known here.
    assert.equal(checkItemId(saidItemId(1), new Set()), null);
    assert.deepEqual(
      checkItemId(saidItemId(1), new Set(), { has: () => true }),
      { kind: 'said', itemId: 'said:1' },
    );
  });
});
