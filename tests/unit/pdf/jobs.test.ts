import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  JOB_KINDS,
  MAX_MARKS,
  type PdfJob,
  checkJob,
  checkSecrets,
  isJobPath,
  isPassword,
  jobInputs,
  secretWords,
} from '../../../shared/pdf/jobs';

const plan = { v: 1, parts: [{ name: 'Lease', pages: [['p', 0, 0, 0]] }] };

/** One sensible job of each kind. */
const good: PdfJob[] = [
  {
    kind: 'pages',
    inputs: ['/Users/someone/Lease.pdf'],
    plan: plan as never,
    keep: { outline: true, perFile: false, fields: true },
  },
  { kind: 'compress', input: '/a.pdf', preset: { dpi: 150, quality: 80 } },
  {
    kind: 'pictures',
    input: '/a.pdf',
    pages: [0, 2],
    format: 'png',
    dpi: 150,
    quality: 90,
  },
  {
    kind: 'from-pictures',
    inputs: ['/a.png', '/b.heic'],
    sheets: { paper: 'a4', margin: 'small', turns: [0, 90] },
  },
  {
    kind: 'lock',
    input: '/a.pdf',
    limits: { print: true, copy: false, edit: false },
  },
  { kind: 'unlock', input: '/a.pdf' },
  {
    kind: 'place',
    input: '/a.pdf',
    things: [
      { kind: 'picture', page: 0, box: [10, 20, 100, 40], file: '/tmp/s.png' },
      { kind: 'text', page: 1, box: [0, 0, 50, 12], text: 'Signed', size: 11 },
      { kind: 'tick', page: 1, box: [5, 5, 10, 10] },
    ],
    fields: [
      { name: 'agree', value: true },
      { name: 'name', value: 'A name' },
      { name: 'pick', value: ['a', 'b'] },
    ],
    flatten: true,
  },
  { kind: 'crop', input: '/a.pdf', pages: [0, 2], box: [36, 36, 500, 700] },
  {
    kind: 'stamp',
    input: '/a.pdf',
    stamp: {
      kind: 'watermark',
      text: '',
      angle: 45,
      opacity: 0.2,
      share: 0.65,
      pages: [0, 2],
    },
    picture: '/tmp/logo.png',
  },
  {
    kind: 'compress-estimate',
    input: '/a.pdf',
    presets: [
      { dpi: 96, quality: 60 },
      { dpi: 150, quality: 75 },
    ],
  },
  {
    kind: 'compress-compare',
    input: '/a.pdf',
    page: 2,
    preset: { dpi: 96, quality: 60 },
    width: 1280,
  },
  {
    kind: 'redact',
    input: '/a.pdf',
    marks: [
      { page: 0, box: [72, 70.5, 120, 24] },
      { page: 3, box: [-10, 0, 0.5, 900] },
    ],
  },
  {
    kind: 'remove-metadata',
    input: '/a.pdf',
    choice: {
      author: true,
      title: false,
      software: true,
      dates: false,
      other: true,
      attachments: true,
      comments: false,
    },
  },
  { kind: 'render-for-text', input: '/a.pdf', pages: [0, 3] },
  {
    kind: 'searchable',
    input: '/a.pdf',
    pages: [
      { page: 1, lines: [{ text: 'Offlane', box: [0.1, 0.1, 0.5, 0.1] }] },
    ],
  },
  { kind: 'from-book', input: '/b.epub', format: 'epub', paper: 'letter' },
  { kind: 'page-from-markdown', input: '/notes/a.md' },
  { kind: 'page-from-html', input: '/site/index.html' },
];

