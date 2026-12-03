// Redact PDF's screen: which things are marks, what a box drawn and words
// selected become, what Find and Mark All finds (words typed, email
// addresses, phone numbers, card numbers), what the preview blacks out and
// names, how marks are listed, what the main button says, what a run sends
// and the handler's check of it; and marks made as the screen makes them,
// from a page's words as the engine reads them, run through the redacting
// job for real, so what the preview shows is what the new file holds.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { openPdf } from '../../../src/pdf/worker/engine';
import { runRedact } from '../../../src/pdf/worker/redact';
import { pageText } from '../../../src/pdf/worker/text';
import {
  type Box,
  MAX_MARKS,
  type RedactMark,
  checkJob,
} from '../../../shared/pdf/jobs';
import type { Thing } from '../../../shared/pdf/place';
import { REDACT_CHECKED } from '../../../shared/pdf/redact';
import type { Word } from '../../../shared/pdf/text';
import {
  MARK_CARRIED,
  MARK_NAME,
  MOST_MARKS,
  NOTHING,
  NO_MARKS,
  TOO_MANY,
  alsoGone,
  alsoGoneSaid,
  checkedWords,
  doneWords,
  drawnBox,
  findOnPage,
  foundSaid,
  isCardNumber,
  isFindKind,
  isMark,
  isPhoneNumber,
  lineBoxes,
  luhn,
  mainLabel,
  markOf,
  markWords,
  marksByPage,
  marksOf,
  nameFor,
  newMark,
  notMarked,
  readWork,
  runValues,
  saveReason,
  selectionBoxes,
  takenOn,
  workOf,
} from '../../../tools/pdf/redact-pdf/work';
import { secret, secretEverywhere } from './documents';

/** Words on lines 20 points apart, each letter 6 points wide, a space of 4
 *  between words: `lines` is each line's text. A word ending in "-" at a
 *  line's end breaks a word. */
function page(...lines: string[]): Word[] {
  const words: Word[] = [];
  lines.forEach((line, n) => {
    let x = 10;
    const texts = line.split(' ').filter(Boolean);
    texts.forEach((text, i) => {
      words.push({
        text,
        box: [x, 10 + n * 20, text.length * 6, 12],
        line: n,
        block: 0,
        hyphen:
          i === texts.length - 1 && text.endsWith('-') && n + 1 < lines.length,
      });
      x += text.length * 6 + 4;
    });
  });
  return words;
}

/** The box of the word `text` in `words`. */
const boxOfWord = (words: readonly Word[], text: string): Box => {
  const word = words.find((one) => one.text === text);
  assert.ok(word, `“${text}” is there`);
  return word.box;
};

const thing = (id: string, pageAt: number, box: Box, kind = 'box'): Thing =>
  ({ id, page: pageAt, box, kind, name: MARK_NAME }) as Thing;

