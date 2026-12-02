import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type DeskDoc,
  factsLine,
  unchangedLine,
} from '../../../shared/pdf/desk';
import { checkJob } from '../../../shared/pdf/jobs';
import {
  MARGINS,
  MAX_SHEET_SIDE,
  MIN_SHEET_SIDE,
  type Matrix,
  type Orientation,
  PAPER_SIZES,
  type Place,
  SHOWN_SIDE,
  dpiOf,
  facingOf,
  layOut,
  makeLabel,
  mapPoint,
  marginOf,
  orientationOf,
  paperOf,
  pictureMatrix,
  readTurns,
  seenSize,
  sheetFace,
  shownLayout,
  writeTurns,
} from '../../../shared/pdf/sheets';
import type { Turn } from '../../../shared/pdf/types';

const near = (actual: number, expected: number, slack = 1e-6) =>
  assert.ok(
    Math.abs(actual - expected) <= slack,
    `${actual} is not ${expected}`,
  );

const nearAll = (
  actual: readonly number[],
  expected: readonly number[],
  slack = 1e-6,
) => {
  assert.equal(actual.length, expected.length);
  actual.forEach((value, i) => near(value, expected[i], slack));
};

type Corner = 'TL' | 'TR' | 'BL' | 'BR';

/** Where each corner of `place` is on a sheet `height` tall, in a PDF's
 *  own terms (y up from the foot). */
function corners(place: Place, height: number): Record<Corner, number[]> {
  const [x, y, w, h] = place;
  return {
    TL: [x, height - y],
    TR: [x + w, height - y],
    BL: [x, height - y - h],
    BR: [x + w, height - y - h],
  };
}

/** Where the matrix draws the stored picture's top left and top right
 *  corners, as corners of `place`. */
function whereCorners(matrix: Matrix, place: Place, height: number) {
  const named = corners(place, height);
  const name = (point: readonly number[]) => {
    const found = (Object.keys(named) as Corner[]).find(
      (corner) =>
        Math.abs(named[corner][0] - point[0]) < 1e-6 &&
        Math.abs(named[corner][1] - point[1]) < 1e-6,
    );
    assert.ok(found, `${point.join(', ')} is no corner`);
    return found;
  };
  // In the unit square a picture is drawn into, its first row is at the top.
  return [name(mapPoint(matrix, 0, 1)), name(mapPoint(matrix, 1, 1))];
}

describe('a camera’s orientation', () => {
  // Where the stored top left and top right corners are seen, as the EXIF
  // standard says each orientation is to be shown.
  const seen: Record<Orientation, [Corner, Corner]> = {
    1: ['TL', 'TR'],
    2: ['TR', 'TL'],
    3: ['BR', 'BL'],
    4: ['BL', 'BR'],
    5: ['TL', 'BL'],
    6: ['TR', 'BR'],
    7: ['BR', 'TR'],
    8: ['BL', 'TL'],
  };
  for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
    test(`${orientation} is stood the right way up`, () => {
      const place: Place = [10, 20, 300, 200];
      const matrix = pictureMatrix(orientation, 0, place, 500);
      assert.deepEqual(whereCorners(matrix, place, 500), seen[orientation]);
    });
  }

  test('a turn follows it, clockwise', () => {
    const place: Place = [0, 0, 100, 100];
    assert.deepEqual(
      whereCorners(pictureMatrix(1, 90, place, 100), place, 100),
      ['TR', 'BR'],
    );
    assert.deepEqual(
      whereCorners(pictureMatrix(1, 180, place, 100), place, 100),
      ['BR', 'BL'],
    );
    assert.deepEqual(
      whereCorners(pictureMatrix(1, 270, place, 100), place, 100),
      ['BL', 'TL'],
    );
    // Stood up a quarter turn, then turned another: upside down.
    assert.deepEqual(
      whereCorners(pictureMatrix(6, 90, place, 100), place, 100),
      ['BR', 'BL'],
    );
    // Mirrored and turned a whole way round is only mirrored.
    assert.deepEqual(
      whereCorners(pictureMatrix(2, 0, place, 100), place, 100),
      ['TR', 'TL'],
    );
  });

  test('the picture fills its place exactly', () => {
    for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
      for (const turn of [0, 90, 180, 270] as const) {
        const place: Place = [12.5, 30, 240, 160];
        const matrix = pictureMatrix(orientation, turn, place, 400);
        const points = [
          mapPoint(matrix, 0, 0),
          mapPoint(matrix, 1, 0),
          mapPoint(matrix, 0, 1),
          mapPoint(matrix, 1, 1),
        ];
        const xs = points.map(([x]) => x);
        const ys = points.map(([, y]) => y);
        nearAll(
          [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)],
          [12.5, 252.5, 400 - 30 - 160, 400 - 30],
        );
      }
    }
  });

  test('anything that isn’t one is taken as stored the right way up', () => {
    assert.equal(orientationOf(6), 6);
    for (const wrong of [0, 9, 2.5, '6', null, undefined, Number.NaN]) {
      assert.equal(orientationOf(wrong), 1);
    }
  });
});

