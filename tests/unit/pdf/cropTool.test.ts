// Crop Pages: which pages it crops, the box over them and how it moves,
// Undo and Redo, what the main button says, what a run sends and the
// handler's check of it; finding where a page has ink, for Trim White
// Margins; and the job itself, run for real in the engine on made-up PDFs:
// each page chosen shows only the part in the box at every turn and crop,
// the others are as they were, nothing is taken out of the file, and the
// file given is never changed.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { PdfReading } from '../../../src/pdf/reading';
import {
  CANCELLED,
  PdfError,
  checkAnswer,
  checkAsk,
  type ReaderAsk,
} from '../../../src/pdf/messages';
import {
  MISSES,
  boxOn,
  rectOf,
  runCrop,
  within,
} from '../../../src/pdf/worker/crop';
import { type EngineDocument, openPdf } from '../../../src/pdf/worker/engine';
import { inkBox, pageInk } from '../../../src/pdf/worker/ink';
import { CHANGED, LOCKED } from '../../../src/pdf/worker/source';
import { sizeOf } from '../../../src/pdf/worker/verify';
import { localOwner } from '../../../shared/core/owner';
import {
  type Box,
  type JobSecrets,
  MIN_CROP,
  checkJob,
} from '../../../shared/pdf/jobs';
import {
  ALL_BLANK,
  BAD_RANGE,
  NOTHING_CUT,
  NO_PAGES,
  STACK_MOST,
  boxKey,
  changed,
  cutsFrom,
  doneWords,
  historyOf,
  keptIn,
  mainLabel,
  marginsOf,
  missesPage,
  nameFor,
  pagesOf,
  partOn,
  readBox,
  readHistory,
  readWork,
  redo,
  redoTitle,
  runValues,
  saveReason,
  stackOf,
  stackSize,
  toMillimetres,
  trimmed,
  undo,
  undoTitle,
  wholeOf,
  withMargin,
  workOf,
} from '../../../tools/pdf/crop-pdf/work';
import * as made from './documents';

const A4 = [595, 842] as const;

/** Two boxes the same to within `slack` points a side. */
function near(
  actual: readonly number[] | null,
  expected: readonly number[],
  slack = 0.01,
) {
  assert.ok(actual, `expected ${expected.join(', ')}, got none`);
  assert.equal(actual.length, expected.length);
  actual.forEach((side, i) =>
    assert.ok(
      Math.abs(side - expected[i]) <= slack,
      `${actual.join(', ')} isn't ${expected.join(', ')}`,
    ),
  );
}

// Which pages, and how they are laid on each other.

describe('the pages Crop Pages crops', () => {
  test('all, odd and even as people count them, or those typed', () => {
    assert.deepEqual(pagesOf('all', 4), [0, 1, 2, 3]);
    assert.deepEqual(pagesOf('odd', 5), [0, 2, 4]);
    assert.deepEqual(pagesOf('even', 5), [1, 3]);
    assert.deepEqual(pagesOf('chosen', 5, [3, 1, 3, 9, -1, 1.5]), [1, 3]);
    assert.deepEqual(pagesOf('chosen', 5), []);
    assert.deepEqual(pagesOf('even', 1), []);
    assert.deepEqual(pagesOf('all', 0), []);
  });

  test('lays all of a few on each other, and a spread of many', () => {
    assert.deepEqual(stackOf([0, 2, 4]), [0, 2, 4]);
    const many = Array.from({ length: 500 }, (_, i) => i);
    const shown = stackOf(many);
    assert.equal(shown.length, STACK_MOST);
    assert.equal(shown[0], 0);
    assert.equal(shown.at(-1), 499);
    assert.deepEqual(
      [...shown].sort((a, b) => a - b),
      shown,
    );
    assert.deepEqual(stackOf([7, 8], 1), [7]);
  });

  test('the pages laid on each other are as large as the largest each way', () => {
    assert.deepEqual(stackSize([A4, [842, 595], [226, 600]]), [842, 842]);
    assert.deepEqual(stackSize([]), A4);
    assert.deepEqual(stackSize([undefined, [Number.NaN, 4], [0, 9]]), A4);
  });
});

// The box.

