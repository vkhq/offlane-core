// How characters become words, how searches match, which pages are searched
// first, what looks blank or scanned, and the checks main makes of what the
// reader says about text, bookmarks and fields.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type Box,
  MAX_HITS,
  MAX_OUTLINE_DEPTH,
  MAX_WORDS,
  type ReadBlock,
  type ReadLine,
  checkFields,
  checkOutline,
  checkPageText,
  checkSearchPart,
  findIn,
  fold,
  inPageOrder,
  inkShare,
  joinWords,
  looksBlank,
  looksScanned,
  nearPage,
  plainWords,
  searchFor,
  told,
  wordsOf,
} from '../../../shared/pdf/text';

/** A line of text starting at `x`, `y`: each character 10 points wide and
 *  20 high, spaces included. */
function line(text: string, x = 0, y = 0): ReadLine {
  return [...text].map((c, i) => ({ c, box: [x + i * 10, y, 10, 20] }));
}

/** Words from blocks of lines given as text, each line 30 points below the
 *  last. */
function words(...blocks: string[][]) {
  let y = 0;
  const read: ReadBlock[] = blocks.map((lines) =>
    lines.map((text) => {
      const one = line(text, 0, y);
      y += 30;
      return one;
    }),
  );
  return wordsOf(read);
}

describe('words', () => {
  test('are runs between spaces, with boxes around their characters', () => {
    const found = words(['Lease  for  the'], ['flat']);
    assert.deepEqual(
      found.map((word) => [word.text, word.line, word.block]),
      [
        ['Lease', 0, 0],
        ['for', 0, 0],
        ['the', 0, 0],
        ['flat', 1, 1],
      ],
    );
    assert.deepEqual(found[1].box, [70, 0, 30, 20]);
    assert.deepEqual(plainWords(found)[1], {
      text: 'for',
      box: [70, 0, 30, 20],
      line: 0,
      block: 0,
      hyphen: false,
    });
    assert.ok(!('chars' in plainWords(found)[0]));
  });

  test('empty lines and blocks are not counted', () => {
    const found = words(['', '   '], ['one'], [], ['two', '', 'three']);
    assert.deepEqual(
      found.map((word) => [word.text, word.line, word.block]),
      [
        ['one', 0, 0],
        ['two', 1, 1],
        ['three', 2, 1],
      ],
    );
  });

  test('a hyphen at the end of a line joins a word that goes on in small letters', () => {
    const found = words(
      ['an exam-', 'ple of', 'Anglo-', 'Saxon 1-', '2 re-'],
      ['cover'],
    );
    const hyphens = found.filter((word) => word.hyphen).map((w) => w.text);
    // Not before a capital, after a number, or into another block.
    assert.deepEqual(hyphens, ['exam-']);
    assert.equal(
      joinWords(found),
      'an example of Anglo- Saxon 1- 2 re-\ncover',
    );
  });

  test('a soft hyphen always joins, and a lone dash never does', () => {
    const found = words(['Na\u00AD', 'Tion -', 'next']);
    assert.deepEqual(
      found.map((word) => word.hyphen),
      [true, false, false, false],
    );
    assert.equal(joinWords(found), 'NaTion - next');
  });

  test('controls and marks that reorder text are never told', () => {
    const found = words(['ab\u202Ecd\u0007e \u2066x\ty']);
    assert.deepEqual(
      found.map((word) => word.text),
      ['abcde', 'x', 'y'],
    );
    assert.equal(told('a\u202Eb\u0000c\u2069'), 'abc');
    // Joiners some scripts need are kept.
    assert.equal(told('م\u200Cی'), 'م\u200Cی');
  });

  test('a long word is cut by its length, letters of two units counted so', () => {
    const [word] = wordsOf([[line('\u{1D400}'.repeat(600))]]);
    assert.equal(word.text.length, 1_000);
    assert.equal(word.chars.length, 500);
  });

  test('a page of many characters stops at the most words', () => {
    const many = Array.from({ length: MAX_WORDS + 10 }, () => 'a').join(' ');
    assert.equal(wordsOf([[line(many)]]).length, MAX_WORDS);
  });

  test('a character with a box no page could have is left out', () => {
    const found = wordsOf([
      [
        [
          { c: 'o', box: [0, 0, 10, 20] },
          { c: 'k', box: [Number.NaN, 0, 10, 20] },
        ],
      ],
    ]);
    assert.deepEqual(
      found.map((word) => word.text),
      ['o'],
    );
  });
});