describe('marks', () => {
  test('are the boxes placed, in reading order, to a hundredth of a point', () => {
    const things: Thing[] = [
      thing('a', 1, [5, 50, 10, 10]),
      thing('b', 0, [40, 20.123456, 10, 10]),
      { id: 'c', page: 0, box: [1, 1, 10, 10], kind: 'tick' },
      thing('d', 0, [5, 20.123456, 10, 10]),
    ];
    assert.deepEqual(marksOf(things), [
      { page: 0, box: [5, 20.12, 10, 10] },
      { page: 0, box: [40, 20.12, 10, 10] },
      { page: 1, box: [5, 50, 10, 10] },
    ]);
    assert.ok(isMark(things[0]));
    assert.ok(!isMark(things[2]));
  });

  test('a new one and one picked up from the panel are boxes called Mark', () => {
    assert.deepEqual(newMark(2, [1, 2, 3, 4]), {
      id: '',
      kind: 'box',
      name: 'Mark',
      page: 2,
      box: [1, 2, 3, 4],
    });
    assert.equal(MARK_CARRIED.kind, 'box');
    assert.equal(MARK_CARRIED.name, MARK_NAME);
  });

  test('a box drawn from any corner is the same, kept on its page', () => {
    const size = [200, 100] as const;
    assert.deepEqual(drawnBox([10, 20], [50, 60], size), [10, 20, 40, 40]);
    assert.deepEqual(drawnBox([50, 60], [10, 20], size), [10, 20, 40, 40]);
    assert.deepEqual(drawnBox([150, 50], [400, -30], size), [150, 0, 50, 50]);
    assert.equal(drawnBox([10, 10], [12, 60], size), null, 'too thin');
    assert.equal(drawnBox([10, 10], [NaN, 60], size), null);
  });

  test('words selected become a box for each line', () => {
    const words = page('one two three', 'four five');
    assert.deepEqual(selectionBoxes(words, [1, 2, 3]), [
      [32, 10, 52, 12],
      [10, 30, 24, 12],
    ]);
    assert.deepEqual(selectionBoxes(words, [2, 2, 99, -1, 1.5]), [
      [54, 10, 30, 12],
    ]);
    assert.deepEqual(selectionBoxes(words, []), []);
    assert.deepEqual(lineBoxes([]), []);
  });

  test('a place already within a mark is not marked again', () => {
    const marks: RedactMark[] = [{ page: 0, box: [10, 10, 100, 20] }];
    const found: RedactMark[] = [
      { page: 0, box: [20, 12, 30, 12] },
      { page: 1, box: [20, 12, 30, 12] },
      { page: 0, box: [200, 12, 30, 12] },
      { page: 0, box: [200, 12, 30, 12] },
      { page: 0, box: [9.7, 9.7, 100.5, 20.5] },
    ];
    assert.deepEqual(notMarked(found, marks), [
      { page: 1, box: [20, 12, 30, 12] },
      { page: 0, box: [200, 12, 30, 12] },
    ]);
  });

  test('are listed by page, each by the words it takes', () => {
    const things = [
      thing('a', 2, [0, 50, 5, 5]),
      thing('b', 0, [0, 30, 5, 5]),
      thing('c', 0, [0, 10, 5, 5]),
      { id: 'd', page: 1, box: [0, 0, 5, 5], kind: 'tick' } as Thing,
    ];
    assert.deepEqual(
      marksByPage(things).map(({ page: at, marks }) => [
        at,
        marks.map(({ id }) => id),
      ]),
      [
        [0, ['c', 'b']],
        [2, ['a']],
      ],
    );
    const words = page('Call Ada Lovelace now', 'please');
    assert.equal(markWords(words, [40, 10, 60, 12]), 'Ada Lovelace');
    assert.equal(markWords(words, [500, 500, 10, 10]), 'Box');
    assert.equal(markWords(undefined, [0, 0, 10, 10]), 'Box');
    const long = page('a'.repeat(30) + ' ' + 'b'.repeat(30));
    const said = markWords(long, [0, 0, 1000, 100]);
    assert.ok(said.length <= 40 && said.endsWith('…'));
  });
});

