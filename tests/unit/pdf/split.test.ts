import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  blankCuts,
  blankParts,
  cleanCuts,
  everyCuts,
  oddEvenParts,
  outlineCuts,
  outlineParts,
  partsAtCuts,
  sizeCuts,
} from '../../../shared/pdf/split';

const pagesOf = (parts: { pages: number[] }[]) =>
  parts.map((part) => part.pages);

describe('cuts into parts', () => {
  test('no cuts is one part of every page', () => {
    assert.deepEqual(pagesOf(partsAtCuts(3, [])), [[0, 1, 2]]);
  });

  test('cuts start new parts', () => {
    assert.deepEqual(pagesOf(partsAtCuts(5, [2, 4])), [[0, 1], [2, 3], [4]]);
  });

  test('cuts out of order, repeated, at the start or past the end are tidied', () => {
    assert.deepEqual(cleanCuts(5, [4, 0, 2, 2, 5, -1, 1.5, 9]), [2, 4]);
    assert.deepEqual(pagesOf(partsAtCuts(5, [4, 0, 2, 2, 9])), [
      [0, 1],
      [2, 3],
      [4],
    ]);
  });

  test('no pages, no parts', () => {
    assert.deepEqual(partsAtCuts(0, [1]), []);
    assert.deepEqual(partsAtCuts(Number.NaN, []), []);
  });
});

describe('every N pages', () => {
  test('every page', () => {
    assert.deepEqual(everyCuts(4, 1), [1, 2, 3]);
  });

  test('every 3, with what is left at the end', () => {
    assert.deepEqual(everyCuts(10, 3), [3, 6, 9]);
    assert.deepEqual(pagesOf(partsAtCuts(10, everyCuts(10, 3))).at(-1), [9]);
  });

  test('N as big as the PDF, or bigger, is one part', () => {
    assert.deepEqual(everyCuts(4, 4), []);
    assert.deepEqual(everyCuts(4, 40), []);
  });

  test('a count past any PDF is held to what a plan can make', () => {
    assert.equal(everyCuts(1e12, 1).length, 19_999);
  });

  test('N of 0 or less, or not a number, cuts nothing', () => {
    assert.deepEqual(everyCuts(4, 0), []);
    assert.deepEqual(everyCuts(4, -2), []);
    assert.deepEqual(everyCuts(4, Number.NaN), []);
  });
});

describe('by bookmarks', () => {
  const marks = [
    { title: 'Cover', page: 0, level: 1 },
    { title: 'Part One', page: 2, level: 1 },
    { title: 'Chapter 1', page: 2, level: 2 },
    { title: 'Chapter 2', page: 5, level: 2 },
    { title: 'Part Two', page: 8, level: 1 },
    { title: 'Gone', page: 40, level: 1 },
  ];

  test('top level only', () => {
    assert.deepEqual(outlineCuts(10, marks, 1), [
      { at: 0, title: 'Cover' },
      { at: 2, title: 'Part One' },
      { at: 8, title: 'Part Two' },
    ]);
  });

  test('two levels: the first bookmark on a page names it', () => {
    assert.deepEqual(
      outlineParts(10, marks, 2).map((part) => [part.title, part.pages[0]]),
      [
        ['Cover', 0],
        ['Part One', 2],
        ['Chapter 2', 5],
        ['Part Two', 8],
      ],
    );
  });

  test('pages before the first bookmark are a part with no title', () => {
    const parts = outlineParts(6, [{ title: 'Start', page: 3, level: 1 }], 1);
    assert.deepEqual(pagesOf(parts), [
      [0, 1, 2],
      [3, 4, 5],
    ]);
    assert.equal(parts[0].title, undefined);
    assert.equal(parts[1].title, 'Start');
  });

  test('no bookmarks is one part', () => {
    assert.deepEqual(pagesOf(outlineParts(3, [], 1)), [[0, 1, 2]]);
  });

  test('a level below 1 reads as 1', () => {
    assert.equal(outlineCuts(10, marks, 0).length, 3);
  });
});

describe('odd and even pages', () => {
  test('two parts', () => {
    assert.deepEqual(pagesOf(oddEvenParts(5)), [
      [0, 2, 4],
      [1, 3],
    ]);
  });

  test('one page has only odd', () => {
    assert.deepEqual(pagesOf(oddEvenParts(1)), [[0]]);
    assert.deepEqual(oddEvenParts(0), []);
  });
});

describe('by blank pages', () => {
  const B = true;
  const _ = false;

  test('a blank between makes two parts and goes', () => {
    const blank = [_, _, B, _, _];
    assert.deepEqual(blankCuts(5, blank), { cuts: [2], drop: [2] });
    assert.deepEqual(pagesOf(blankParts(5, blank)), [
      [0, 1],
      [3, 4],
    ]);
  });

  test('a run of blanks is one place to cut', () => {
    const blank = [_, B, B, B, _];
    assert.deepEqual(blankCuts(5, blank).cuts, [1]);
    assert.deepEqual(pagesOf(blankParts(5, blank)), [[0], [4]]);
  });

  test('blanks at either end make no empty part', () => {
    const blank = [B, _, _, B];
    assert.deepEqual(blankCuts(4, blank), { cuts: [], drop: [0, 3] });
    assert.deepEqual(pagesOf(blankParts(4, blank)), [[1, 2]]);
  });

  test('every page blank is nothing to save', () => {
    assert.deepEqual(blankParts(3, [B, B, B]), []);
  });

  test('no blanks is one part', () => {
    assert.deepEqual(pagesOf(blankParts(3, [])), [[0, 1, 2]]);
  });
});

describe('by size', () => {
  test('pages fill each part up to the limit', () => {
    assert.deepEqual(sizeCuts([4, 4, 4, 4, 4], 10), { cuts: [2, 4], over: [] });
  });

  test('exactly the limit fits', () => {
    assert.deepEqual(sizeCuts([5, 5, 5], 10).cuts, [2]);
  });

  test('a page heavier than the limit is a part of its own, and said', () => {
    assert.deepEqual(sizeCuts([2, 30, 2], 10), { cuts: [1, 2], over: [1] });
    assert.deepEqual(sizeCuts([30, 30], 10), { cuts: [1], over: [0, 1] });
  });

  test('bad weights count as nothing; a bad limit cuts nothing', () => {
    assert.deepEqual(sizeCuts([Number.NaN, -5, 4], 3), {
      cuts: [2],
      over: [2],
    });
    assert.deepEqual(sizeCuts([1, 2], 0), { cuts: [], over: [] });
    assert.deepEqual(sizeCuts([1, 2], Number.NaN), { cuts: [], over: [] });
  });

  test('no part is ever empty', () => {
    let seed = 9;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (let round = 0; round < 200; round++) {
      const weights = Array.from(
        { length: 1 + Math.floor(random() * 50) },
        () => random() * 20,
      );
      const { cuts } = sizeCuts(weights, 1 + random() * 30);
      for (const part of partsAtCuts(weights.length, cuts))
        assert.ok(part.pages.length > 0);
    }
  });
});