describe('a picture’s size as seen', () => {
  test('is its pixels at its dots an inch', () => {
    nearAll(seenSize([300, 600], 300, 1, 0), [72, 144]);
    nearAll(seenSize([720, 360], 72, 1, 0), [720, 360]);
  });

  test('changes sides when it is stored on its side, or turned', () => {
    for (const orientation of [1, 2, 3, 4] as const) {
      nearAll(seenSize([400, 300], 72, orientation, 0), [400, 300]);
      nearAll(seenSize([400, 300], 72, orientation, 90), [300, 400]);
    }
    for (const orientation of [5, 6, 7, 8] as const) {
      nearAll(seenSize([400, 300], 72, orientation, 0), [300, 400]);
      nearAll(seenSize([400, 300], 72, orientation, 270), [400, 300]);
      nearAll(seenSize([400, 300], 72, orientation, 180), [300, 400]);
    }
  });

  test('a resolution no picture has is taken as 72', () => {
    assert.equal(dpiOf(undefined), 72);
    assert.equal(dpiOf(0), 72);
    assert.equal(dpiOf(1), 72);
    assert.equal(dpiOf(1e9), 72);
    assert.equal(dpiOf(Number.NaN), 72);
    assert.equal(dpiOf(300), 300);
    nearAll(seenSize([720, 360], 0, 1, 0), [720, 360]);
  });
});

describe('sheets that fit their picture', () => {
  test('are the picture, with its margin round it', () => {
    for (const margin of ['none', 'small', 'large'] as const) {
      const m = MARGINS[margin];
      const { page, picture } = layOut([400, 300], { paper: 'fit', margin });
      nearAll(page, [400 + 2 * m, 300 + 2 * m]);
      nearAll(picture, [m, m, 400, 300]);
    }
  });

  test('ignore which way up the paper was asked to go', () => {
    const { page } = layOut([400, 300], {
      paper: 'fit',
      margin: 'none',
      orientation: 'portrait',
    });
    nearAll(page, [400, 300]);
  });

  test('a picture bigger than a PDF page may be is made smaller as a whole', () => {
    // 10,000 pixels at 72 dpi fits as it is; 40,000 doesn't.
    nearAll(
      layOut([10_000, 5_000], { paper: 'fit', margin: 'none' }).page,
      [10_000, 5_000],
    );
    const { page, picture } = layOut([40_000, 10_000], {
      paper: 'fit',
      margin: 'large',
    });
    near(page[0], MAX_SHEET_SIDE);
    near(picture[2] / picture[3], 4);
    near(picture[2], MAX_SHEET_SIDE - 72);
    assert.ok(page[1] <= MAX_SHEET_SIDE);
  });

  test('a picture too small for a page still makes one a PDF allows', () => {
    const { page, picture } = layOut([1, 0.5], {
      paper: 'fit',
      margin: 'none',
    });
    nearAll(page, [MIN_SHEET_SIDE, MIN_SHEET_SIDE]);
    nearAll(picture, [1, 1.25, 1, 0.5]);
  });
});

