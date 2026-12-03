import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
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

import { WorkFailure } from '../../../src/pdf/worker/context';
import { type EngineDocument, openPdf } from '../../../src/pdf/worker/engine';
import {
  CHANGED,
  GONE,
  LOCKED,
  UNREADABLE,
  copyInPlace,
  labelAt,
  labelRuns,
  pageSteps,
  quarterTurn,
  runPages,
  turnedSize,
} from '../../../src/pdf/worker/pages';
import { serveJob } from '../../../src/pdf/worker/serve';
import { sameSize, sizeOf, verifySaved } from '../../../src/pdf/worker/verify';
import {
  NOT_SAVED,
  TOO_BIG,
  isOutOfMemory,
  writeChecked,
} from '../../../src/pdf/worker/write';
import type { JobSecrets, PdfJob } from '../../../shared/pdf/jobs';
import type { PagePlan, PlanPage } from '../../../shared/pdf/plan';
import * as made from './documents';
import { tick } from './fakeWorker';

type PDFDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PDFPage = Extract<
  ReturnType<EngineDocument['loadPage']>,
  { getWidgets: unknown }
>;

/** A page of a PDF, with what only PDF pages have. */
const pageOf = (pdf: EngineDocument, index: number) =>
  pdf.loadPage(index) as PDFPage;

let root = '';
let count = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-pages-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A new input file holding `bytes`, and an empty folder for a job. */
async function place(bytes: Uint8Array) {
  count += 1;
  const input = path.join(root, `in-${count}.pdf`);
  const dir = path.join(root, `job-${count}`);
  await writeFile(input, bytes);
  await mkdir(dir);
  return { input, dir };
}

const p = (page: number, turn: 0 | 90 | 180 | 270 = 0): PlanPage => [
  'p',
  0,
  page,
  turn,
];

const onePart = (...pages: PlanPage[]): PagePlan => ({
  v: 1,
  parts: [{ name: 'Saved', pages }],
});

const keepAll = { outline: true, perFile: false, fields: true };

/** Runs a pages job on `input` into `dir`. */
function run(
  input: string,
  dir: string,
  plan: PagePlan,
  options: {
    secrets?: JobSecrets;
    keep?: Partial<typeof keepAll>;
    signal?: AbortSignal;
    progress?: (percent: number) => void;
  } = {},
) {
  return runPages(
    {
      kind: 'pages',
      inputs: [input],
      plan,
      keep: { ...keepAll, ...options.keep },
    },
    {
      dir,
      secrets: options.secrets ?? {},
      signal: options.signal ?? new AbortController().signal,
      progress: options.progress ?? (() => {}),
    },
  );
}

/** Opens a saved file, with its password if it has one. */
async function opened(file: string, password = ''): Promise<PDFDocument> {
  const document = await openPdf(await readFile(file));
  if (document.needsPassword()) {
    assert.ok(document.authenticatePassword(password), 'password opens it');
  }
  const pdf = document.asPDF();
  assert.ok(pdf);
  return pdf;
}

const textOf = (pdf: EngineDocument, index: number) =>
  pdf.loadPage(index).toStructuredText('').asText().trim();

const textsOf = (pdf: EngineDocument) =>
  Array.from({ length: pdf.countPages() }, (_, i) => textOf(pdf, i));

const labelsOf = (pdf: EngineDocument) =>
  Array.from({ length: pdf.countPages() }, (_, i) =>
    pdf.loadPage(i).getLabel(),
  );

const sizeAt = (pdf: EngineDocument, index: number) =>
  sizeOf(pdf.loadPage(index).getBounds()).map(Math.round);

const hash = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

/** Runs a job that must fail, and gives its words and what it left. */
async function failing(
  input: string,
  dir: string,
  plan: PagePlan,
  options: Parameters<typeof run>[3] = {},
) {
  const error = await run(input, dir, plan, options).then(
    () => assert.fail('the job should have failed'),
    (thrown: unknown) => thrown as Error,
  );
  return { message: error.message, left: await readdir(dir) };
}