describe('the box', () => {
  test('is kept on the pages and never thinner than a sliver', () => {
    assert.deepEqual(keptIn([-10, -10, 100, 100], A4), [0, 0, 100, 100]);
    assert.deepEqual(keptIn([550, 800, 100, 100], A4), [495, 742, 100, 100]);
    assert.deepEqual(keptIn([0, 0, 9000, 1], A4), [0, 0, 595, MIN_CROP]);
    assert.deepEqual(
      keptIn([Number.NaN, 0, Number.NaN, 10], A4),
      [0, 0, 595, 10],
    );
  });

  test('keeps the part of itself on a smaller page, or says it misses it', () => {
    assert.deepEqual(partOn([0, 0, 500, 700], [226, 600]), [0, 0, 226, 600]);
    assert.deepEqual(
      partOn([100, 100, 500, 700], [226, 600]),
      [100, 100, 126, 500],
    );
    assert.equal(partOn([224, 0, 100, 100], [226, 600]), null);
    assert.equal(partOn([300, 0, 100, 100], [226, 600]), null);
  });

  test('cuts something only when a side is inside the page', () => {
    assert.equal(cutsFrom(wholeOf(A4), A4), false);
    assert.equal(cutsFrom([0.2, 0, 594.9, 842], A4), false);
    assert.equal(cutsFrom([10, 0, 585, 842], A4), true);
    assert.equal(cutsFrom([0, 0, 595, 800], A4), true);
    // Larger than a small page, it cuts nothing from it.
    assert.equal(cutsFrom([0, 0, 595, 842], [226, 600]), false);
  });

  test('its margins are in millimetres, and each can be typed alone', () => {
    const box: Box = [72, 36, 451, 770];
    assert.deepEqual(marginsOf(box, A4), {
      top: 12.7,
      bottom: 12.7,
      left: 25.4,
      right: 25.4,
    });
    assert.equal(toMillimetres(72), 25.4);
    near(withMargin(box, 'top', 25.4, A4), [72, 72, 451, 734]);
    near(withMargin(box, 'bottom', 0, A4), [72, 36, 451, 806]);
    near(withMargin(box, 'left', 0, A4), [0, 36, 523, 770]);
    near(withMargin(box, 'right', 0, A4), [72, 36, 523, 770]);
  });

  test('a margin typed past the side across leaves a sliver, never less', () => {
    const box: Box = [72, 36, 451, 770];
    near(withMargin(box, 'top', 1000, A4), [72, 806 - MIN_CROP, 451, MIN_CROP]);
    near(withMargin(box, 'left', 1000, A4), [
      523 - MIN_CROP,
      36,
      MIN_CROP,
      770,
    ]);
    const right = withMargin(box, 'right', 1000, A4);
    assert.equal(right[0], 72);
    assert.equal(right[2], MIN_CROP);
    const bottom = withMargin(box, 'bottom', 1000, A4);
    assert.equal(bottom[1], 36);
    assert.equal(bottom[3], MIN_CROP);
    near(withMargin(box, 'top', -5, A4), [72, 0, 451, 806]);
  });

  test('the arrows move it, ⌥ and the arrows resize it, ⇧ by ten', () => {
    const box: Box = [100, 100, 200, 300];
    const press = (
      key: string,
      more: Partial<{ shift: boolean; alt: boolean; meta: boolean }> = {},
    ) =>
      boxKey({ key, shift: false, alt: false, meta: false, ...more }, box, A4);
    assert.deepEqual(press('ArrowLeft'), [99, 100, 200, 300]);
    assert.deepEqual(press('ArrowDown', { shift: true }), [100, 110, 200, 300]);
    assert.deepEqual(press('ArrowRight', { alt: true }), [100, 100, 201, 300]);
    assert.deepEqual(
      press('ArrowUp', { alt: true, shift: true }),
      [100, 100, 200, 290],
    );
    assert.equal(press('ArrowUp', { meta: true }), null);
    assert.equal(press('a'), null);
    // Never off the pages, nor thinner than a sliver.
    assert.deepEqual(
      boxKey(
        { key: 'ArrowLeft', shift: true, alt: false, meta: false },
        [3, 0, 10, 10],
        A4,
      ),
      [0, 0, 10, 10],
    );
    assert.deepEqual(
      boxKey(
        { key: 'ArrowLeft', shift: true, alt: true, meta: false },
        [0, 0, 8, 10],
        A4,
      ),
      [0, 0, MIN_CROP, 10],
    );
  });
});