describe('Find and Mark All', () => {
  test('finds words whatever their case and accents, a box for each line', () => {
    const words = page('Meet Zoë in Zürich', 'and zoe again in', 'ZURICH.');
    assert.deepEqual(findOnPage(words, 'words', 'zoe'), [
      boxOfWord(words, 'Zoë'),
      boxOfWord(words, 'zoe'),
    ]);
    // On one line, one box; across a line's end, a box on each line.
    assert.deepEqual(findOnPage(words, 'words', 'in zurich'), [
      [60, 10, 52, 12],
      [88, 30, 12, 12],
      boxOfWord(words, 'ZURICH.'),
    ]);
    assert.deepEqual(findOnPage(words, 'words', '   '), []);
    assert.deepEqual(findOnPage([], 'words', 'zoe'), []);
  });

  test('finds whole words only, as a word found goes whole', () => {
    const words = page('Smart art, artful ART.');
    assert.deepEqual(findOnPage(words, 'words', 'art'), [
      boxOfWord(words, 'art,'),
      boxOfWord(words, 'ART.'),
    ]);
  });

  test('finds a word broken over two lines by a hyphen, as one', () => {
    const words = page('the Zanzi-', 'bar plan');
    assert.deepEqual(findOnPage(words, 'words', 'zanzibar'), [
      boxOfWord(words, 'Zanzi-'),
      boxOfWord(words, 'bar'),
    ]);
  });

  test('finds email addresses, a whole address however it ends', () => {
    const words = page(
      'Write to ada.l@example.co.uk, or bob+x@mail.example.com.',
      'Not @handle or name@ or a@b',
    );
    assert.deepEqual(findOnPage(words, 'email', ''), [
      boxOfWord(words, 'ada.l@example.co.uk,'),
      boxOfWord(words, 'bob+x@mail.example.com.'),
    ]);
  });

  test('finds phone numbers, written as people write them', () => {
    for (const number of [
      '+44 20 7946 0958',
      '(020) 7946 0958',
      '020-7946-0958',
      '555.123.4567',
      '07700 900123',
    ]) {
      const words = page(`Call ${number} today`);
      const found = findOnPage(words, 'phone', '');
      assert.equal(found.length, 1, number);
      assert.deepEqual(
        found[0],
        lineBoxes(words.filter((w) => !['Call', 'today'].includes(w.text)))[0],
        number,
      );
    }
  });

  test('a date, a year, a short number or a card number is no phone number', () => {
    for (const not of [
      '2026-12-02',
      '02.12.2026',
      '2026',
      '12 345',
      '4111 1111 1111 1111',
    ]) {
      assert.deepEqual(
        findOnPage(page(`On ${not} then`), 'phone', ''),
        [],
        not,
      );
    }
    assert.ok(isPhoneNumber('+1 (555) 123-4567'));
    assert.ok(!isPhoneNumber('123456'));
    assert.ok(!isPhoneNumber('1234567890123456'));
  });

  test('finds card numbers that pass the card check, spaced or not', () => {
    const words = page(
      'Paid with 4111 1111 1111 1111 and 5500-0000-0000-0004',
      'not 4111 1111 1111 1112 nor 378282246310005x',
    );
    const found = findOnPage(words, 'card', '');
    assert.equal(found.length, 2);
    assert.deepEqual(found[0], [66, 10, 108, 12]);
    assert.deepEqual(found[1], boxOfWord(words, '5500-0000-0000-0004'));
    assert.ok(luhn('378282246310005'));
    assert.ok(!luhn('378282246310006'));
    assert.ok(!luhn('12a4'));
    assert.ok(isCardNumber('3782 822463 10005'));
    assert.ok(!isCardNumber('4111.1111.1111.1111'));
    assert.ok(!isCardNumber('4111 1111 1111'));
  });

  test('finds no more than it is asked to', () => {
    const words = page(Array.from({ length: 50 }, () => 'x@y.io').join(' '));
    assert.equal(findOnPage(words, 'email', '', 7).length, 7);
    assert.deepEqual(findOnPage(words, 'email', '', 0), []);
  });

  test('goes through a hostile page in good time', () => {
    // Words as long as a word may be, with no @; digits one apart, which a
    // careless pattern tries from every one of them to the page's end.
    const long = page(
      Array.from({ length: 2_000 }, () => 'a.b'.repeat(330)).join(' '),
    );
    const digits = page(Array.from({ length: 50_000 }, () => '1').join(' '));
    const ats = page(Array.from({ length: 20_000 }, () => 'a@').join(' '));
    // The best of several tries, with room to spare: the whole suite runs
    // at once.
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      findOnPage(long, 'email', '');
      findOnPage(digits, 'phone', '');
      findOnPage(digits, 'card', '');
      findOnPage(ats, 'email', '');
      best = Math.min(best, performance.now() - start);
    }
    assert.ok(best < 3_000, `${Math.round(best)} ms`);
  });

  test('says what it marked, and what it couldn’t look through', () => {
    const none = { added: 0, already: 0, pages: 0, pictures: 0, capped: false };
    assert.equal(foundSaid(none), 'None found.');
    assert.equal(
      foundSaid({ ...none, already: 3 }),
      'All of them are marked already.',
    );
    assert.equal(
      foundSaid({ ...none, added: 1, pages: 1 }),
      'Marked 1 place on 1 page.',
    );
    assert.equal(
      foundSaid({ ...none, added: 14, already: 2, pages: 5 }),
      'Marked 14 places on 5 pages. 2 places were marked already.',
    );
    assert.match(foundSaid({ ...none, pictures: 1 }), /1 page is a picture/);
    assert.match(foundSaid({ ...none, pictures: 3 }), /3 pages are pictures/);
    assert.match(
      foundSaid({ ...none, added: 1, pages: 1, capped: true }),
      /At most 2,000 places/,
    );
  });

  test('offers its kinds by name, and reads back only those', () => {
    for (const kind of ['words', 'email', 'phone', 'card']) {
      assert.ok(isFindKind(kind));
    }
    assert.ok(!isFindKind('regex'));
    assert.ok(!isFindKind(null));
  });
});

