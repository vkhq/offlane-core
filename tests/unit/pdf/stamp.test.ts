// SPDX-License-Identifier: GPL-3.0-or-later
// Page numbers and watermarks, as settings: what each page is numbered,
// where a number sits at each of the nine places, how large a watermark is
// at each angle so it stays on the page, the turn about its middle, and
// the checks of what a page or a job sends, a hostile one's included.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkJob } from '../../../shared/pdf/jobs';
import {
  FIRST_NUMBERS,
  FIRST_WATERMARK,
  MAX_START,
  NUMBER_MARGIN,
  SPOTS,
  type Stamp,
  checkStamp,
  chord,
  middleBox,
  numberText,
  numberedCount,
  numbersOf,
  readStamp,
  spotBox,
  stampWork,
  turnAbout,
  watermarkSize,
  watermarkText,
  watermarked,
  watermarkedCount,
} from '../../../shared/pdf/stamp';

const A4 = [595, 842] as const;
const close = (a: number, b: number, slack = 1e-6) =>
  assert.ok(Math.abs(a - b) <= slack, `${a} is not ${b}`);

describe('page numbers', () => {
  test('are written in each style', () => {
    assert.equal(numberText('plain', 3, 12), '3');
    assert.equal(numberText('page', 3, 12), 'Page 3');
    assert.equal(numberText('of', 3, 12), '3 of 12');
    assert.equal(numberText('page-of', 3, 12), 'Page 3 of 12');
  });

  test('count every page from the start number', () => {
    const numbers = { style: 'of' as const, start: 1, skipFirst: false };
    assert.deepEqual(numbersOf(numbers, 3), ['1 of 3', '2 of 3', '3 of 3']);
    assert.deepEqual(numbersOf({ ...numbers, start: 10 }, 2), [
      '10 of 11',
      '11 of 11',
    ]);
    assert.deepEqual(numbersOf({ ...numbers, start: 0 }, 2), [
      '0 of 1',
      '1 of 1',
    ]);
  });

  test('leave the first page out, the next starting the count', () => {
    const numbers = { style: 'page-of' as const, start: 1, skipFirst: true };
    assert.deepEqual(numbersOf(numbers, 4), [
      null,
      'Page 1 of 3',
      'Page 2 of 3',
      'Page 3 of 3',
    ]);
    assert.equal(numberedCount(numbers, 4), 3);
    // One page with its first skipped has none to number.
    assert.deepEqual(numbersOf(numbers, 1), [null]);
    assert.equal(numberedCount(numbers, 1), 0);
    assert.deepEqual(numbersOf(numbers, 0), []);
    assert.equal(numberedCount(numbers, 0), 0);
  });

  test('sit at each of the nine places, the margin from the near edges', () => {
    const [w, h] = [40, 13.2];
    const want: Record<string, [number, number]> = {
      'top-left': [NUMBER_MARGIN, NUMBER_MARGIN],
      top: [(595 - w) / 2, NUMBER_MARGIN],
      'top-right': [595 - NUMBER_MARGIN - w, NUMBER_MARGIN],
      left: [NUMBER_MARGIN, (842 - h) / 2],
      middle: [(595 - w) / 2, (842 - h) / 2],
      right: [595 - NUMBER_MARGIN - w, (842 - h) / 2],
      'bottom-left': [NUMBER_MARGIN, 842 - NUMBER_MARGIN - h],
      bottom: [(595 - w) / 2, 842 - NUMBER_MARGIN - h],
      'bottom-right': [595 - NUMBER_MARGIN - w, 842 - NUMBER_MARGIN - h],
    };
    for (const spot of SPOTS) {
      const [x, y, bw, bh] = spotBox(spot, A4, w, h);
      close(x, want[spot][0]);
      close(y, want[spot][1]);
      assert.deepEqual([bw, bh], [w, h]);
    }
  });

  test('stay on a page too small for the margin', () => {
    const [x, y, w, h] = spotBox('bottom-right', [100, 60], 20, 8);
    assert.ok(x >= 0 && x + w <= 100 - 9.9);
    assert.ok(y >= 0 && y + h <= 60 - 5.9);
  });
});

describe('watermarks', () => {
  test('span a share of the line across the page at their angle', () => {
    close(chord(A4, 0), 595);
    close(chord(A4, 90), 842);
    close(chord(A4, -90), 842);
    // Corner to corner is as long as it gets.
    const corner = (Math.atan2(842, 595) * 180) / Math.PI;
    close(chord(A4, corner), Math.hypot(595, 842), 1e-6);
  });

  test('stay on the page once turned, at every angle and size', () => {
    for (const size of [A4, [842, 595] as const, [200, 1000] as const]) {
      for (let angle = -90; angle <= 90; angle += 15) {
        for (const aspect of [0.5, 1, 4, 12]) {
          for (const share of [0.1, 0.65, 1]) {
            const [w, h] = watermarkSize(size, aspect, angle, share);
            close(w / h, aspect, 1e-9);
            const r = (angle * Math.PI) / 180;
            const across =
              w * Math.abs(Math.cos(r)) + h * Math.abs(Math.sin(r));
            const down = w * Math.abs(Math.sin(r)) + h * Math.abs(Math.cos(r));
            assert.ok(across <= size[0] + 1e-6, `${angle}° ${aspect}`);
            assert.ok(down <= size[1] + 1e-6, `${angle}° ${aspect}`);
            assert.ok(w <= share * chord(size, angle) + 1e-6);
          }
        }
      }
    }
    // A long line of words spans what was asked, when it fits.
    const [w] = watermarkSize(A4, 10, 45, 0.65);
    close(w, 0.65 * chord(A4, 45), 1e-6);
  });

  test('sit in the middle and turn about it, anticlockwise as seen', () => {
    const box = middleBox(A4, 100, 20);
    assert.deepEqual(box, [247.5, 411, 100, 20]);
    const m = turnAbout(box, 90);
    const at = (x: number, y: number) => [
      x * m[0] + y * m[2] + m[4],
      x * m[1] + y * m[3] + m[5],
    ];
    const [cx, cy] = [297.5, 421];
    const [mx, my] = at(cx, cy);
    close(mx, cx);
    close(my, cy);
    // A point to the right of the middle goes up the page as seen.
    const [rx, ry] = at(cx + 10, cy);
    close(rx, cx);
    close(ry, cy - 10);
    // No turn leaves everything where it was.
    const still = turnAbout(box, 0);
    assert.deepEqual(
      still.map((v) => Math.round(v * 1e9) / 1e9 + 0),
      [1, 0, 0, 1, 0, 0],
    );
  });

  test('go on every page or only those chosen', () => {
    const all = { pages: null };
    assert.ok(watermarked(all, 0) && watermarked(all, 99));
    assert.equal(watermarkedCount(all, 7), 7);
    const some = { pages: [0, 3] };
    assert.ok(watermarked(some, 3) && !watermarked(some, 1));
    assert.equal(watermarkedCount(some, 7), 2);
    assert.equal(watermarkedCount(some, 2), 1);
  });

  test('have their words on one line', () => {
    assert.equal(watermarkText('  Top\n  Secret \t'), 'Top Secret');
    assert.equal(watermarkText('Café'), 'Café');
  });
});