describe('Undo and Redo of the box', () => {
  test('name what they undo and redo, and go back and forth', () => {
    let history = historyOf(wholeOf(A4));
    assert.equal(undoTitle(history), null);
    history = changed(history, [10, 10, 100, 100], 'Draw Box');
    history = changed(history, [20, 10, 100, 100], 'Move Box');
    assert.equal(undoTitle(history), 'Undo Move Box');
    history = undo(history);
    assert.deepEqual(history.now, [10, 10, 100, 100]);
    assert.equal(redoTitle(history), 'Redo Move Box');
    assert.equal(undoTitle(history), 'Undo Draw Box');
    history = redo(history);
    assert.deepEqual(history.now, [20, 10, 100, 100]);
    assert.equal(redoTitle(history), null);
    assert.equal(undoTitle(history), 'Undo Move Box');
  });

  test('a change to the same box is no step, and a new one clears Redo', () => {
    const start = changed(historyOf(wholeOf(A4)), [1, 1, 50, 50], 'Draw Box');
    assert.equal(changed(start, [1, 1, 50, 50], 'Move Box'), start);
    const back = undo(start);
    const other = changed(back, [5, 5, 50, 50], 'Move Box');
    assert.equal(redoTitle(other), null);
    assert.deepEqual(undo(historyOf(wholeOf(A4))).now, wholeOf(A4));
  });

  test('keeps at most a hundred steps', () => {
    let history = historyOf(wholeOf(A4));
    for (let i = 1; i <= 150; i++)
      history = changed(history, [i, 0, 100, 100], 'Move Box');
    assert.equal(history.past.length, 100);
    assert.equal(history.words.length, 100);
  });

  test('what was kept with the tab gives its box back, and nothing else', () => {
    assert.deepEqual(
      readHistory({ now: [1, 2, 30, 40] }, wholeOf(A4)).now,
      [1, 2, 30, 40],
    );
    for (const bad of [
      null,
      'x',
      { now: [1, 2, 3] },
      { now: [-1, 0, 10, 10] },
      { now: [0, 0, 1, 10] },
    ]) {
      assert.deepEqual(readHistory(bad, wholeOf(A4)), historyOf(wholeOf(A4)));
    }
    assert.equal(readBox([0, 0, 14_401, 10]), null);
  });
});

describe('Trim White Margins', () => {
  test('takes the box round every page’s ink, as they lie on each other', () => {
    assert.deepEqual(
      trimmed([[72, 60, 100, 20], null, [50, 100, 300, 600]]),
      [50, 60, 300, 640],
    );
    assert.equal(trimmed([null, null]), null);
    assert.equal(trimmed([]), null);
    assert.match(ALL_BLANK, /blank/);
  });

  test('finds the ink in a small grey picture, a speck of dust aside', () => {
    const width = 10;
    const height = 8;
    const stride = 12;
    const pixels = new Uint8Array(stride * height).fill(255);
    assert.equal(inkBox(pixels, width, height, stride), null);
    // One speck alone isn't enough to hold a margin open.
    pixels[1 * stride + 1] = 0;
    assert.equal(inkBox(pixels, width, height, stride), null);
    for (const [x, y] of [
      [3, 4],
      [4, 4],
      [3, 5],
      [4, 5],
      [6, 5],
    ])
      pixels[y * stride + x] = 10;
    assert.deepEqual(inkBox(pixels, width, height, stride), [3, 4, 2, 2]);
    // What lies past a row's width, in its padding, is never ink.
    pixels[11] = 0;
    pixels[1 * stride + 11] = 0;
    assert.deepEqual(inkBox(pixels, width, height, stride), [3, 4, 2, 2]);
    assert.equal(inkBox(pixels, 0, 8), null);
    assert.equal(inkBox(new Uint8Array(3), 10, 8), null);
  });
});

// The main button, and what a run sends.