describe('deciding how each page is made', () => {
  test('a page used again is a copy, and a missing page stops the plan', () => {
    assert.deepEqual(pageSteps([p(1), p(0, 90), p(1, 180), ['b', 10, 20]], 2), [
      { make: 'page', page: 1, turn: 0 },
      { make: 'page', page: 0, turn: 90 },
      { make: 'copy', page: 1, turn: 180 },
      { make: 'blank', size: [10, 20] },
    ]);
    assert.equal(pageSteps([p(0), p(2)], 2), null);
    assert.equal(pageSteps([p(-1)], 2), null);
  });

  test('turns are read as the engine reads them', () => {
    assert.equal(quarterTurn(0), 0);
    assert.equal(quarterTurn(450), 90);
    assert.equal(quarterTurn(-90), 270);
    assert.equal(quarterTurn(360 + 180), 180);
    assert.equal(quarterTurn(89), 90);
    assert.equal(quarterTurn(Number.NaN), 0);
    assert.deepEqual(turnedSize([100, 200], 90), [200, 100]);
    assert.deepEqual(turnedSize([100, 200], 180), [100, 200]);
  });

  test('labels are found by page, and written back in the fewest runs', () => {
    const ranges = [
      { start: 0, style: 'r' as const, prefix: '', first: 1 },
      { start: 2, style: 'D' as const, prefix: 'A-', first: 5 },
    ];
    assert.deepEqual(labelAt(ranges, 1), { style: 'r', prefix: '', n: 2 });
    assert.deepEqual(labelAt(ranges, 4), { style: 'D', prefix: 'A-', n: 7 });
    assert.deepEqual(labelAt([{ ...ranges[1] }], 0), {
      style: 'D',
      prefix: '',
      n: 1,
    });
    assert.deepEqual(
      labelRuns([
        { style: 'D', prefix: 'A-', n: 5 },
        { style: 'D', prefix: 'A-', n: 6 },
        { style: 'D', prefix: 'A-', n: 6 },
        { style: '', prefix: '', n: 1 },
        { style: '', prefix: '', n: 1 },
        { style: 'r', prefix: '', n: 1 },
      ]),
      [
        { start: 0, style: 'D', prefix: 'A-', first: 5 },
        { start: 2, style: 'D', prefix: 'A-', first: 6 },
        { start: 3, style: '', prefix: '', first: 1 },
        { start: 5, style: 'r', prefix: '', first: 1 },
      ],
    );
  });

  test('sizes match as near as a PDF keeps them', () => {
    assert.ok(sameSize([595.2, 841.9], [595, 842]));
    assert.ok(!sameSize([595, 842], [842, 595]));
    assert.ok(!sameSize([Number.NaN, 842], [595, 842]));
    assert.deepEqual(sizeOf([10, 20, 110, 220]), [100, 200]);
  });

  test('running out of memory is told apart from other failures', () => {
    assert.ok(isOutOfMemory(new Error('Aborted(OOM)')));
    assert.ok(isOutOfMemory(new Error('malloc of 1073741824 bytes failed')));
    assert.ok(isOutOfMemory(new RangeError('Array buffer allocation failed')));
    assert.ok(isOutOfMemory('out of memory'));
    assert.ok(!isOutOfMemory(new Error('cannot find object in xref')));
    assert.ok(!isOutOfMemory(new WorkFailure('out of memory')));
    assert.ok(!isOutOfMemory(null));
  });
});