describe('the preview', () => {
  test('takes every word a mark touches whole, and both halves of a broken one', () => {
    const words = page('Meet in Zanzi-', 'bar at noon');
    const marks: Box[] = [[60, 12, 6, 4]];
    const taken = takenOn(words, marks);
    assert.deepEqual(taken.boxes, [
      boxOfWord(words, 'Zanzi-'),
      boxOfWord(words, 'bar'),
    ]);
    assert.deepEqual(taken.texts, ['Zanzibar']);
    assert.deepEqual(takenOn(undefined, marks), { boxes: [], texts: [] });
    assert.deepEqual(takenOn(words, []), { boxes: [], texts: [] });
  });

  test('names the words that go from the rest of the file too', () => {
    assert.deepEqual(alsoGone(['Zanzibar.', 'zanzibar', 'a', 'Ada']), [
      'Zanzibar',
      'Ada',
    ]);
    assert.equal(alsoGoneSaid([]), '');
    assert.match(
      alsoGoneSaid(['Ada']),
      /^“Ada” will also .* wherever it is found/,
    );
    assert.match(
      alsoGoneSaid(['Ada', 'Bob', 'Cy']),
      /^“Ada”, “Bob” and “Cy” will also .* wherever they are found/,
    );
    const many = Array.from({ length: 11 }, (_, i) => `Word${i}`);
    assert.match(alsoGoneSaid(many), /“Word7” and 3 more will/);
  });
});

describe('Redact PDF’s main button', () => {
  test('counts the places marked', () => {
    assert.equal(mainLabel(0), 'Redact');
    assert.equal(mainLabel(1), 'Redact 1 Place');
    assert.equal(mainLabel(14), 'Redact 14 Places');
    assert.equal(doneWords(1), '1 place redacted');
    assert.equal(doneWords(14), '14 places redacted');
    assert.equal(
      checkedWords(14),
      'Checked: none of the 14 can be found in the new file.',
    );
    assert.match(checkedWords(1), /^Checked: /);
  });

  test('says why it can’t be pressed', () => {
    assert.equal(saveReason(0), NO_MARKS);
    assert.equal(saveReason(1), '');
    assert.equal(saveReason(MOST_MARKS), '');
    assert.equal(saveReason(MOST_MARKS + 1), TOO_MANY);
  });

  test('names the copy after the file, and keeps marks by the file', () => {
    assert.equal(nameFor('Lease.pdf'), 'Lease-redacted');
    assert.equal(nameFor('Lease.PDF'), 'Lease-redacted');
    assert.equal(nameFor(undefined), 'PDF-redacted');
    assert.notEqual(markOf('a.pdf', 10, 2), markOf('a.pdf', 10, 3));
  });
});

describe('what a run sends', () => {
  const marks: RedactMark[] = [
    { page: 0, box: [10, 20, 30, 12] },
    { page: 3, box: [0, 0, 595, 842] },
  ];

  test('is the marks, which the handler reads back', () => {
    const values = runValues(marks, '  Lease clean ');
    assert.equal(values.name, 'Lease clean');
    assert.deepEqual(readWork(values.marks), { marks });
    assert.equal(workOf(marks), values.marks);
    assert.notEqual(workOf(marks), NOTHING);
    assert.equal(readWork(NOTHING), null, 'nothing marked is no run');
    // What it reads makes a job the worker takes.
    assert.ok(
      checkJob({
        kind: 'redact',
        input: '/tmp/in.pdf',
        marks: readWork(values.marks)!.marks,
      }),
    );
  });

  test('the handler reads only what a screen makes', () => {
    const one = (mark: unknown) => JSON.stringify({ marks: [mark] });
    for (const bad of [
      undefined,
      42,
      '',
      'not json',
      '[]',
      'null',
      JSON.stringify({ marks: 'all' }),
      JSON.stringify({ marks: [] }),
      one(null),
      one([0, [1, 2, 3, 4]]),
      one({ page: -1, box: [0, 0, 1, 1] }),
      one({ page: 1.5, box: [0, 0, 1, 1] }),
      one({ page: '1', box: [0, 0, 1, 1] }),
      one({ page: 20_000, box: [0, 0, 1, 1] }),
      one({ page: 0, box: [0, 0, 1] }),
      one({ page: 0, box: [0, 0, 1, 1, 1] }),
      one({ page: 0, box: [-1, 0, 1, 1] }),
      one({ page: 0, box: [0, 0, 0, 1] }),
      one({ page: 0, box: [0, 0, 1, 1e9] }),
      one({ page: 0, box: [0, 0, 1, 'x'] }),
      one({ page: 0, box: null }),
      JSON.stringify({
        marks: Array.from({ length: MAX_MARKS + 1 }, () => ({
          page: 0,
          box: [0, 0, 1, 1],
        })),
      }),
      'x'.repeat(600_000),
    ]) {
      assert.equal(readWork(bad), null, String(bad).slice(0, 60));
    }
    // Infinity can't be written in JSON; a mark with keys a screen never
    // sends is read for what it is.
    assert.deepEqual(
      readWork(one({ page: 0, box: [1, 2, 3, 4], text: 'secret' })),
      { marks: [{ page: 0, box: [1, 2, 3, 4] }] },
    );
  });
});