describe('Crop Pages’ main button', () => {
  const sizes = [A4, A4, [226, 600] as const];
  const labels = ['1', '2', '3'];

  test('counts the pages it crops', () => {
    assert.equal(mainLabel(0), 'Crop');
    assert.equal(mainLabel(1), 'Crop 1 Page');
    assert.equal(mainLabel(12), 'Crop 12 Pages');
    assert.equal(doneWords(1), '1 page cropped');
    assert.equal(doneWords(3), '3 pages cropped');
    assert.equal(nameFor('Lease.PDF'), 'Lease-cropped');
    assert.equal(nameFor(undefined), 'PDF-cropped');
  });

  test('says why it can’t be pressed', () => {
    const box: Box = [36, 36, 400, 500];
    assert.equal(saveReason([0, 1], box, sizes, labels), '');
    assert.equal(saveReason([], box, sizes, labels), NO_PAGES);
    assert.equal(saveReason([0], box, sizes, labels, false), BAD_RANGE);
    assert.equal(saveReason([0, 1], wholeOf(A4), sizes, labels), NOTHING_CUT);
    assert.equal(
      saveReason([0, 2], [300, 0, 200, 200], sizes, labels),
      missesPage('3'),
    );
    // The small page is left whole, but A4 is cut.
    assert.equal(saveReason([0, 2], [0, 0, 500, 700], sizes, labels), '');
    assert.equal(saveReason([2], [0, 0, 500, 700], sizes, labels), NOTHING_CUT);
  });

  test('sends the pages and the box, which the handler reads back', () => {
    const values = runValues([0, 2], [36.123, 36, 400, 500.456], ' Short ');
    assert.equal(values.name, 'Short');
    assert.deepEqual(readWork(values.crop), {
      pages: [0, 2],
      box: [36.12, 36, 400, 500.46],
    });
    assert.equal(workOf([0], [1, 2, 3, 4]), workOf([0], [1, 2, 3, 4]));
    assert.notEqual(workOf([0], [1, 2, 3, 4]), workOf([1], [1, 2, 3, 4]));
  });

  test('the handler reads only what a screen makes', () => {
    for (const bad of [
      undefined,
      '',
      'not json',
      '[]',
      'null',
      JSON.stringify({ pages: [], box: [0, 0, 10, 10] }),
      JSON.stringify({ pages: [0, 0], box: [0, 0, 10, 10] }),
      JSON.stringify({ pages: [-1], box: [0, 0, 10, 10] }),
      JSON.stringify({ pages: [1.5], box: [0, 0, 10, 10] }),
      JSON.stringify({ pages: ['1'], box: [0, 0, 10, 10] }),
      JSON.stringify({ pages: [20_000], box: [0, 0, 10, 10] }),
      JSON.stringify({ pages: [0], box: [0, 0, 1, 10] }),
      JSON.stringify({ pages: [0], box: [-5, 0, 10, 10] }),
      JSON.stringify({ pages: [0], box: [0, 0, 10, 99_999] }),
      JSON.stringify({ pages: [0], box: [0, 0, 10] }),
      JSON.stringify({ pages: [0], box: '0,0,10,10' }),
      'x'.repeat(500_000),
    ]) {
      assert.equal(readWork(bad), null, String(bad).slice(0, 60));
    }
    // Keys a screen doesn't send are left behind.
    assert.deepEqual(
      readWork(
        JSON.stringify({ pages: [1], box: [0, 0, 10, 10], path: '/etc' }),
      ),
      { pages: [1], box: [0, 0, 10, 10] },
    );
  });
});

// The job's check, and the reader's ask.