describe('saving pages from one PDF', () => {
  test('pages come in the new order, and the PDF itself is untouched', async () => {
    const { input, dir } = await place(await made.text(4));
    const before = await hash(input);
    const seen: number[] = [];
    const result = await run(input, dir, onePart(p(3), p(1), p(0)), {
      progress: (percent) => seen.push(percent),
    });
    assert.deepEqual(result, { files: [path.join(dir, 'Saved.pdf')] });
    assert.deepEqual(await readdir(dir), ['Saved.pdf']);
    const pdf = await opened(result.files[0]);
    assert.deepEqual(textsOf(pdf), ['Page 4', 'Page 2', 'Page 1']);
    assert.equal(await hash(input), before);
    assert.deepEqual(seen, [100]);
  });

  test('links inside the PDF still go to the same page after a move', async () => {
    const { input, dir } = await place(await made.withLinks());
    const { files } = await run(input, dir, onePart(p(2), p(1), p(0)));
    const pdf = await opened(files[0]);
    const links = pdf.loadPage(2).getLinks();
    const inside = links.filter((link) => link.isExternal() === false);
    assert.equal(inside.length, 1);
    assert.equal(textOf(pdf, pdf.resolveLink(inside[0])), 'Page 3');
    assert.ok(
      links.some((link) => link.getURI() === made.links.web),
      'web links stay',
    );
  });

  test('a link to a page left out goes, and the others stay', async () => {
    const { input, dir } = await place(await made.withLinks());
    const { files } = await run(input, dir, onePart(p(0), p(1)));
    const pdf = await opened(files[0]);
    const uris = pdf
      .loadPage(0)
      .getLinks()
      .map((link) => link.getURI());
    assert.ok(!uris.some((uri) => uri.startsWith('#')), uris.join(' '));
    assert.ok(uris.includes(made.links.web));
    assert.ok(uris.includes(made.links.mail));
  });

  test('bookmarks follow their pages, and those to pages left out go', async () => {
    const { input, dir } = await place(await made.withOutline());
    const { files } = await run(input, dir, onePart(p(3), p(2), p(1), p(0)));
    const pdf = await opened(files[0]);
    const marks = new Map<string, number>();
    const walk = (items: ReturnType<PDFDocument['loadOutline']>) => {
      for (const item of items ?? []) {
        if (item.title !== undefined && item.page !== undefined) {
          marks.set(item.title, item.page);
        }
        walk(item.down ?? null);
      }
    };
    walk(pdf.loadOutline());
    const wanted = new Map<string, number>();
    const flat = (list: made.Mark[]) => {
      for (const mark of list) {
        wanted.set(mark.title, mark.page);
        flat(mark.down ?? []);
      }
    };
    flat(made.outline);
    assert.equal(marks.size, wanted.size);
    for (const [title, page] of wanted) {
      const now = marks.get(title);
      assert.ok(now !== undefined, title);
      assert.equal(textOf(pdf, now), made.pageWords(page + 1), title);
    }

    const second = await place(await made.withOutline());
    const dropped = await run(
      second.input,
      second.dir,
      onePart(p(0), p(1), p(2)),
    );
    marks.clear();
    walk((await opened(dropped.files[0])).loadOutline());
    assert.ok(!marks.has('Chapter 3'));
    assert.equal(marks.get('Part Two'), 2);
  });

  test('bookmarks can be left out', async () => {
    const { input, dir } = await place(await made.withOutline());
    const { files } = await run(input, dir, onePart(p(0), p(1)), {
      keep: { outline: false },
    });
    assert.equal((await opened(files[0])).loadOutline(), null);
  });

  test('a page used twice is two pages: drawing on one leaves its twin alone', async () => {
    const { input, dir } = await place(await made.text(2));
    const { files } = await run(input, dir, onePart(p(0), p(0), p(1)));
    const pdf = await opened(files[0]);
    assert.deepEqual(textsOf(pdf), ['Page 1', 'Page 1', 'Page 2']);
    assert.notEqual(pdf.findPage(0).asIndirect(), pdf.findPage(1).asIndirect());
    const copy = pageOf(pdf, 1);
    copy.createAnnotation('Square').setRect([50, 50, 150, 150]);
    copy.update();
    const again = (await openPdf(
      pdf.saveToBuffer({}).asUint8Array().slice(),
    )) as PDFDocument;
    assert.equal(pageOf(again, 1).getAnnotations().length, 1);
    assert.equal(pageOf(again, 0).getAnnotations().length, 0);
  });

  test('a copy takes its page’s links, each pointing where it did', async () => {
    const { input, dir } = await place(await made.withLinks());
    const { files } = await run(input, dir, onePart(p(0), p(2), p(0)));
    const pdf = await opened(files[0]);
    for (const index of [0, 2]) {
      const links = pdf.loadPage(index).getLinks();
      const inside = links.filter((link) => !link.isExternal());
      assert.equal(inside.length, 1, `page ${index}`);
      assert.equal(pdf.resolveLink(inside[0]), 1);
      assert.ok(links.some((link) => link.getURI() === made.links.web));
    }
    const annots = (index: number) =>
      pdf.findPage(index).get('Annots').resolve();
    assert.notEqual(annots(0).toString(), annots(2).toString());
  });

  test('a copy shares what is named by reference, never what is written in place', async () => {
    // Writing a file renumbers references in a value once for each place
    // that holds it, so a value held by a page and its copy could end up
    // pointing at nothing (the links test above shows it happening).
    const pdf = (await openPdf(await made.text(1))).asPDF();
    assert.ok(pdf);
    const font = pdf.findPage(0).get('Resources', 'Font', 'F1');
    const original = pdf.newDictionary();
    original.put('Font', { F1: font });
    original.put('Box', [0, 0, 10, 10]);
    const copy = copyInPlace(pdf, original);
    copy.get('Font').put('F2', font);
    copy.get('Box').push(20);
    assert.ok(original.get('Font', 'F2').isNull());
    assert.equal(original.get('Box').length, 4);
    assert.equal(copy.get('Font', 'F1').asIndirect(), font.asIndirect());
    assert.equal(copyInPlace(pdf, font), font);

    let deep = pdf.newArray();
    for (let i = 0; i < 100; i++) {
      const outer = pdf.newArray();
      outer.push(deep);
      deep = outer;
    }
    assert.throws(() => copyInPlace(pdf, deep), new RegExp(UNREADABLE));
  });

  test('a copy leaves form fields with the page it copies', async () => {
    const { input, dir } = await place(await made.withForm());
    const { files } = await run(input, dir, onePart(p(0), p(0)));
    const pdf = await opened(files[0]);
    assert.equal(pageOf(pdf, 0).getWidgets().length, 4);
    assert.equal(pageOf(pdf, 1).getWidgets().length, 0);
    assert.deepEqual(textsOf(pdf), ['A form', 'A form']);
  });

  test('form fields can be left out', async () => {
    const { input, dir } = await place(await made.withForm());
    const { files } = await run(input, dir, onePart(p(0)), {
      keep: { fields: false },
    });
    const pdf = await opened(files[0]);
    assert.equal(pageOf(pdf, 0).getWidgets().length, 0);
    assert.ok(pdf.getTrailer().get('Root', 'AcroForm').isNull());
  });

  test('turns add to a page’s own, and a copy turns apart from its twin', async () => {
    const { input, dir } = await place(await made.turned());
    const { files } = await run(
      input,
      dir,
      onePart(p(0, 90), p(1, 90), p(2, 270), p(3, 180), p(0)),
    );
    const pdf = await opened(files[0]);
    const rotate = (index: number) =>
      pdf.findPage(index).getInheritable('Rotate').asNumber();
    assert.deepEqual([0, 1, 2, 3, 4].map(rotate), [90, 180, 90, 90, 0]);
    const [width, height] = made.sizes.a4;
    assert.deepEqual(sizeAt(pdf, 0), [height, width]);
    assert.deepEqual(sizeAt(pdf, 1), [width, height]);
    assert.deepEqual(sizeAt(pdf, 4), [width, height]);
  });

  test('cropped pages keep what they show', async () => {
    const { input, dir } = await place(await made.cropped());
    const { files } = await run(input, dir, onePart(p(2), p(1, 90), p(0)));
    const pdf = await opened(files[0]);
    assert.deepEqual(sizeAt(pdf, 0), [400, 300]);
    assert.deepEqual(sizeAt(pdf, 1), [400, 300]);
    assert.deepEqual(sizeAt(pdf, 2), [523, 770]);
  });

  test('pages of different sizes keep theirs', async () => {
    const { input, dir } = await place(await made.mixedSizes());
    const { files } = await run(input, dir, onePart(p(4), p(2), p(0)));
    const pdf = await opened(files[0]);
    assert.deepEqual(
      [0, 1, 2].map((index) => sizeAt(pdf, index)),
      [4, 2, 0].map((index) => [...made.mixedSizesPages[index]]),
    );
  });

  test('page labels follow their pages', async () => {
    const { input, dir } = await place(await made.labelled());
    const { files } = await run(input, dir, onePart(p(3), p(2), p(1), p(0)));
    assert.deepEqual(labelsOf(await opened(files[0])), ['2', '1', 'ii', 'i']);

    const second = await place(await made.labelled());
    const mixed = await run(
      second.input,
      second.dir,
      onePart(p(0), p(1), ['b', 200, 300], p(2), p(2), p(3)),
    );
    assert.deepEqual(labelsOf(await opened(mixed.files[0])), [
      'i',
      'ii',
      '',
      '1',
      '1',
      '2',
    ]);
  });

  test('a PDF without labels gets none', async () => {
    const { input, dir } = await place(await made.text(3));
    const { files } = await run(input, dir, onePart(p(2), p(0)));
    const pdf = await opened(files[0]);
    assert.deepEqual(labelsOf(pdf), ['1', '2']);
    assert.ok(pdf.getTrailer().get('Root', 'PageLabels').isNull());
  });

  test('a blank page is the size asked, with nothing on it', async () => {
    const { input, dir } = await place(await made.text(1));
    const { files } = await run(
      input,
      dir,
      onePart(['b', 200, 300], p(0), ['b', 842, 595]),
    );
    const pdf = await opened(files[0]);
    assert.deepEqual(textsOf(pdf), ['', 'Page 1', '']);
    assert.deepEqual(sizeAt(pdf, 0), [200, 300]);
    assert.deepEqual(sizeAt(pdf, 2), [842, 595]);
  });

  test('each part is a file of its own, named as asked and safely', async () => {
    const { input, dir } = await place(await made.text(5));
    const { files } = await run(input, dir, {
      v: 1,
      parts: [
        { name: 'Lease', pages: [p(0), p(1)] },
        { name: 'lease', pages: [p(4), p(0)] },
        { name: '../Outside', pages: [p(2)] },
        { name: '', pages: [p(3)] },
      ],
    });
    assert.deepEqual(
      files.map((file) => path.relative(dir, file)),
      ['Lease.pdf', 'lease 2.pdf', '-Outside.pdf', 'PDF.pdf'],
    );
    assert.deepEqual((await readdir(dir)).sort(), [
      '-Outside.pdf',
      'Lease.pdf',
      'PDF.pdf',
      'lease 2.pdf',
    ]);
    const texts = await Promise.all(
      files.map(async (file) => textsOf(await opened(file))),
    );
    assert.deepEqual(texts, [
      ['Page 1', 'Page 2'],
      ['Page 5', 'Page 1'],
      ['Page 3'],
      ['Page 4'],
    ]);
  });

  test('a part’s changes never reach another part', async () => {
    const { input, dir } = await place(await made.text(2));
    const { files } = await run(input, dir, {
      v: 1,
      parts: [
        { name: 'Turned', pages: [p(0, 90)] },
        { name: 'Plain', pages: [p(0), p(1)] },
      ],
    });
    const plain = await opened(files[1]);
    assert.equal(plain.findPage(0).getInheritable('Rotate').asNumber(), 0);
    assert.equal(plain.countPages(), 2);
  });

  test('a locked PDF opens with its password, and stays locked', async () => {
    const password = 'Clé, "quoted" 🔑';
    const { input, dir } = await place(await made.locked(password));
    const { files } = await run(input, dir, onePart(p(1), p(0)), {
      secrets: { open: [password] },
    });
    const document = await openPdf(await readFile(files[0]));
    assert.ok(document.needsPassword());
    assert.ok(document.authenticatePassword(password));
    assert.deepEqual(textsOf(document), ['Page 2', 'Page 1']);
  });

  test('a locked PDF with the wrong password, or none, saves nothing', async () => {
    const { input, dir } = await place(await made.locked('right'));
    for (const secrets of [{ open: ['wrong'] }, {}]) {
      const { message, left } = await failing(input, dir, onePart(p(0)), {
        secrets,
      });
      assert.equal(message, LOCKED);
      assert.ok(!message.includes('wrong'));
      assert.deepEqual(left, []);
    }
  });

  test('a PDF with only limits is saved without a password', async () => {
    const { input, dir } = await place(await made.limited('owner'));
    const { files } = await run(input, dir, onePart(p(1)));
    assert.deepEqual(textsOf(await opened(files[0])), ['Page 2']);
  });

  test('a damaged PDF is repaired, and its pages saved', async () => {
    const { input, dir } = await place(await made.truncated());
    const { files } = await run(input, dir, onePart(p(4), p(0)));
    assert.deepEqual(textsOf(await opened(files[0])), ['Page 5', 'Page 1']);
  });

  test('a file that isn’t a PDF, or isn’t there, is told plainly', async () => {
    const { input, dir } = await place(made.notPdf());
    assert.deepEqual(await failing(input, dir, onePart(p(0))), {
      message: UNREADABLE,
      left: [],
    });
    const missing = path.join(root, 'nowhere', 'Lease.pdf');
    const gone = await failing(missing, dir, onePart(p(0)));
    assert.equal(gone.message, GONE);
    assert.ok(!gone.message.includes(root));
    assert.equal((await failing(root, dir, onePart(p(0)))).message, GONE);
  });

  test('a page the PDF doesn’t have stops the job, and nothing is left', async () => {
    const { input, dir } = await place(await made.text(2));
    const { message, left } = await failing(input, dir, {
      v: 1,
      parts: [
        { name: 'First', pages: [p(0)] },
        { name: 'Second', pages: [p(5)] },
      ],
    });
    assert.equal(message, CHANGED);
    assert.deepEqual(left, []);
  });

  test('a job no longer wanted stops, and leaves nothing', async () => {
    const { input, dir } = await place(await made.text(3));
    const controller = new AbortController();
    controller.abort();
    const { left } = await failing(input, dir, onePart(p(0)), {
      signal: controller.signal,
    });
    assert.deepEqual(left, []);

    // Stopped after the first part is written.
    const later = new AbortController();
    const after = await failing(
      input,
      dir,
      {
        v: 1,
        parts: [
          { name: 'One', pages: [p(0)] },
          { name: 'Two', pages: [p(1)] },
        ],
      },
      { signal: later.signal, progress: () => later.abort() },
    );
    assert.deepEqual(after.left, []);
  });

  test('several PDFs are handed on to be joined', async () => {
    const { input, dir } = await place(await made.text(1));
    const job: Extract<PdfJob, { kind: 'pages' }> = {
      kind: 'pages',
      inputs: [input, input],
      plan: { v: 1, parts: [{ name: 'Both', pages: [p(0), ['p', 1, 0, 0]] }] },
      keep: keepAll,
    };
    const { files } = await runPages(job, {
      dir,
      secrets: {},
      signal: new AbortController().signal,
      progress: () => {},
    });
    assert.deepEqual(textsOf(await opened(files[0])), ['Page 1', 'Page 1']);
  });

  test('the worker runs the job and names only the files it made', async () => {
    const { input, dir } = await place(await made.text(2));
    const got: unknown[] = [];
    serveJob((message) => got.push(message))({
      type: 'run',
      id: 'job-1',
      job: {
        kind: 'pages',
        inputs: [input],
        plan: onePart(p(1)),
        keep: keepAll,
      },
      dir,
    });
    for (let i = 0; i < 200 && got.length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await tick();
    }
    assert.deepEqual(got, [
      { type: 'progress', id: 'job-1', percent: 100 },
      {
        type: 'done',
        id: 'job-1',
        result: { files: [path.join(dir, 'Saved.pdf')] },
      },
    ]);
  });
});