describe('PDF jobs', () => {
  test('a job of every kind is checked and given back the same', () => {
    assert.deepEqual(
      good.map((job) => job.kind),
      JOB_KINDS,
    );
    for (const job of good) assert.deepEqual(checkJob(job), job, job.kind);
  });

  test('what is given back is built afresh', () => {
    const raw = { ...good[5], extra: 'x' } as Record<string, unknown>;
    Object.setPrototypeOf(raw, { polluted: true });
    const checked = checkJob(raw)!;
    assert.deepEqual(Object.keys(checked), ['kind', 'input']);
    assert.equal(Object.getPrototypeOf(checked), Object.prototype);
  });

  test('an unknown kind, or none, is turned away', () => {
    for (const raw of [
      { kind: 'format-disk', input: '/a.pdf' },
      { input: '/a.pdf' },
      null,
      'pages',
      [],
      { kind: 'toString' },
      { kind: '__proto__' },
    ]) {
      assert.equal(checkJob(raw), null, JSON.stringify(raw));
    }
  });

  test('a getter that throws is turned away, not thrown', () => {
    const raw = {
      kind: 'unlock',
      get input() {
        throw new Error('boom');
      },
    };
    assert.equal(checkJob(raw), null);
  });

  test('paths must be absolute and plain', () => {
    for (const bad of [
      'a.pdf',
      '',
      '/',
      '/a/../etc/passwd',
      '/a/./b.pdf',
      '//a.pdf',
      '/a//b.pdf',
      '/a/',
      '/a\0.pdf',
      `/${'a'.repeat(5000)}`,
      42,
    ]) {
      assert.equal(isJobPath(bad), false, String(bad));
      assert.equal(checkJob({ kind: 'unlock', input: bad }), null);
    }
    for (const fine of [
      '/a.pdf',
      '/Users/Zoë/My Files/Lease (2).pdf',
      '/a/..b',
    ]) {
      assert.ok(isJobPath(fine), fine);
      // The same as Node would say.
      assert.ok(path.isAbsolute(fine) && path.normalize(fine) === fine);
    }
  });

  test('each kind checks its own values', () => {
    const bad: unknown[] = [
      // A plan naming a file the job hasn't got.
      {
        ...good[0],
        plan: { v: 1, parts: [{ name: 'x', pages: [['p', 1, 0, 0]] }] },
      },
      { ...good[0], inputs: [] },
      { ...good[0], keep: { outline: true, perFile: false } },
      { ...good[0], keep: { outline: 'yes', perFile: false, fields: true } },
      { ...good[1], preset: { dpi: 10_000, quality: 80 } },
      { ...good[1], preset: { dpi: 150, quality: 0 } },
      { ...good[1], preset: { dpi: 150.5, quality: 80 } },
      { ...good[2], format: 'gif' },
      { ...good[2], pages: [] },
      { ...good[2], pages: [1, 1] },
      { ...good[2], pages: [-1] },
      { ...good[2], pages: [20_000] },
      { ...good[2], dpi: Number.NaN },
      // Turns must match the inputs, one each.
      { ...good[3], sheets: { paper: 'a4', margin: 'small', turns: [0] } },
      { ...good[3], sheets: { paper: 'a3', margin: 'small', turns: [0, 0] } },
      { ...good[3], sheets: { paper: 'a4', margin: 'small', turns: [0, 45] } },
      { ...good[4], limits: { print: true, copy: false } },
      { ...good[6], flatten: 'yes' },
      {
        ...good[6],
        things: [
          { kind: 'picture', page: 0, box: [0, 0, 1, 1], file: 'rel.png' },
        ],
      },
      {
        ...good[6],
        things: [
          { kind: 'text', page: 0, box: [0, 0, 1, 1], text: 'x', size: 1_000 },
        ],
      },
      { ...good[6], things: [{ kind: 'tick', page: 0, box: [0, 0, 0, 1] }] },
      {
        ...good[6],
        things: [{ kind: 'tick', page: 0, box: [0, 0, Infinity, 1] }],
      },
      { ...good[6], things: [{ kind: 'stamp', page: 0, box: [0, 0, 1, 1] }] },
      { ...good[6], fields: [{ name: '', value: 'x' }] },
      { ...good[6], fields: [{ name: 'x', value: 4 }] },
      { ...good[6], fields: [{ name: 'x', value: [1] }] },
      {
        ...good[6],
        things: Array(2_001).fill({ kind: 'tick', page: 0, box: [0, 0, 1, 1] }),
      },
    ];
    for (const raw of bad)
      assert.equal(checkJob(raw), null, JSON.stringify(raw).slice(0, 200));
  });

  test('a book is one of the formats, on A4 or Letter, and a page names only its file', () => {
    const book = good.find((job) => job.kind === 'from-book')!;
    const markdown = good.find((job) => job.kind === 'page-from-markdown')!;
    for (const raw of [
      { ...book, format: 'pdf' },
      { ...book, format: 'EPUB' },
      { ...book, format: 'toString' },
      { ...book, paper: 'a3' },
      { ...book, paper: undefined },
      { ...book, input: 'b.epub' },
      { ...book, input: '/a/../b.epub' },
      { ...markdown, input: 'a.md' },
      { ...markdown, input: ['/a.md'] },
      { kind: 'page-from-html' },
    ]) {
      assert.equal(checkJob(raw), null, JSON.stringify(raw));
    }
    assert.deepEqual(Object.keys(checkJob({ ...markdown, extra: 1 })!), [
      'kind',
      'input',
    ]);
  });

  test('a redaction names at least one place, each on a page and sensible', () => {
    const redact = good.find((job) => job.kind === 'redact')!;
    assert.equal(redact.kind, 'redact');
    const mark = { page: 0, box: [0, 0, 10, 10] };
    for (const raw of [
      { ...redact, marks: [] },
      { ...redact, marks: 'all' },
      { ...redact, marks: [{ ...mark, page: -1 }] },
      { ...redact, marks: [{ ...mark, page: 1.5 }] },
      { ...redact, marks: [{ ...mark, page: 20_000 }] },
      { ...redact, marks: [{ ...mark, box: [0, 0, 0, 10] }] },
      { ...redact, marks: [{ ...mark, box: [0, 0, 10] }] },
      { ...redact, marks: [{ ...mark, box: [0, 0, 10, Number.NaN] }] },
      { ...redact, marks: [{ page: 0 }] },
      { ...redact, marks: [null] },
      { ...redact, input: 'a.pdf' },
      { ...redact, marks: Array(MAX_MARKS + 1).fill(mark) },
    ]) {
      assert.equal(checkJob(raw), null, JSON.stringify(raw).slice(0, 200));
    }
    const checked = checkJob({
      ...redact,
      marks: [{ ...mark, extra: 'x' }],
    });
    assert.deepEqual(checked, { ...redact, marks: [mark] });
    assert.ok(checkJob({ ...redact, marks: Array(MAX_MARKS).fill(mark) }));
  });

  test('a job never carries a password', () => {
    const raw = { ...good[5], password: 'hunter2', secrets: { open: ['x'] } };
    assert.ok(!JSON.stringify(checkJob(raw)).includes('hunter2'));
    assert.ok(!JSON.stringify(checkJob(raw)).includes('secrets'));
  });

  test('counts a job’s inputs', () => {
    assert.deepEqual(
      good.map(jobInputs),
      good.map((job) => (job.kind === 'from-pictures' ? 2 : 1)),
    );
  });
});

