import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  MAX_RANGE_TEXT,
  type RangeContext,
  parseRanges,
  rangeText,
} from '../../../shared/pdf/ranges';

const ten: RangeContext = { count: 10 };

/** Pages as people count them, from a range that must read. */
function pages(text: string, context: RangeContext = ten) {
  const read = parseRanges(text, context);
  assert.ok(read.ok, `${text}: ${!read.ok && read.problem.message}`);
  return read.pages.map((page) => page + 1);
}

function problem(text: string, context: RangeContext = ten) {
  const read = parseRanges(text, context);
  assert.equal(read.ok, false, text);
  return (read as Extract<typeof read, { ok: false }>).problem;
}

describe('reading a range a person typed', () => {
  test('single pages, in the order typed', () => {
    assert.deepEqual(pages('3'), [3]);
    assert.deepEqual(pages('5, 1, 3'), [5, 1, 3]);
    assert.deepEqual(pages('5;1;3'), [5, 1, 3]);
  });

  test('a page named twice is there once, where it was first', () => {
    assert.deepEqual(pages('2, 1-3, 2'), [2, 1, 3]);
  });

  test('runs, open at either end', () => {
    assert.deepEqual(pages('1-3'), [1, 2, 3]);
    assert.deepEqual(pages('8-'), [8, 9, 10]);
    assert.deepEqual(pages('-4'), [1, 2, 3, 4]);
    assert.deepEqual(pages('1-3, 5, 8-'), [1, 2, 3, 5, 8, 9, 10]);
  });

  test('backwards runs go backwards', () => {
    assert.deepEqual(pages('10-7'), [10, 9, 8, 7]);
  });

  test('a run of one page', () => {
    assert.deepEqual(pages('4-4'), [4]);
  });

  test('last and first, alone and in runs', () => {
    assert.deepEqual(pages('last'), [10]);
    assert.deepEqual(pages('LAST'), [10]);
    assert.deepEqual(pages('8-last'), [8, 9, 10]);
    assert.deepEqual(pages('last-8'), [10, 9, 8]);
    assert.deepEqual(pages('first-2'), [1, 2]);
  });

  test('odd, even and all', () => {
    assert.deepEqual(pages('odd'), [1, 3, 5, 7, 9]);
    assert.deepEqual(pages('Even'), [2, 4, 6, 8, 10]);
    assert.deepEqual(pages('all'), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.deepEqual(pages('even', { count: 1 }), []);
  });

  test('every kind of dash a Mac might type', () => {
    for (const dash of ['-', '‐', '‒', '–', '—', '−']) {
      assert.deepEqual(pages(`2${dash}4`), [2, 3, 4], dash);
    }
  });

  test('spaces anywhere, and spaces between pages', () => {
    assert.deepEqual(pages('  1 - 3 ,  5 '), [1, 2, 3, 5]);
    assert.deepEqual(pages('1 3 5'), [1, 3, 5]);
    assert.deepEqual(pages('1\t3\n5'), [1, 3, 5]);
  });

  test('empty parts and empty text name nothing', () => {
    assert.deepEqual(pages(''), []);
    assert.deepEqual(pages('   '), []);
    assert.deepEqual(pages(',,1,,'), [1]);
  });

  test('leading zeros', () => {
    assert.deepEqual(pages('007'), [7]);
  });

  test('# always means a page by its place', () => {
    assert.deepEqual(pages('#3'), [3]);
    assert.deepEqual(pages('#2-#4'), [2, 3, 4]);
  });

  test('a page past the end says which and where the end is', () => {
    const wrong = problem('1-3, 12');
    assert.equal(wrong.part, '12');
    assert.equal(wrong.message, 'There’s no page 12: the last is 10.');
    assert.equal('1-3, 12'.slice(wrong.from, wrong.to), '12');
  });

  test('a run past the end is wrong, not cut short', () => {
    const wrong = problem('8-12');
    assert.equal(wrong.part, '8-12');
    assert.match(wrong.message, /no page 12/);
  });

  test('page 0', () => {
    assert.equal(problem('0').message, 'Pages start at 1.');
    assert.equal(problem('0-3').message, 'Pages start at 1.');
  });

  test('words that aren’t pages', () => {
    const wrong = problem('1, two, 3');
    assert.equal(wrong.part, 'two');
    assert.equal(wrong.message, '“two” isn’t a page number.');
    assert.equal(wrong.from, 3);
    assert.equal(wrong.to, 6);
  });

  test('the wrong word among spaced pages is the one said', () => {
    const text = '1 3 x 5';
    const wrong = problem(text);
    assert.equal(wrong.part, 'x');
    assert.equal(text.slice(wrong.from, wrong.to), 'x');
  });

  test('a dash alone', () => {
    assert.equal(problem('-').message, 'A range needs a page at one end.');
    assert.equal(problem(' – ').part, '–');
  });

  test('negative numbers and decimals', () => {
    assert.ok(problem('1.5'));
    assert.ok(problem('--3'));
    assert.ok(problem('3--'));
  });

  test('a huge number is past the end, not a crash', () => {
    assert.match(problem('99999999999999999999999').message, /no page/);
  });

  test('a PDF with no pages', () => {
    const none = { count: 0 };
    assert.deepEqual(pages('', none), []);
    assert.deepEqual(pages('odd', none), []);
    assert.deepEqual(pages('all', none), []);
    assert.equal(problem('1', none).message, 'There are no pages.');
    assert.equal(problem('last', none).message, 'There are no pages.');
    assert.equal(problem('3-', none).message, 'There are no pages.');
  });

  test('text too long to be typed is refused whole', () => {
    const text = '1,'.repeat(MAX_RANGE_TEXT);
    const wrong = problem(text);
    assert.equal(wrong.from, 0);
    assert.equal(wrong.to, text.length);
  });

  test('a bad count is read as no pages', () => {
    assert.deepEqual(pages('', { count: Number.NaN }), []);
    assert.ok(problem('1', { count: -3 }));
  });

  test('a count past any PDF is held to what a plan can make', () => {
    const read = parseRanges('all', { count: 1e12 });
    assert.ok(read.ok);
    assert.equal(read.pages.length, 20_000);
  });

  test('many runs over many pages stay quick', () => {
    const big = { count: 20_000 };
    const text = Array.from({ length: 400 }, () => '1-20000').join(',');
    const started = performance.now();
    const read = parseRanges(text, big);
    assert.ok(read.ok);
    assert.equal(read.pages.length, 20_000);
    assert.ok(performance.now() - started < 500);
  });
});

describe('ranges with the PDF’s own labels', () => {
  // Front matter in roman numerals, then the book from 1, then an appendix.
  const book: RangeContext = {
    count: 9,
    labels: ['i', 'ii', 'iii', '1', '2', '3', '4', 'A-1', 'A-2'],
  };

  test('a label names its page', () => {
    assert.deepEqual(pages('ii', book), [2]);
    assert.deepEqual(pages('II', book), [2]);
  });

  test('a number is read as the label shown under the page', () => {
    assert.deepEqual(pages('1', book), [4]);
    assert.deepEqual(pages('1-3', book), [4, 5, 6]);
  });

  test('# reads past the labels to the place', () => {
    assert.deepEqual(pages('#1', book), [1]);
  });

  test('runs between labels, and labels with a dash in them', () => {
    assert.deepEqual(pages('iii-2', book), [3, 4, 5]);
    assert.deepEqual(pages('A-1', book), [8]);
    assert.deepEqual(pages('A-1-A-2', book), [8, 9]);
    assert.deepEqual(pages('4-A-2', book), [7, 8, 9]);
  });

  test('a number with no label falls back to the place', () => {
    assert.deepEqual(pages('9', book), [9]);
  });

  test('a label that isn’t there', () => {
    assert.equal(problem('iv', book).message, '“iv” isn’t a page number.');
  });

  test('labels past the pages counted are ignored', () => {
    assert.equal(
      problem('x', { count: 2, labels: ['a', 'b', 'x'] }).message,
      '“x” isn’t a page number.',
    );
  });
});

describe('writing a selection back as a range', () => {
  test('runs are joined and single pages stand alone', () => {
    assert.equal(rangeText([0, 1, 2, 7, 9], ten), '1-3, 8, 10');
  });

  test('order and repeats don’t matter', () => {
    assert.equal(rangeText([5, 4, 4, 3], ten), '4-6');
  });

  test('nothing, and pages that aren’t there, give nothing', () => {
    assert.equal(rangeText([], ten), '');
    assert.equal(rangeText([-1, 10, 2.5, Number.NaN], ten), '');
  });

  test('labels are used when the PDF has them', () => {
    const book = { count: 6, labels: ['i', 'ii', 'iii', '1', '2', '3'] };
    assert.equal(rangeText([0, 1, 3, 4, 5], book), 'i-ii, 1-3');
  });

  test('a label shared by two pages, or holding a comma, isn’t used', () => {
    const odd = { count: 4, labels: ['a', 'a', 'b,c', 'd'] };
    assert.equal(rangeText([1], odd), '2');
    assert.equal(rangeText([2], odd), '3');
    assert.equal(rangeText([3], odd), 'd');
  });

  test('a label with characters that turn text around isn’t written', () => {
    const hostile = { count: 2, labels: ['\u202E3-1', 'b'] };
    assert.equal(rangeText([0, 1], hostile), '1-b');
  });

  test('a number another page’s label would take is written with #', () => {
    const book = { count: 4, labels: ['x', 'y', '1', 'z'] };
    // Page 1 by place has the label "x"; "1" is page 3's label.
    assert.deepEqual(pages(rangeText([2], book), book), [3]);
    assert.equal(rangeText([2], book), '1');
  });

  test('what is written reads back as the same pages', () => {
    const contexts: RangeContext[] = [
      ten,
      { count: 30 },
      { count: 8, labels: ['i', 'ii', '1', '2', '3', '4', 'A-1', 'A-2'] },
      { count: 6, labels: ['3', '2', '1', 'a', 'a', ''] },
    ];
    let seed = 7;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    for (const context of contexts) {
      for (let round = 0; round < 200; round++) {
        const chosen = [];
        for (let page = 0; page < context.count; page++) {
          if (random() < 0.4) chosen.push(page);
        }
        const text = rangeText(chosen, context);
        const read = parseRanges(text, context);
        assert.ok(read.ok, text);
        assert.deepEqual(
          [...read.pages].sort((a, b) => a - b),
          chosen,
          `${text} in ${JSON.stringify(context)}`,
        );
      }
    }
  });
});

describe('ranges never throw', () => {
  test('10,000 random strings', () => {
    const alphabet =
      '0123456789-–—,; #lastoddevenalfirstxivAé\u202E\n\t.\u0000😀';
    let seed = 42;
    const random = () => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const labels = ['i', 'ii', 'A-1', '1', '', 'last'];
    for (let round = 0; round < 10_000; round++) {
      let text = '';
      const length = Math.floor(random() * 30);
      for (let i = 0; i < length; i++) {
        text += [...alphabet][Math.floor(random() * [...alphabet].length)];
      }
      const count = Math.floor(random() * 12);
      const context = round % 2 ? { count } : { count, labels };
      const read = parseRanges(text, context);
      if (read.ok) {
        for (const page of read.pages) {
          assert.ok(Number.isInteger(page) && page >= 0 && page < count, text);
        }
        assert.equal(new Set(read.pages).size, read.pages.length);
      } else {
        assert.ok(read.problem.message.length > 0);
        assert.ok(read.problem.from >= 0 && read.problem.to <= text.length);
      }
    }
  });

  test('values that aren’t text', () => {
    for (const value of [undefined, null, 5, {}, []]) {
      const read = parseRanges(value as unknown as string, ten);
      assert.deepEqual(read, { ok: true, pages: [] });
    }
  });
});