describe('sheets of A4 and Letter', () => {
  const [a4w, a4h] = PAPER_SIZES.a4;

  test('go the way their picture is, unless told', () => {
    nearAll(layOut([400, 300], { paper: 'a4', margin: 'none' }).page, [
      a4h,
      a4w,
    ]);
    nearAll(layOut([300, 400], { paper: 'a4', margin: 'none' }).page, [
      a4w,
      a4h,
    ]);
    // A square picture goes upright.
    nearAll(layOut([300, 300], { paper: 'a4', margin: 'none' }).page, [
      a4w,
      a4h,
    ]);
    nearAll(
      layOut([400, 300], {
        paper: 'a4',
        margin: 'none',
        orientation: 'portrait',
      }).page,
      [a4w, a4h],
    );
    nearAll(
      layOut([300, 400], {
        paper: 'letter',
        margin: 'none',
        orientation: 'landscape',
      }).page,
      [792, 612],
    );
  });

  test('hold the picture as big as fits inside the margin, in the middle', () => {
    const { page, picture } = layOut([300, 400], {
      paper: 'a4',
      margin: 'small',
    });
    nearAll(page, [a4w, a4h]);
    const [x, y, w, h] = picture;
    near(w / h, 0.75);
    // Wide enough to touch the margins at the sides.
    near(w, a4w - 36);
    near(x, 18);
    near(y, (a4h - h) / 2);
    assert.ok(y >= 18);
  });

  test('make a small picture bigger, and a big one smaller', () => {
    near(layOut([10, 10], { paper: 'letter', margin: 'none' }).picture[2], 612);
    near(
      layOut([10_000, 20_000], { paper: 'letter', margin: 'large' }).picture[3],
      792 - 72,
    );
  });

  test('a picture turned on its side turns its paper, by itself', () => {
    const seen = seenSize([300, 400], 72, 1, 90);
    nearAll(layOut(seen, { paper: 'a4', margin: 'none' }).page, [a4h, a4w]);
  });
});

describe('sheets shown on the screen', () => {
  test('have the shape their picture will have', () => {
    const shown = shownLayout(4 / 3, 0, { paper: 'fit', margin: 'none' });
    nearAll(shown.page, [SHOWN_SIDE, SHOWN_SIDE * 0.75]);
    const turned = shownLayout(4 / 3, 90, { paper: 'fit', margin: 'none' });
    nearAll(turned.page, [SHOWN_SIDE * 0.75, SHOWN_SIDE]);
    const upright = shownLayout(0.5, 0, { paper: 'fit', margin: 'small' });
    nearAll(upright.page, [SHOWN_SIDE / 2 + 36, SHOWN_SIDE + 36]);
  });

  test('match the saved sheet on paper of a fixed size', () => {
    const seen = seenSize([4032, 3024], 72, 6, 0);
    const saved = layOut(seen, { paper: 'letter', margin: 'large' });
    const shown = shownLayout(3024 / 4032, 0, {
      paper: 'letter',
      margin: 'large',
    });
    nearAll(shown.page, saved.page);
    nearAll(shown.picture, saved.picture, 1e-3);
  });

  test('an unknown shape is shown square', () => {
    for (const aspect of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const { page } = shownLayout(aspect, 0, { paper: 'fit', margin: 'none' });
      near(page[0], page[1]);
    }
  });
});

describe('choices and turns from the page', () => {
  test('choices are read by their names on the page', () => {
    assert.equal(paperOf('Fit Picture'), 'fit');
    assert.equal(paperOf('A4'), 'a4');
    assert.equal(paperOf('Letter'), 'letter');
    assert.equal(marginOf('Large'), 'large');
    assert.equal(facingOf('Automatic'), 'auto');
    for (const wrong of ['', 'A3', 'toString', '__proto__', 4, null]) {
      assert.equal(paperOf(wrong), null);
      assert.equal(marginOf(wrong), null);
      assert.equal(facingOf(wrong), null);
    }
  });

  test('turns go there and back', () => {
    const turns: Turn[] = [0, 90, 180, 270, 0];
    assert.deepEqual(readTurns(writeTurns(turns), 5), turns);
  });

  test('none sent is every picture as it is', () => {
    assert.deepEqual(readTurns('', 3), [0, 0, 0]);
    assert.deepEqual(readTurns('  ', 2), [0, 0]);
  });

  test('anything else is refused', () => {
    for (const wrong of [
      '[0,90]',
      '[0,90,45]',
      '[0,"90",0]',
      '{"0":0}',
      '[0,90,null]',
      'nonsense',
      '[0,90,180.5]',
      null,
      undefined,
      3,
      `[${'0,'.repeat(9_000)}0]`,
    ]) {
      assert.equal(readTurns(wrong, 3), null, String(wrong).slice(0, 20));
    }
  });

  test('the main button counts', () => {
    assert.equal(makeLabel(1, false), 'Make PDF of 1 Picture');
    assert.equal(makeLabel(3, false), 'Make PDF of 3 Pictures');
    assert.equal(makeLabel(3, true), 'Make 3 PDFs');
    // One picture makes one PDF either way.
    assert.equal(makeLabel(1, true), 'Make PDF of 1 Picture');
  });
});