describe('a crop job and an ink ask', () => {
  test('a crop job is checked whole', () => {
    const job = {
      kind: 'crop',
      input: '/a.pdf',
      pages: [0, 3],
      box: [10, 10, 100, 100],
    };
    assert.deepEqual(checkJob(job), job);
    for (const bad of [
      { ...job, pages: [] },
      { ...job, pages: [0, 0] },
      { ...job, pages: [-1] },
      { ...job, box: [-1, 0, 100, 100] },
      { ...job, box: [0, -1, 100, 100] },
      { ...job, box: [0, 0, 0, 100] },
      { ...job, box: [0, 0, 100, Number.POSITIVE_INFINITY] },
      { ...job, box: [0, 0, 100] },
      { ...job, input: 'a.pdf' },
    ]) {
      assert.equal(checkJob(bad), null, JSON.stringify(bad));
    }
  });

  test('an ink ask names a page, and its answer is a box on it or none', () => {
    const doc = 'doc_aaaaaaaaaaaaaaaa';
    const ask: ReaderAsk = { do: 'ink', doc, page: 2 };
    assert.deepEqual(checkAsk({ ...ask, extra: 1 }), ask);
    assert.equal(checkAsk({ do: 'ink', doc, page: -1 }), null);
    assert.equal(checkAsk({ do: 'ink', doc, page: '2' }), null);
    assert.equal(checkAnswer(ask, null), null);
    assert.deepEqual(checkAnswer(ask, [1, 2, 3, 4]), [1, 2, 3, 4]);
    for (const bad of [
      undefined,
      'x',
      [1, 2, 3],
      [-1, 0, 1, 1],
      [0, 0, Number.NaN, 1],
      [0, 0, 1, 20_000],
    ]) {
      assert.equal(checkAnswer(ask, bad), undefined, String(bad));
    }
  });
});

describe('asking where a page has ink, from a page', () => {
  test('asks the reader for a page of an open PDF, after the pictures', async () => {
    const asked: { ask: ReaderAsk; priority?: number }[] = [];
    const reading = new PdfReading({
      read: async (
        _owner: number,
        ask: ReaderAsk,
        options: { priority?: number } = {},
      ) => {
        asked.push({ ask, priority: options.priority });
        return [1, 2, 3, 4];
      },
    } as never);
    const doc = 'doc_0000000000000000';
    assert.deepEqual(await reading.ink(localOwner(1), doc, 3), [1, 2, 3, 4]);
    assert.deepEqual(asked, [
      { ask: { do: 'ink', doc, page: 3 }, priority: 1 },
    ]);
    for (const [id, page] of [
      ['../x', 0],
      [doc, -1],
      [doc, 1.5],
      [doc, '2'],
      [doc, 20_000],
    ] as const) {
      await assert.rejects(reading.ink(localOwner(1), id, page), PdfError);
    }
    assert.equal(asked.length, 1);
  });
});

// Where the box goes on a page, in its own space.

describe('a box on a page as seen, in the page’s own space', () => {
  test('the part of a box on a page', () => {
    assert.deepEqual(boxOn([-5, 10, 100, 100], A4), [0, 10, 95, 100]);
    assert.equal(boxOn([593, 0, 100, 100], A4), null);
  });

  test('corners in any order give the same rectangle; two share a part', () => {
    near(rectOf([10, 20, 30, 40], [1, 0, 0, -1, 0, 842]), [10, 782, 40, 822]);
    near(rectOf([10, 20, 30, 40], [0, 1, 1, 0, 0, 0]), [20, 10, 60, 40]);
    assert.deepEqual(within([0, 0, 10, 10], [5, 5, 20, 20]), [5, 5, 10, 10]);
    assert.equal(within([0, 0, 10, 10], [10, 0, 20, 10]), null);
  });
});

// The work, in the engine.

let root = '';
let count = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-crop-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A new input file holding `bytes`, and an empty folder for a job. */
async function placed(bytes: Uint8Array) {
  count += 1;
  const input = path.join(root, `in-${count}.pdf`);
  const dir = path.join(root, `job-${count}`);
  await writeFile(input, bytes);
  await mkdir(dir);
  return { input, dir };
}

async function crop(
  bytes: Uint8Array,
  pages: number[],
  box: Box,
  {
    secrets = {},
    signal = new AbortController().signal,
  }: { secrets?: JobSecrets; signal?: AbortSignal } = {},
) {
  const { input, dir } = await placed(bytes);
  const result = await runCrop(
    { kind: 'crop', input, pages, box },
    { dir, secrets, signal, progress: () => {} },
  );
  return { input, dir, result };
}

/** Each page's size as seen. */
function sizesIn(document: EngineDocument): number[][] {
  return Array.from({ length: document.countPages() }, (_, i) => {
    const page = document.loadPage(i);
    try {
      return [...sizeOf(page.getBounds())];
    } finally {
      page.destroy();
    }
  });
}

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PdfObject = ReturnType<PdfDocument['newDictionary']>;
type PdfPage = Extract<
  ReturnType<PdfDocument['loadPage']>,
  { getObject: unknown }