describe('searching', () => {
  test('case, accents, ligatures and curly quotes make no difference', () => {
    assert.equal(fold('Café ÉTÉ'), 'cafe ete');
    assert.equal(fold('\uFB01nd \uFB02ow'), 'find flow');
    assert.equal(fold('İstanbul'), 'istanbul');
    assert.equal(fold('it’s “so”'), 'it\'s "so"');
    assert.equal(searchFor('  The\n  Lease  '), 'the lease');
    assert.equal(searchFor(' \u202E '), '');
  });

  test('finds words across lines, with a box for each line', () => {
    const found = words(['the Lease', 'Term ends'], ['lease']);
    const hits = findIn(found, searchFor('lease term'), 4);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].page, 4);
    assert.deepEqual(hits[0].boxes, [
      [40, 0, 50, 20],
      [0, 30, 40, 20],
    ]);
    assert.equal(findIn(found, 'lease', 0).length, 2);
  });

  test('the box is around only the letters that matched', () => {
    const hits = findIn(words(['another']), 'the', 0);
    assert.deepEqual(hits[0].boxes, [[30, 0, 30, 20]]);
  });

  test('a word broken by a hyphen is found whole', () => {
    const found = words(['an exam-', 'ple']);
    const hits = findIn(found, 'example', 0);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].boxes.length, 2);
    assert.deepEqual(findIn(found, 'exam-', 0), []);
  });

  test('a character that folds into several is boxed once', () => {
    const hits = findIn(
      wordsOf([[[{ c: '\uFB01', box: [0, 0, 12, 20] }, ...line('nd', 12)]]]),
      'find',
      0,
    );
    assert.deepEqual(hits[0].boxes, [[0, 0, 32, 20]]);
  });

  test('stops at the most it may find', () => {
    const found = words(['aa aa aa aa']);
    assert.equal(findIn(found, 'aa', 0, 3).length, 3);
    assert.equal(findIn(found, 'aa', 0, 0).length, 0);
    assert.equal(findIn(found, '', 0).length, 0);
    // Matches don't overlap.
    assert.equal(findIn(words(['aaaa']), 'aa', 0).length, 2);
  });

  test('pages near the one shown are searched first, each once', () => {
    assert.deepEqual(
      Array.from({ length: 7 }, (_, k) => nearPage(2, 7, k)),
      [2, 3, 1, 4, 0, 5, 6],
    );
    assert.deepEqual(
      Array.from({ length: 5 }, (_, k) => nearPage(4, 5, k)),
      [4, 3, 2, 1, 0],
    );
    assert.equal(nearPage(0, 3, 3), null);
    assert.equal(nearPage(9, 3, 0), 2);
    assert.equal(nearPage(0, 0, 0), null);
    for (let count = 1; count < 30; count++) {
      for (let from = 0; from < count; from++) {
        const order = Array.from({ length: count }, (_, k) =>
          nearPage(from, count, k),
        );
        assert.deepEqual(
          [...order].sort((a, b) => a! - b!),
          Array.from({ length: count }, (_, k) => k),
        );
        assert.equal(order[0], from);
      }
    }
  });

  test('hits are given in page order, the order on a page kept', () => {
    const hit = (page: number, x: number) => ({
      page,
      boxes: [[x, 0, 1, 1] as Box],
    });
    assert.deepEqual(inPageOrder([hit(3, 1), hit(1, 1), hit(3, 0)]), [
      hit(1, 1),
      hit(3, 1),
      hit(3, 0),
    ]);
  });
});

describe('blank and scanned pages', () => {
  test('a page is blank with no words and under half a percent of ink', () => {
    const white = new Uint8Array(1000).fill(255);
    assert.equal(inkShare(white), 0);
    const speck = white.slice();
    speck.fill(0, 0, 4);
    assert.equal(inkShare(speck), 0.004);
    assert.ok(looksBlank(0, inkShare(speck)));
    speck.fill(0, 0, 5);
    assert.ok(!looksBlank(0, inkShare(speck)));
    assert.ok(!looksBlank(1, 0));
    assert.equal(inkShare(new Uint8Array(0)), 0);
  });

  test('a page mostly covered by pictures looks scanned', () => {
    assert.ok(looksScanned([[0, 0, 612, 792]], 612, 792));
    assert.ok(!looksScanned([[0, 0, 300, 792]], 612, 792));
    // Two pictures over the same half are counted once.
    assert.ok(
      !looksScanned(
        [
          [0, 0, 300, 792],
          [0, 0, 300, 792],
        ],
        612,
        792,
      ),
    );
    assert.ok(
      looksScanned(
        [
          [0, 0, 400, 792],
          [300, 0, 312, 792],
        ],
        612,
        792,
      ),
    );
    assert.ok(!looksScanned([], 612, 792));
    // Many small pictures over the whole page cover it, and are quick.
    const tiles: Box[] = [];
    for (let y = 0; y < 792; y += 4)
      for (let x = 0; x < 612; x += 4) tiles.push([x, y, 4, 4]);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const started = performance.now();
      assert.ok(looksScanned(tiles, 612, 792));
      best = Math.min(best, performance.now() - started);
    }
    assert.ok(best < 200, `${best} ms`);
    assert.ok(!looksScanned([[Number.NaN, 0, 612, 792]], 612, 792));
    assert.ok(!looksScanned([[0, 0, 10, 10]], 0, 0));
  });
});