describe('a job’s sheets', () => {
  const job = (sheets: unknown) =>
    checkJob({ kind: 'from-pictures', inputs: ['/a.jpg', '/b.png'], sheets });

  test('may say which way up the paper goes', () => {
    for (const orientation of ['auto', 'portrait', 'landscape']) {
      const checked = job({
        paper: 'a4',
        margin: 'none',
        orientation,
        turns: [0, 90],
      });
      assert.ok(checked?.kind === 'from-pictures');
      assert.equal(checked.sheets.orientation, orientation);
    }
    const without = job({ paper: 'a4', margin: 'none', turns: [0, 90] });
    assert.ok(without?.kind === 'from-pictures');
    assert.equal('orientation' in without.sheets, false);
  });

  test('a way up that isn’t one is refused', () => {
    for (const orientation of ['upright', '', null, 90]) {
      assert.equal(
        job({ paper: 'a4', margin: 'none', orientation, turns: [0, 0] }),
        null,
      );
    }
  });
});

describe('a sheet’s picture on the screen', () => {
  const tiny =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const svgOf = (url: string) => {
    assert.ok(url.startsWith('data:image/svg+xml,'));
    return decodeURIComponent(url.slice('data:image/svg+xml,'.length));
  };

  test('is the paper, with the picture in its place', () => {
    const layout = layOut([400, 300], { paper: 'fit', margin: 'small' });
    const svg = svgOf(sheetFace(layout, 0, tiny));
    assert.match(svg, /viewBox="0 0 436 336"/);
    assert.match(svg, /translate\(218 168\) rotate\(0\)/);
    assert.match(svg, /x="-200" y="-150" width="400" height="300"/);
    assert.ok(svg.includes(`href="${tiny}"`));
  });

  test('a turned picture is drawn at its own shape, then turned', () => {
    const layout = layOut([300, 400], { paper: 'fit', margin: 'none' });
    const svg = svgOf(sheetFace(layout, 90, tiny));
    assert.match(svg, /rotate\(90\)/);
    assert.match(svg, /width="400" height="300"/);
  });

  test('without a picture, or with one that isn’t one, its place is grey', () => {
    const layout = layOut([400, 300], { paper: 'fit', margin: 'none' });
    for (const picture of [
      null,
      'https://example.com/a.png',
      'data:image/svg+xml,<svg onload="x()"/>',
      `${tiny}"/><script>x()</script>`,
      'data:text/html;base64,PGgxPg==',
    ]) {
      const svg = svgOf(sheetFace(layout, 0, picture));
      assert.ok(!svg.includes('<image'), String(picture));
      assert.ok(!svg.includes('script'), String(picture));
      assert.match(svg, /fill="#e8e8e8"/);
    }
  });
});

describe('the Desk’s words for pictures', () => {
  const picture = (key: string, name: string, bytes: number): DeskDoc => ({
    key,
    name,
    state: 'ready',
    disk: 'same',
    reloading: false,
    info: {
      id: `img_${key}`,
      name,
      bytes,
      version: 1,
      pages: [{ width: 1, height: 1, turn: 0, label: '' }],
      outline: false,
      forms: false,
      signed: false,
      xfa: false,
      attachments: 0,
      repaired: false,
      limits: { print: false, copy: false, edit: false },
      encrypted: 'no',
    },
  });
  const size = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;

  test('the bar counts pictures, not pages', () => {
    const three = [
      picture('a', 'Beach.jpg', 1e6),
      picture('b', 'Receipt.heic', 2e6),
      picture('c', 'Chart.png', 1e6),
    ];
    assert.equal(factsLine(three, size, 'image'), '3 pictures · 4.0 MB');
    assert.equal(factsLine(three.slice(0, 1), size, 'image'), '1.0 MB');
    assert.equal(factsLine([], size, 'image'), '');
    // PDFs are said as they always were.
    assert.equal(factsLine(three, size), '3 PDFs · 3 pages · 4.0 MB');
  });

  test('the line under the main button says pictures', () => {
    const docs = ['a', 'b', 'c'].map((key) => picture(key, `${key}.jpg`, 1));
    assert.equal(
      unchangedLine(docs, 'image'),
      'The 3 pictures aren’t changed.',
    );
    assert.equal(unchangedLine(docs), 'The 3 PDFs aren’t changed.');
    assert.equal(
      unchangedLine(docs.slice(0, 1), 'image'),
      'a.jpg isn’t changed.',
    );
  });
});