describe('what is sent', () => {
  test('goes and comes back the same', () => {
    for (const stamp of [
      FIRST_NUMBERS,
      FIRST_WATERMARK,
      { ...FIRST_WATERMARK, text: '', pages: [2, 0] },
    ] as Stamp[]) {
      const back = readStamp(stampWork(stamp));
      assert.ok(back);
      assert.deepEqual(
        back,
        stamp.kind === 'watermark' && stamp.pages
          ? { ...stamp, pages: [...stamp.pages].sort((a, b) => a - b) }
          : stamp,
      );
    }
  });

  test('is built afresh, with nothing else that came with it', () => {
    const sent = { ...FIRST_NUMBERS, path: '/etc/passwd' };
    assert.deepEqual(checkStamp(sent), FIRST_NUMBERS);
    assert.ok(!('path' in (checkStamp(sent) ?? {})));
  });

  test('turns away what a hostile page might send', () => {
    const bad: unknown[] = [
      null,
      'numbers',
      [],
      { kind: 'other' },
      { ...FIRST_NUMBERS, spot: 'outside' },
      { ...FIRST_NUMBERS, style: 'roman' },
      { ...FIRST_NUMBERS, start: -1 },
      { ...FIRST_NUMBERS, start: MAX_START + 1 },
      { ...FIRST_NUMBERS, start: 1.5 },
      { ...FIRST_NUMBERS, skipFirst: 'yes' },
      { ...FIRST_NUMBERS, size: 0 },
      { ...FIRST_NUMBERS, size: 500 },
      { ...FIRST_NUMBERS, size: Number.NaN },
      { ...FIRST_WATERMARK, text: 'x'.repeat(101) },
      { ...FIRST_WATERMARK, text: ' padded ' },
      { ...FIRST_WATERMARK, text: 'two\nlines' },
      { ...FIRST_WATERMARK, text: 7 },
      { ...FIRST_WATERMARK, angle: 91 },
      { ...FIRST_WATERMARK, angle: Number.POSITIVE_INFINITY },
      { ...FIRST_WATERMARK, opacity: 0 },
      { ...FIRST_WATERMARK, opacity: 1.5 },
      { ...FIRST_WATERMARK, share: 0 },
      { ...FIRST_WATERMARK, share: 2 },
      { ...FIRST_WATERMARK, pages: [] },
      { ...FIRST_WATERMARK, pages: [1, 1] },
      { ...FIRST_WATERMARK, pages: [-1] },
      { ...FIRST_WATERMARK, pages: [0.5] },
      { ...FIRST_WATERMARK, pages: [20_000] },
      { ...FIRST_WATERMARK, pages: 'all' },
      { ...FIRST_WATERMARK, pages: undefined },
      // A getter that throws is as wrong as any other bad shape.
      Object.defineProperty({ ...FIRST_NUMBERS }, 'spot', {
        get() {
          throw new Error('no');
        },
        enumerable: true,
      }),
    ];
    bad.forEach((raw, i) => assert.equal(checkStamp(raw), null, `case ${i}`));
    assert.equal(readStamp('{'), null);
    assert.equal(readStamp(''), null);
    assert.equal(readStamp(5), null);
    assert.equal(readStamp('x'.repeat(600 * 1024)), null);
  });

  test('a job carries a picture only for a picture watermark', () => {
    const input = '/Users/someone/In.pdf';
    const picture = '/Users/someone/.work/logo.png';
    const words = { kind: 'stamp', input, stamp: FIRST_WATERMARK };
    const drawn = { ...words, stamp: { ...FIRST_WATERMARK, text: '' } };
    assert.deepEqual(checkJob(words), words);
    assert.deepEqual(checkJob({ ...drawn, picture }), { ...drawn, picture });
    // Words with a picture, a picture with none, numbers with one.
    assert.equal(checkJob({ ...words, picture }), null);
    assert.equal(checkJob(drawn), null);
    assert.equal(
      checkJob({ kind: 'stamp', input, stamp: FIRST_NUMBERS, picture }),
      null,
    );
    assert.equal(checkJob({ ...drawn, picture: '../logo.png' }), null);
    assert.equal(checkJob({ ...words, input: 'relative.pdf' }), null);
    assert.equal(checkJob({ ...words, stamp: { kind: 'numbers' } }), null);
  });
});