>;

/** What `read` makes of page `index`'s own dictionary. */
function objectOf<T>(
  document: EngineDocument,
  index: number,
  read: (object: PdfObject) => T,
): T {
  const page = document.asPDF()!.loadPage(index) as PdfPage;
  try {
    return read(page.getObject());
  } finally {
    page.destroy();
  }
}

/** A rectangle the PDF writes, as four numbers. */
const sidesOf = (object: PdfObject) =>
  [0, 1, 2, 3].map((i) => object.get(i).asNumber());

/** `turned`'s pages, each showing only a box round its words, away from
 *  the sheet's corner, so a turn and a crop box of its own are both in
 *  play. */
async function turnedAndCropped(): Promise<Uint8Array> {
  const document = await openPdf(await made.turned());
  try {
    for (let page = 0; page < document.countPages(); page++) {
      objectOf(document, page, (object) =>
        object.put('CropBox', [36, 500, 400, 820]),
      );
    }
    return document.asPDF()!.saveToBuffer({}).asUint8Array().slice();
  } finally {
    document.destroy();
  }
}

async function opened(file: string, password = '') {
  const document = await openPdf(await readFile(file));
  if (password) document.authenticatePassword(password);
  return document;
}

describe('where a page has ink', () => {
  test('is round its words, as the page is seen', async () => {
    const document = await openPdf(await made.text(2));
    try {
      const ink = await pageInk(document, 0);
      assert.ok(ink);
      // "Page 1" is written at 72 across, its line 96 points from the top.
      assert.ok(Math.abs(ink[0] - 72) < 3, `left ${ink[0]}`);
      assert.ok(ink[1] > 66 && ink[1] < 96, `top ${ink[1]}`);
      assert.ok(
        ink[1] + ink[3] > 94 && ink[1] + ink[3] < 104,
        `bottom ${ink[1] + ink[3]}`,
      );
      assert.ok(ink[2] > 50 && ink[2] < 120, `width ${ink[2]}`);
    } finally {
      document.destroy();
    }
  });

  test('is none on a blank page, however it is blank', async () => {
    const document = await openPdf(await made.blankPages());
    try {
      for (let page = 0; page < document.countPages(); page++) {
        const ink = await pageInk(document, page);
        assert.equal(ink === null, made.blankAt.includes(page), `page ${page}`);
      }
    } finally {
      document.destroy();
    }
  });
});

