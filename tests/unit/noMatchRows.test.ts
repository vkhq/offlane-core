// SPDX-License-Identifier: GPL-3.0-or-later
// The rows offered for whatever was typed, chosen and ordered in Settings ›
// Launcher.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  arrangeFallbacks,
  checkNoMatchRows,
  DEFAULT_NO_MATCH,
  fallbackItems,
  isNoMatchId,
  MAX_NO_MATCH,
  noMatchChoices,
  readNoMatchRows,
} from '../../shared/launcher/fallbacks';
import { scriptFallbackItemId } from '../../shared/launcher/scripts';

const script = (letter: string, title: string) => ({
  id: scriptFallbackItemId(letter.repeat(32)),
  title,
});
const rows = [...fallbackItems, script('a', 'Shout'), script('b', 'Count')];
const ids = (list: readonly { id: string }[]) => list.map(({ id }) => id);
const all = ids(rows);

describe('arranging the rows', () => {
  test('as it starts: every row, ours first, then the scripts', () => {
    assert.deepEqual(ids(arrangeFallbacks(rows, DEFAULT_NO_MATCH)), all);
  });

  test('those ordered come first, in that order, then the rest as they were', () => {
    const order = [script('b', '').id, 'fallback:wikipedia'];
    assert.deepEqual(ids(arrangeFallbacks(rows, { order, hidden: [] })), [
      ...order,
      ...all.filter((id) => !order.includes(id)),
    ]);
  });

  test('those hidden are left out, ordered or not', () => {
    const arranged = arrangeFallbacks(rows, {
      order: ['fallback:maps', 'fallback:google'],
      hidden: ['fallback:google', 'fallback:youtube', script('a', '').id],
    });
    assert.deepEqual(ids(arranged), [
      'fallback:maps',
      'fallback:files',
      'fallback:define',
      'fallback:duckduckgo',
      'fallback:wikipedia',
      script('b', '').id,
    ]);
  });

  test('a row that is gone is passed over, and one named twice is listed once', () => {
    const gone = script('c', '').id;
    const arranged = arrangeFallbacks(rows, {
      order: [gone, 'fallback:maps', 'fallback:maps'],
      hidden: [gone],
    });
    assert.deepEqual(ids(arranged), [
      'fallback:maps',
      ...all.filter((id) => id !== 'fallback:maps'),
    ]);
  });

  test('a script added since follows those ordered', () => {
    const order = [...all].reverse();
    const added = script('d', 'New');
    const arranged = arrangeFallbacks([...rows, added], { order, hidden: [] });
    assert.deepEqual(ids(arranged), [...order, added.id]);
  });

  test('every row hidden leaves none', () => {
    assert.deepEqual(arrangeFallbacks(rows, { order: [], hidden: all }), []);
  });
});

describe('the rows as Settings lists them', () => {
  test('all of them in the order kept, each with whether it is listed', () => {
    const choices = noMatchChoices(rows, {
      order: ['fallback:maps'],
      hidden: ['fallback:maps', 'fallback:google'],
    });
    assert.deepEqual(ids(choices), [
      'fallback:maps',
      ...all.filter((id) => id !== 'fallback:maps'),
    ]);
    assert.deepEqual(
      choices.filter(({ shown }) => !shown).map(({ id }) => id),
      ['fallback:maps', 'fallback:google'],
    );
    assert.deepEqual(choices[0], {
      id: 'fallback:maps',
      title: 'Search Maps',
      shown: false,
    });
  });
});

describe('a change to the rows, from a client', () => {
  test('either list, or both, of row ids, each id once', () => {
    assert.deepEqual(checkNoMatchRows({}), {});
    assert.deepEqual(checkNoMatchRows({ hidden: ['fallback:google'] }), {
      hidden: ['fallback:google'],
    });
    assert.deepEqual(
      checkNoMatchRows({
        order: ['fallback:maps', script('a', '').id, 'fallback:maps'],
        hidden: [],
      }),
      { order: ['fallback:maps', script('a', '').id], hidden: [] },
    );
  });

  test('anything else is refused', () => {
    const bad: unknown[] = [
      null,
      'fallback:google',
      ['fallback:google'],
      { order: 'fallback:google' },
      { order: [1] },
      { hidden: ['tool:compress-video'] },
      { hidden: ['fallback:'] },
      { hidden: ['fallback:Google'] },
      { hidden: ['fallback:script:xyz'] },
      { hidden: ['fallback:google\n'] },
      { hidden: [`fallback:${'a'.repeat(33)}`] },
      { shown: ['fallback:google'] },
      {
        order: Array.from({ length: MAX_NO_MATCH + 1 }, () => 'fallback:maps'),
      },
    ];
    for (const change of bad) {
      assert.throws(() => checkNoMatchRows(change), JSON.stringify(change));
    }
  });

  test('a row id is one of ours or a script’s, and nothing else', () => {
    for (const row of rows) assert.equal(isNoMatchId(row.id), true, row.id);
    for (const not of ['script:' + 'a'.repeat(32), 'fallback', '', 7, null]) {
      assert.equal(isNoMatchId(not), false, String(not));
    }
  });
});

describe('the rows as kept on disk', () => {
  test('a list that isn’t one of row ids is as it starts, the other kept', () => {
    assert.deepEqual(readNoMatchRows(undefined), { order: [], hidden: [] });
    assert.deepEqual(readNoMatchRows('all'), { order: [], hidden: [] });
    assert.deepEqual(readNoMatchRows([]), { order: [], hidden: [] });
    assert.deepEqual(
      readNoMatchRows({ order: ['fallback:maps'], hidden: ['../etc'] }),
      { order: ['fallback:maps'], hidden: [] },
    );
    assert.deepEqual(
      readNoMatchRows({
        order: 7,
        hidden: ['fallback:maps', 'fallback:maps'],
      }),
      { order: [], hidden: ['fallback:maps'] },
    );
  });
});