describe('writing a checked file', () => {
  /** A one-page PDF to write. */
  async function onePage() {
    const document = await openPdf(await made.text(1));
    const pdf = document.asPDF();
    assert.ok(pdf);
    return pdf;
  }

  test('a file is given its name only once its check passes', async () => {
    const { dir } = await place(await made.text(1));
    const target = path.join(dir, 'Out.pdf');
    let checked = '';
    await writeChecked(await onePage(), target, async (file) => {
      checked = file;
      assert.equal(path.dirname(file), dir);
      assert.notEqual(file, target);
      assert.deepEqual(await readdir(dir), [path.basename(file)]);
    });
    assert.ok(checked);
    assert.deepEqual(await readdir(dir), ['Out.pdf']);
  });

  test('a failed check leaves no file', async () => {
    const { dir } = await place(await made.text(1));
    const target = path.join(dir, 'Out.pdf');
    await assert.rejects(
      writeChecked(await onePage(), target, async () => {
        throw new WorkFailure(NOT_SAVED);
      }),
      new RegExp(NOT_SAVED),
    );
    assert.deepEqual(await readdir(dir), []);
    await assert.rejects(
      writeChecked(await onePage(), target, async () => {
        throw new Error('Aborted(OOM)');
      }),
      (error: Error) => error.message === TOO_BIG,
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('a file with the wrong pages fails its check', async () => {
    const { dir } = await place(await made.text(1));
    const target = path.join(dir, 'Out.pdf');
    for (const sizes of [
      [],
      [made.sizes.letter],
      [made.sizes.a4, made.sizes.a4],
    ]) {
      await assert.rejects(
        writeChecked(await onePage(), target, (file) =>
          verifySaved(file, { sizes, password: '' }),
        ),
        new RegExp(NOT_SAVED),
      );
    }
    assert.deepEqual(await readdir(dir), []);
    await writeChecked(await onePage(), target, (file) =>
      verifySaved(file, { sizes: [made.sizes.a4], password: '' }),
    );
    assert.deepEqual(await readdir(dir), ['Out.pdf']);
  });

  test('a locked file fails its check without its password', async () => {
    const { input } = await place(await made.locked('right'));
    await assert.rejects(
      verifySaved(input, {
        sizes: [made.sizes.a4, made.sizes.a4],
        password: '',
      }),
      new RegExp(NOT_SAVED),
    );
    await verifySaved(input, {
      sizes: [made.sizes.a4, made.sizes.a4],
      password: 'right',
    });
  });
});