describe('PDF job secrets', () => {
  test('passwords of any characters, up to 127 bytes', () => {
    for (const password of [
      '',
      'Zoë, “quotes” & commas',
      '🔐🗝️',
      'a'.repeat(127),
      'é'.repeat(63),
    ]) {
      assert.ok(isPassword(password), password);
    }
    for (const password of [
      'a'.repeat(128),
      'é'.repeat(64),
      '🔐'.repeat(32),
      7,
      null,
    ]) {
      assert.ok(!isPassword(password), String(password));
    }
  });

  test('none is fine; what there is must fit the job', () => {
    assert.deepEqual(checkSecrets(undefined, 1), {});
    assert.deepEqual(checkSecrets({}, 1), {});
    assert.deepEqual(checkSecrets({ open: ['', 'b'], set: 'c' }, 2), {
      open: ['', 'b'],
      set: 'c',
    });
    // More passwords than inputs.
    assert.equal(checkSecrets({ open: ['a', 'b'] }, 1), null);
    // Setting an empty password would lock nothing.
    assert.equal(checkSecrets({ set: '' }, 1), null);
    assert.equal(checkSecrets({ open: 'a' }, 1), null);
    assert.equal(checkSecrets({ open: [3] }, 1), null);
    assert.equal(checkSecrets('a', 1), null);
  });

  test('the words to look for leave out empty ones', () => {
    assert.deepEqual(secretWords({ open: ['', 'b'], set: 'c' }), ['b', 'c']);
    assert.deepEqual(secretWords({}), []);
  });
});

describe('looks at making a PDF smaller', () => {
  const preset = { dpi: 96, quality: 60 };
  const estimate = { kind: 'compress-estimate', input: '/a.pdf' };
  const compare = {
    kind: 'compress-compare',
    input: '/a.pdf',
    page: 0,
    preset,
    width: 640,
  };

  test('an estimate weighs one to four sensible presets', () => {
    assert.ok(checkJob({ ...estimate, presets: [preset] }));
    for (const presets of [
      [],
      [preset, preset, preset, preset, preset],
      [{ dpi: 10, quality: 60 }],
      [{ dpi: 96, quality: 0 }],
      [{ dpi: 96 }],
      preset,
      'balanced',
    ]) {
      assert.equal(
        checkJob({ ...estimate, presets }),
        null,
        JSON.stringify(presets),
      );
    }
    assert.equal(
      checkJob({ ...estimate, input: 'a.pdf', presets: [preset] }),
      null,
    );
  });

  test('a comparison names a page and a width pictures come in', () => {
    assert.deepEqual(checkJob(compare), compare);
    for (const change of [
      { page: -1 },
      { page: 1.5 },
      { page: '0' },
      { width: 641 },
      { width: '640' },
      { preset: { dpi: 96, quality: 101 } },
      { input: '/a/../b.pdf' },
    ]) {
      assert.equal(
        checkJob({ ...compare, ...change }),
        null,
        JSON.stringify(change),
      );
    }
  });
});