describe('checking what the reader says', () => {
  const word = (text: string, line = 0, block = 0) => ({
    text,
    box: [1, 2, 3, 4],
    line,
    block,
    hyphen: false,
  });
  const text = (words: unknown[], more: object = {}) => ({
    page: 2,
    words,
    blank: false,
    scanned: false,
    ...more,
  });

  test('a page’s text is built afresh, with nothing else on it', () => {
    const checked = checkPageText(
      text([{ ...word('a'), extra: '/Users/x' }, word('b', 1, 1)], {
        path: '/x',
      }),
      2,
    );
    assert.deepEqual(checked, {
      page: 2,
      words: [
        { text: 'a', box: [1, 2, 3, 4], line: 0, block: 0, hyphen: false },
        { text: 'b', box: [1, 2, 3, 4], line: 1, block: 1, hyphen: false },
      ],
      blank: false,
      scanned: false,
    });
  });

  test('a page’s text of the wrong shape is refused', () => {
    for (const bad of [
      text([word('a')], { page: 3 }),
      text([word('')]),
      text([word('a\u202E')]),
      text([{ ...word('a'), box: [0, 0, -1, 1] }]),
      text([{ ...word('a'), box: [0, 0, 1] }]),
      text([word('a', 1)]),
      text([word('a'), word('b', 3)]),
      text([word('a'), word('b', 0, 2)]),
      text([word('a')], { blank: true }),
      text([word('x'.repeat(1_001))]),
      text('words' as never),
      null,
    ]) {
      assert.equal(checkPageText(bad, 2), null, JSON.stringify(bad));
    }
    assert.equal(checkPageText(text([]), 2, 2), null);
  });

  test('a search part must get further than it started', () => {
    const hit = { page: 1, boxes: [[1, 2, 3, 4]] };
    assert.deepEqual(checkSearchPart({ hits: [hit], next: 5 }, 4), {
      hits: [hit],
      next: 5,
    });
    assert.deepEqual(checkSearchPart({ hits: [], next: null }, 4), {
      hits: [],
      next: null,
    });
    for (const bad of [
      { hits: [], next: 4 },
      { hits: [], next: 4.5 },
      { hits: [], next: 20_001 },
      { hits: [{ page: 1, boxes: [] }], next: null },
      { hits: [{ page: -1, boxes: [[1, 2, 3, 4]] }], next: null },
      { hits: Array(MAX_HITS + 1).fill(hit), next: null },
      { hits: 'x', next: null },
    ]) {
      assert.equal(checkSearchPart(bad, 4), null, JSON.stringify(bad));
    }
  });

  test('bookmarks are checked all the way down', () => {
    const item = (title: string, down: unknown[] = [], page: unknown = 0) => ({
      title,
      page,
      open: false,
      down,
      uri: 'https://example.com/',
    });
    assert.deepEqual(checkOutline([item('One', [item('Two', [], null)])]), [
      {
        title: 'One',
        page: 0,
        open: false,
        down: [{ title: 'Two', page: null, open: false, down: [] }],
      },
    ]);
    assert.equal(checkOutline([item('One', [item('\u202E')])]), null);
    assert.equal(checkOutline([item('One', [], 3)], 3), null);
    assert.equal(checkOutline([item('One', 'x' as never)]), null);
    // As deep as allowed, but no deeper.
    let deep: unknown[] = [];
    for (let depth = 0; depth <= MAX_OUTLINE_DEPTH; depth++)
      deep = [item('d', deep)];
    assert.ok(checkOutline(deep));
    assert.equal(checkOutline([item('d', deep)]), null);
  });

  test('fields are checked by kind', () => {
    const field = (more: object = {}) => ({
      name: 'Name',
      kind: 'text',
      page: 0,
      box: [1, 2, 3, 4],
      value: 'Typed',
      choices: [],
      option: null,
      readOnly: false,
      needed: true,
      multiline: false,
      maxLength: null,
      ...more,
    });
    assert.deepEqual(checkFields([field({ script: 'x' })]), [field()]);
    assert.ok(checkFields([field({ kind: 'tick', value: true })]));
    assert.ok(
      checkFields([field({ kind: 'list', value: ['a'], choices: ['a'] })]),
    );
    for (const bad of [
      field({ kind: 'button' }),
      field({ kind: 'tick', value: 'Yes' }),
      field({ kind: 'list', value: 'a' }),
      field({ name: 'a\u202Eb' }),
      field({ maxLength: 0 }),
      field({ page: 1.5 }),
      field({ box: null }),
    ]) {
      assert.equal(checkFields([bad]), null, JSON.stringify(bad));
    }
    assert.equal(checkFields('x'), null);
  });
});