describe('marks made as the screen makes them, redacted for real', () => {
  let root: string;

  before(async () => {
    // Through realpath: on macOS the temporary folder is reached by a link.
    root = await realpath(
      await mkdtemp(path.join(tmpdir(), 'pdf-redact-tool-')),
    );
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /** A page's words as the screen is told them. */
  async function wordsOn(bytes: Uint8Array, index: number) {
    const document = await openPdf(bytes);
    try {
      return (await pageText(document, index)).words;
    } finally {
      document.destroy();
    }
  }

  /** Runs what a screen sends through the job, as the handler does. */
  async function redact(bytes: Uint8Array, sent: string) {
    const dir = await realpath(await mkdtemp(path.join(root, 'job-')));
    const input = path.join(dir, 'in.pdf');
    await writeFile(input, bytes);
    const work = readWork(sent);
    assert.ok(work);
    const result = await runRedact(
      { kind: 'redact', input, marks: work.marks },
      {
        dir,
        secrets: {},
        signal: new AbortController().signal,
        progress: () => {},
      },
    );
    assert.deepEqual(new Uint8Array(await readFile(input)), bytes);
    return { result, out: new Uint8Array(await readFile(result.files[0])) };
  }

  test('a word found is gone, and the page keeps the rest', async () => {
    const bytes = await secretEverywhere();
    const words = await wordsOn(bytes, 0);
    const found = findOnPage(words, 'words', secret.toUpperCase());
    assert.equal(found.length, 1);
    const marks = found.map((box) => ({ page: 0, box }));
    const { result, out } = await redact(bytes, runValues(marks, '').marks);
    assert.ok(result.note?.startsWith(REDACT_CHECKED));
    assert.deepEqual(
      (await wordsOn(out, 0)).map((word) => word.text),
      ['Meet', 'in', 'at', 'noon.'],
    );
  });

  test('what the preview takes for a part of a word marked is what goes', async () => {
    const bytes = await secretEverywhere();
    const words = await wordsOn(bytes, 0);
    const word = words.find((one) => one.text === secret)!;
    // Only the first few points of the word are marked.
    const mark: Box = [word.box[0], word.box[1], 6, word.box[3]];
    const taken = takenOn(words, [mark]);
    assert.deepEqual(taken.texts, [secret]);
    assert.deepEqual(taken.boxes, [word.box]);
    const { out } = await redact(bytes, workOf([{ page: 0, box: mark }]));
    const left = (await wordsOn(out, 0)).map((one) => one.text);
    assert.deepEqual(
      left,
      words.filter((one) => one !== word).map((one) => one.text),
    );
  });

  test('a box drawn by hand, its edges anywhere in the gaps, is redacted', async () => {
    const bytes = await secretEverywhere();
    const words = await wordsOn(bytes, 0);
    const [x, y, w, h] = words.find((one) => one.text === secret)!.box;
    for (const box of [
      // A hair inside the word, and a hair over the spaces either side.
      [x + 0.01, y + 0.01, w - 0.02, h - 0.02],
      [x - 0.01, y - 0.01, w + 0.02, h + 0.02],
      // Ending part way across the space after it, or starting in the one
      // before; only the middle of the line's height.
      [x, y, w + 2.5, h],
      [x - 3, y + h / 3, w + 3, h / 3],
    ] as Box[]) {
      const { out } = await redact(bytes, workOf([{ page: 0, box }]));
      assert.deepEqual(
        (await wordsOn(out, 0)).map((one) => one.text),
        ['Meet', 'in', 'at', 'noon.'],
        box.join(', '),
      );
    }
  });

  test('words selected on a page are gone, the others kept', async () => {
    const bytes = await secretEverywhere();
    const words = await wordsOn(bytes, 0);
    const picked = [0, 1].filter((i) => words[i]);
    const boxes = selectionBoxes(words, picked);
    assert.equal(boxes.length, 1, 'one line');
    const { out } = await redact(
      bytes,
      workOf(boxes.map((box) => ({ page: 0, box }))),
    );
    assert.deepEqual(
      (await wordsOn(out, 0)).map((one) => one.text),
      words.slice(2).map((one) => one.text),
    );
  });
});