describe('the crop job', () => {
  test('crops the pages chosen to the box, and leaves the others', async () => {
    const source = await made.text(3);
    const { input, dir, result } = await crop(
      source,
      [0, 2],
      [50, 50, 300, 200],
    );
    assert.deepEqual(await readFile(input), Buffer.from(source));
    assert.deepEqual(result.files, [path.join(dir, 'cropped.pdf')]);
    assert.deepEqual(await readdir(dir), ['cropped.pdf']);
    const document = await opened(result.files[0]);
    try {
      near(sizesIn(document).flat(), [300, 200, 595, 842, 300, 200]);
      near(
        objectOf(document, 0, (object) => sidesOf(object.get('CropBox'))),
        [50, 592, 350, 792],
      );
    } finally {
      document.destroy();
    }
  });

  test('hides what is outside the box, without taking it out', async () => {
    // The words are near the top; the box keeps only the bottom half.
    const { result } = await crop(await made.text(1), [0], [0, 421, 595, 421]);
    const document = await opened(result.files[0]);
    try {
      assert.equal(await pageInk(document, 0), null);
      const contents = objectOf(document, 0, (object) =>
        object.get('Contents').readStream().asString(),
      );
      assert.match(contents, /Page 1/);
    } finally {
      document.destroy();
    }
  });

  for (const [name, make] of [
    ['turned by its /Rotate', made.turned],
    ['with a crop box of its own', made.cropped],
    ['of different sizes', made.mixedSizes],
    ['turned, each with a crop box away from its corner', turnedAndCropped],
  ] as const) {
    test(`keeps the same part of a page as seen, on pages ${name}`, async () => {
      const source = await make();
      const before = await openPdf(source);
      const boxes: Box[] = [];
      const inks: (Box | null)[] = [];
      const pages: number[] = [];
      try {
        for (let page = 0; page < before.countPages(); page++) {
          // A page whose words its own crop box hides has nothing to
          // follow.
          const ink = await pageInk(before, page);
          if (!ink) continue;
          // A box round the words with room to spare, kept on the page.
          const [w, h] = sizesIn(before)[page];
          const x = Math.max(0, ink[0] - 20);
          const y = Math.max(0, ink[1] - 30);
          boxes.push([
            x,
            y,
            Math.min(w - x, ink[2] + 60),
            Math.min(h - y, ink[3] + 50),
          ]);
          inks.push(ink);
          pages.push(page);
        }
      } finally {
        before.destroy();
      }
      assert.ok(pages.length >= 1);
      // One job a page, as each has its own box.
      for (const [at, page] of pages.entries()) {
        const box = boxes[at];
        const { result } = await crop(source, [page], box);
        const after = await opened(result.files[0]);
        try {
          near(sizesIn(after)[page], [box[2], box[3]], 0.5);
          const ink = await pageInk(after, page);
          const was = inks[at]!;
          // The words are where they were, less the part cut off.
          near(ink, [was[0] - box[0], was[1] - box[1], was[2], was[3]], 2.5);
        } finally {
          after.destroy();
        }
      }
    });
  }

  test('keeps a box larger than a small page to that page', async () => {
    const { result } = await crop(
      await made.mixedSizes(),
      [0, 1, 2, 3, 4],
      [0, 0, 500, 700],
    );
    const document = await opened(result.files[0]);
    try {
      near(
        sizesIn(document).flat(),
        [500, 700, 500, 700, 500, 420, 500, 700, 226, 600],
        0.5,
      );
    } finally {
      document.destroy();
    }
  });

  test('keeps the boxes for printing within the new one, or drops them', async () => {
    const engine = await openPdf(await made.text(1));
    let source: Uint8Array;
    try {
      objectOf(engine, 0, (object) => {
        object.put('TrimBox', [0, 0, 595, 842]);
        object.put('BleedBox', [10, 10, 585, 832]);
        object.put('ArtBox', [0, 0, 20, 20]);
      });
      source = engine.asPDF()!.saveToBuffer({}).asUint8Array().slice();
    } finally {
      engine.destroy();
    }
    const { result } = await crop(source, [0], [100, 100, 200, 300]);
    const document = await opened(result.files[0]);
    try {
      const read = (name: string) =>
        objectOf(document, 0, (object) => sidesOf(object.get(name)));
      near(read('CropBox'), [100, 442, 300, 742]);
      near(read('TrimBox'), [100, 442, 300, 742]);
      near(read('BleedBox'), [100, 442, 300, 742]);
      assert.ok(
        objectOf(document, 0, (object) => object.get('ArtBox').isNull()),
      );
    } finally {
      document.destroy();
    }
  });

  test('crops a locked PDF with its password, and not without', async () => {
    const source = await made.locked('Sesame, open');
    const { result } = await crop(source, [1], [0, 0, 300, 300], {
      secrets: { open: ['Sesame, open'] },
    });
    const document = await opened(result.files[0], 'Sesame, open');
    try {
      near(sizesIn(document).flat(), [595, 842, 300, 300], 0.5);
    } finally {
      document.destroy();
    }
    await assert.rejects(crop(source, [1], [0, 0, 300, 300]), {
      message: LOCKED,
    });
  });

  test('fails plainly, leaving nothing, for pages it can’t crop', async () => {
    const source = await made.mixedSizes();
    const gone = await crop(source, [9], [0, 0, 100, 100]).catch(
      (error: Error) => error,
    );
    assert.equal((gone as Error).message, CHANGED);
    const { input, dir } = await placed(source);
    await assert.rejects(
      runCrop(
        { kind: 'crop', input, pages: [4], box: [300, 0, 200, 200] },
        {
          dir,
          secrets: {},
          signal: new AbortController().signal,
          progress: () => {},
        },
      ),
      { message: MISSES },
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('stops when it is no longer wanted', async () => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      crop(await made.text(2), [0], [0, 0, 100, 100], {
        signal: controller.signal,
      }),
      { message: CANCELLED },
    );
  });
});
