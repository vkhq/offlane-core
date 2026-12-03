// Sign PDF: where things snap to on a page, read from real pages' words and
// fields; what its main button says and why it is off; what a run sends and
// the handler's check of it, a hostile page's included; and the handler
// through the queue, with the job it asks for caught. Documents,
// signatures and passwords are made up.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { setPdfJobs } from '../../../src/pdf/pool';
import {
  SignatureGone,
  SignatureStore,
  serveSignatures,
  signaturePng,
} from '../../../src/pdf/signatures';
import { loadEngine } from '../../../src/pdf/worker/engine';
import { answerFields } from '../../../src/pdf/worker/fields';
import { answerOpen, forget } from '../../../src/pdf/worker/open';
import { answerText } from '../../../src/pdf/worker/text';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { type PdfJob, checkJob } from '../../../shared/pdf/jobs';
import { MAX_THINGS, type Thing } from '../../../shared/pdf/place';
import { MAX_TARGETS, usableTargets } from '../../../shared/pdf/snap';
import type { FormField, Word } from '../../../shared/pdf/text';
import {
  type ToolJob,
  onlyTickets,
  parseValues,
  summarizeOptions,
  withoutSecrets,
} from '../../../shared/tools';
import handler from '../../../tools/pdf/sign-pdf/handler';
import { options } from '../../../tools/pdf/sign-pdf/options';
import {
  INITIALS_HEIGHT,
  MAX_LABELS,
  MIN_ROOM,
  NOTHING_PLACED,
  NOT_YET,
  PICTURE_GONE,
  SIGNATURE_GONE,
  SIGNATURE_HEIGHT,
  UNREADABLE,
  WIDEST,
  carriedFor,
  mainLabel,
  markOf,
  nameFor,
  pagesSigned,
  picturesGone,
  readSent,
  runValues,
  saveReason,
  sentOf,
  targetsFrom,
  workOf,
} from '../../../tools/pdf/sign-pdf/work';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sign-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  setPdfJobs(null);
  serveSignatures(null);
});

const A4 = [595, 842] as const;
const SIG = 'a'.repeat(32);
const INITIALS = 'b'.repeat(32);

// Where things snap to.

let wordLine = 0;
/** Words on one line, each `[text, x, width]`, at `y`, 12 points tall. */
function lineOf(y: number, ...words: [string, number, number][]): Word[] {
  const line = wordLine++;
  return words.map(([text, x, w]) => ({
    text,
    box: [x, y, w, 12],
    line,
    block: 0,
    hyphen: false,
  }));
}

const field = (over: Partial<FormField>): FormField => ({
  name: 'Sign',
  kind: 'signature',
  page: 0,
  box: [300, 700, 200, 40],
  value: false,
  choices: [],
  option: null,
  readOnly: false,
  needed: false,
  multiline: false,
  maxLength: null,
  ...over,
});

describe('where things snap to on a page', () => {
  test('an empty signature field, on its own page only', () => {
    const fields = [
      field({}),
      field({ name: 'Other page', page: 1, box: [10, 10, 100, 30] }),
      field({ name: 'Signed', value: true, box: [10, 100, 100, 30] }),
      field({ name: 'Locked', readOnly: true, box: [10, 200, 100, 30] }),
      field({ name: 'Text', kind: 'text', box: [10, 300, 100, 30] }),
    ];
    assert.deepEqual(targetsFrom([], fields, 0, A4), [
      { kind: 'field', box: [300, 700, 200, 40], name: 'Signature Field' },
    ]);
    assert.equal(targetsFrom([], fields, 1, A4).length, 1);
  });

  test('a rule after a label is the line, whatever its case or accents', () => {
    const words = [
      ...lineOf(600, ['Signature:', 72, 60], ['____________', 140, 150]),
      ...lineOf(
        640,
        ['SIGN', 72, 30],
        ['HERE', 106, 34],
        ['.........', 150, 90],
      ),
      ...lineOf(
        680,
        ['Initials', 72, 40],
        ['__________', 120, 80],
        ['ok', 210, 20],
      ),
    ];
    assert.deepEqual(targetsFrom(words, [], 0, A4), [
      { kind: 'line', box: [140, 600, 150, 12], name: 'Signature' },
      { kind: 'line', box: [150, 640, 90, 12], name: 'Sign Here' },
      { kind: 'line', box: [120, 680, 80, 12], name: 'Initials' },
    ]);
  });

  test('a rule of several words is one line', () => {
    const words = lineOf(
      600,
      ['Date', 72, 26],
      [':', 98, 4],
      ['______', 110, 60],
      ['______', 172, 60],
    );
    assert.deepEqual(targetsFrom(words, [], 0, A4), [
      { kind: 'line', box: [110, 600, 122, 12], name: 'Date' },
    ]);
  });

  test('a rule run on from its label is the part after the letters', () => {
    // "Signature:" is 10 of its 20 letters, so the rule is the right half.
    const words = lineOf(600, ['Signature:__________', 72, 200]);
    assert.deepEqual(targetsFrom(words, [], 0, A4), [
      { kind: 'line', box: [172, 600, 100, 12], name: 'Signature' },
    ]);
  });

  test('a label with a colon and room after it: the room, to the next words', () => {
    const open = lineOf(600, ['Date:', 72, 30]);
    assert.deepEqual(targetsFrom(open, [], 0, A4), [
      // To 36 points from the page's right edge.
      { kind: 'line', box: [106, 600, 595 - 36 - 106, 12], name: 'Date' },
    ]);
    const until = lineOf(600, ['Signed:', 72, 40], ['Witness:', 300, 50]);
    assert.deepEqual(targetsFrom(until, [], 0, A4)[0].box, [
      116,
      600,
      300 - 4 - 116,
      12,
    ]);
    // Too little room is none.
    const tight = lineOf(600, ['Date:', 72, 30], ['1', 106 + MIN_ROOM - 10, 8]);
    assert.deepEqual(targetsFrom(tight, [], 0, A4), []);
  });

  test('a label on a line of its own looks for a rule just over it', () => {
    const words = [
      ...lineOf(580, ['______________________', 72, 180]),
      ...lineOf(596, ['Signature', 90, 60]),
      // Far below any rule: nothing.
      ...lineOf(760, ['Date', 72, 26]),
    ];
    assert.deepEqual(targetsFrom(words, [], 0, A4), [
      { kind: 'line', box: [72, 580, 180, 12], name: 'Signature' },
    ]);
  });

  test('the same words in a sentence, an ellipsis, or a short rule are not', () => {
    const words = [
      ...lineOf(
        100,
        ['The', 72, 20],
        ['date', 96, 26],
        ['of', 126, 12],
        ['signature', 142, 50],
        ['is', 196, 10],
      ),
      ...lineOf(120, ['Date', 72, 26], ['...', 100, 10], ['later', 114, 30]),
      ...lineOf(140, ['Signature', 72, 50], ['___', 126, 20]),
      ...lineOf(160, ['Firma:', 72, 30], ['__________', 106, 100]),
    ];
    assert.deepEqual(targetsFrom(words, [], 0, A4), []);
  });

  test('a place found twice is one target, and every target is usable', () => {
    const words = [
      ...lineOf(600, ['Signature:', 72, 60], ['____________', 140, 150]),
      ...lineOf(600, ['Signature:', 72, 60], ['____________', 140, 150]),
    ];
    const targets = targetsFrom(words, [field({})], 0, A4);
    assert.equal(targets.length, 2);
    assert.equal(usableTargets(targets), targets);
  });

  test('a page made of thousands of labels and rules is looked at only so far', () => {
    const words: Word[] = [];
    for (let i = 0; i < 20_000; i++) {
      words.push(...lineOf(i % 800, ['______________', 72, 100]));
      words.push(...lineOf((i % 800) + 14, ['Date', 72, 26]));
    }
    words.push(...lineOf(10, ['Signature:', 72, 60], ['__________', 140, 100]));
    // The best of several tries, with room to spare: the suite runs at once.
    let best = Infinity;
    let targets: ReturnType<typeof targetsFrom> = [];
    for (let i = 0; i < 3; i++) {
      const start = performance.now();
      targets = targetsFrom(words, [], 0, A4);
      best = Math.min(best, performance.now() - start);
    }
    assert.ok(best < 500, `${best} ms`);
    assert.ok(targets.length <= MAX_LABELS);
    const fields = Array.from({ length: 2_000 }, (_, i) =>
      field({ name: `f${i}`, box: [i % 500, i % 800, 50, 20] }),
    );
    assert.ok(targetsFrom([], fields, 0, A4).length <= MAX_TARGETS);
  });

  test('from a real page: the rule after its label, and the form’s field', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
    const resources = pdf.addObject({ Font: { F1: font } });
    const lines = [
      'BT /F1 12 Tf 72 700 Td (Please sign below.) Tj ET',
      'BT /F1 12 Tf 72 600 Td (Signature: ______________________) Tj ET',
      'BT /F1 12 Tf 72 560 Td (Date: ____________) Tj ET',
    ].join('\n');
    pdf.insertPage(-1, pdf.addPage([0, 0, 595, 842], 0, resources, lines));
    const bytes = pdf.saveToBuffer({}).asUint8Array().slice();

    const read = async (bytes: Uint8Array, doc: string) => {
      const file = path.join(root, `${doc}.pdf`);
      writeFileSync(file, bytes);
      const signal = new AbortController().signal;
      const told = await answerOpen(
        { do: 'open', doc, path: file },
        { signal },
      );
      assert.equal(told.state, 'ready');
      try {
        const text = await answerText({ do: 'text', doc, page: 0 }, { signal });
        const fields = (await answerFields(
          { do: 'fields', doc },
          { signal },
        )) as FormField[];
        return { words: text.words, fields };
      } finally {
        forget(doc);
      }
    };

    const page = await read(bytes, 'sign_lines_0000000000');
    const targets = targetsFrom(page.words, page.fields, 0, A4);
    assert.deepEqual(
      targets.map(({ name }) => name),
      ['Signature', 'Date'],
    );
    // Each rule's bottom is at its line of text, measured from the top,
    // and starts after its label.
    for (const [target, baseline] of [
      [targets[0], 600],
      [targets[1], 560],
    ] as const) {
      const [x, y, w, h] = target.box;
      assert.ok(x > 72 + 25 && w > 50, JSON.stringify(target));
      assert.ok(Math.abs(y + h - (842 - baseline)) < 5, JSON.stringify(target));
    }
    assert.ok(targets[0].box[1] < targets[1].box[1], 'in reading order');

    const form = await read(await made.withForm(), 'sign_form_00000000000');
    const fieldTargets = targetsFrom(form.words, form.fields, 0, A4);
    assert.equal(
      fieldTargets.filter(({ kind }) => kind === 'field').length,
      1,
      'the empty signature field',
    );
  });
});

// The button, and why it is off.

const thing = (over: Partial<Thing> & Pick<Thing, 'id'>): Thing =>
  ({
    kind: 'picture',
    picture: SIG,
    page: 0,
    box: [72, 600, 120, 40],
    ...over,
  }) as Thing;

describe('the main button', () => {
  test('counts the pages signed, not the things', () => {
    assert.equal(mainLabel([]), 'Sign');
    const one = [thing({ id: 't1' }), thing({ id: 't2', kind: 'tick' })];
    assert.equal(pagesSigned(one), 1);
    assert.equal(mainLabel(one), 'Sign 1 Page');
    const three = [
      ...one,
      thing({ id: 't3', page: 2 }),
      thing({ id: 't4', page: 5 }),
    ];
    assert.equal(mainLabel(three), 'Sign 3 Pages');
  });

  test('is off with nothing placed, a signature gone, or in a version that can’t save', () => {
    const have = new Set([SIG]);
    assert.equal(saveReason([], have), NOTHING_PLACED);
    const things = [
      thing({ id: 't1' }),
      thing({ id: 't2', picture: INITIALS }),
    ];
    assert.deepEqual(picturesGone(things, have), ['t2']);
    assert.equal(saveReason(things, have), PICTURE_GONE);
    assert.equal(saveReason([things[0]], have), '');
    assert.equal(saveReason([things[0]], have, false), NOT_YET);
    // A tick needs no signature.
    assert.equal(
      saveReason([thing({ id: 't3', kind: 'tick' })], new Set(), true),
      '',
    );
  });

  test('text with nothing typed in it isn’t counted, and alone saves nothing', () => {
    const empty = {
      id: 't1',
      kind: 'text',
      text: ' \n ',
      size: 12,
      page: 3,
      box: [72, 72, 48, 29],
    } as const satisfies Thing;
    assert.equal(pagesSigned([empty]), 0);
    assert.equal(mainLabel([empty]), 'Sign');
    assert.equal(saveReason([empty], new Set()), NOTHING_PLACED);
    const typed = { ...empty, id: 't2', text: 'Paid', page: 4 };
    assert.equal(mainLabel([empty, typed]), 'Sign 1 Page');
    assert.equal(saveReason([empty, typed], new Set()), '');
  });

  test('a signature is picked up its own shape, initials smaller', () => {
    const wide = carriedFor({
      id: SIG,
      label: 'Signature',
      width: 600,
      height: 200,
    });
    assert.equal(wide.kind, 'picture');
    assert.equal(wide.height, SIGNATURE_HEIGHT);
    assert.equal(wide.width, SIGNATURE_HEIGHT * 3);
    assert.equal(wide.name, 'Signature');
    const initials = carriedFor({
      id: INITIALS,
      label: 'My Initials',
      width: 300,
      height: 200,
    });
    assert.equal(initials.name, 'Initials');
    assert.equal(initials.height, INITIALS_HEIGHT);
    // A very wide one is made to fit, its shape kept.
    const long = carriedFor({
      id: SIG,
      label: 'Typed Signature',
      width: 4000,
      height: 100,
    });
    assert.ok(Math.abs(long.width - WIDEST) < 1e-9);
    assert.ok(Math.abs(long.width / long.height - 40) < 1e-9);
    // A picture with no size is still placeable.
    const odd = carriedFor({
      id: SIG,
      label: 'Signature',
      width: 0,
      height: 0,
    });
    assert.ok(odd.width > 0 && odd.height > 0);
  });

  test('what is placed is kept by the file, not by an id', () => {
    assert.equal(markOf('Lease.pdf', 3356, 12), markOf('Lease.pdf', 3356, 12));
    assert.notEqual(
      markOf('Lease.pdf', 3356, 12),
      markOf('Lease.pdf', 3357, 12),
    );
    assert.notEqual(
      markOf('Lease.pdf', 3356, 12),
      markOf('Lease.pdf', 3356, 11),
    );
    // A name can't make two files' marks the same.
    assert.notEqual(markOf('a\n1', 2, 3), markOf('a', 1, 2));
  });

  test('names the copy after the file', () => {
    assert.equal(nameFor('Lease.pdf'), 'Lease-signed');
    assert.equal(nameFor('Lease.PDF'), 'Lease-signed');
    assert.equal(nameFor(undefined), 'PDF-signed');
  });
});

// What a run sends, and the handler's check of it.

describe('what a run sends', () => {
  const things: Thing[] = [
    thing({ id: 't1', name: 'Signature', box: [72.123456, 600, 120, 40] }),
    {
      id: 't2',
      kind: 'text',
      text: '2 December 2026',
      size: 12,
      page: 1,
      box: [72, 100, 100, 15],
    },
    { id: 't3', kind: 'tick', page: 1, box: [10, 10, 14, 14] },
    { id: 't4', kind: 'cross', page: 1, box: [30, 10, 14, 14] },
    { id: 't5', kind: 'box', page: 1, box: [50, 50, 100, 100] },
  ];

  test('is the things by id, never a path or a picture, boxes to a hundredth', () => {
    const sent = sentOf(things);
    assert.deepEqual(sent, [
      { kind: 'picture', page: 0, box: [72.12, 600, 120, 40], signature: SIG },
      {
        kind: 'text',
        page: 1,
        box: [72, 100, 100, 15],
        text: '2 December 2026',
        size: 12,
      },
      { kind: 'tick', page: 1, box: [10, 10, 14, 14] },
      { kind: 'cross', page: 1, box: [30, 10, 14, 14] },
    ]);
    const values = runValues(things, '  Mine ', false);
    assert.equal(values.name, 'Mine');
    assert.equal(values.flatten, false);
    assert.deepEqual(readSent(values.things), sent);
    // Two saves of the same things are the same work; ids don't count.
    assert.equal(
      workOf(things),
      workOf(things.map((one, i) => ({ ...one, id: `x${i}` }))),
    );
  });

  test('text is sent with its colour when it is blue, and not at all when empty', () => {
    const texts: Thing[] = [
      {
        id: 't1',
        kind: 'text',
        text: 'Paid',
        size: 14,
        colour: 'blue',
        date: { day: '2026-12-02', style: 'medium' },
        page: 0,
        box: [10, 10, 40, 16.8],
      },
      {
        id: 't2',
        kind: 'text',
        text: 'Plain',
        size: 9,
        colour: 'black',
        page: 0,
        box: [10, 40, 40, 10.8],
      },
      {
        id: 't3',
        kind: 'text',
        text: '',
        size: 9,
        page: 1,
        box: [1, 1, 36, 9],
      },
    ];
    const sent = sentOf(texts);
    assert.deepEqual(sent, [
      {
        kind: 'text',
        page: 0,
        box: [10, 10, 40, 16.8],
        text: 'Paid',
        size: 14,
        colour: 'blue',
      },
      {
        kind: 'text',
        page: 0,
        box: [10, 40, 40, 10.8],
        text: 'Plain',
        size: 9,
      },
    ]);
    assert.deepEqual(readSent(JSON.stringify(sent)), sent);
    // A colour a screen doesn't offer is refused, with all the rest.
    const red = [{ ...sent[0], colour: 'red' }];
    assert.equal(readSent(JSON.stringify(red)), null);
    const black = [{ ...sent[1], colour: 'black' }];
    assert.deepEqual(readSent(JSON.stringify(black)), black);
  });

  test('a hostile page’s things are refused whole', () => {
    const good = { kind: 'tick', page: 0, box: [1, 1, 14, 14] };
    const bad: unknown[] = [
      {
        kind: 'picture',
        page: 0,
        box: [1, 1, 10, 10],
        signature: '/etc/passwd',
      },
      {
        kind: 'picture',
        page: 0,
        box: [1, 1, 10, 10],
        file: '/tmp/x.png',
        signature: 'A'.repeat(32),
      },
      {
        kind: 'picture',
        page: 0,
        box: [1, 1, 10, 10],
        signature: '../' + 'a'.repeat(29),
      },
      { kind: 'box', page: 0, box: [1, 1, 10, 10] },
      { kind: 'tick', page: -1, box: [1, 1, 10, 10] },
      { kind: 'tick', page: 1.5, box: [1, 1, 10, 10] },
      { kind: 'tick', page: 20_000, box: [1, 1, 10, 10] },
      { kind: 'tick', page: 0, box: [1, 1, 10] },
      { kind: 'tick', page: 0, box: [-1, 1, 10, 10] },
      { kind: 'tick', page: 0, box: [1, 1, 0, 10] },
      { kind: 'tick', page: 0, box: [1, 1, 1e9, 10] },
      { kind: 'tick', page: 0, box: [1, 1, Number.NaN, 10] },
      { kind: 'tick', page: 0, box: ['1', 1, 10, 10] },
      {
        kind: 'text',
        page: 0,
        box: [1, 1, 10, 10],
        text: 'x'.repeat(2_001),
        size: 12,
      },
      { kind: 'text', page: 0, box: [1, 1, 10, 10], text: 'x', size: 1_000 },
      { kind: 'text', page: 0, box: [1, 1, 10, 10], text: 7, size: 12 },
      null,
      'tick',
      [good],
    ];
    for (const one of bad) {
      assert.equal(
        readSent(JSON.stringify([good, one])),
        null,
        JSON.stringify(one),
      );
    }
    for (const text of [
      '',
      'not json',
      '{}',
      '[]',
      '{"0":1}',
      null,
      7,
      ['[]'],
    ]) {
      assert.equal(readSent(text), null, String(text));
    }
    assert.equal(
      readSent(JSON.stringify(Array(MAX_THINGS + 1).fill(good))),
      null,
    );
    assert.equal(
      readSent(JSON.stringify(Array(MAX_THINGS).fill(good)))?.length,
      MAX_THINGS,
    );
    // Other keys are left behind.
    const [only] = readSent(
      JSON.stringify([{ ...good, file: '/etc/passwd', __proto__: { x: 1 } }]),
    )!;
    assert.deepEqual(Object.keys(only).sort(), ['box', 'kind', 'page']);
  });

  test('its things are never summed up or kept, nor a password', () => {
    const values = parseValues(options, {
      things: '[{"kind":"tick"}]',
      name: 'Mine',
      flatten: false,
      password: 'made-up password',
    });
    assert.equal(values.flatten, false);
    assert.equal(onlyTickets(options, values).password, '');
    assert.deepEqual(summarizeOptions(options, values), ['Mine']);
    assert.equal('password' in withoutSecrets(options, values), false);
    // Make Permanent is on unless turned off.
    assert.equal(parseValues(options, {}).flatten, true);
  });
});

// The handler, through the queue.

/** A PNG, made up: only its bytes are looked at here. */
const png = (n: number) => Buffer.from([0x89, 0x50, 0x4e, 0x47, n]);

/** The signatures main holds, as the handler reaches them. */
function serve(held: Record<string, Buffer>) {
  const asked: string[] = [];
  serveSignatures({
    png: async (id) => {
      asked.push(String(id));
      const found = held[String(id)];
      if (!found) throw new SignatureGone('This signature is gone.');
      return found;
    },
  });
  return asked;
}

/** A job runner that makes the result, keeping each job and what its
 *  pictures held while it ran. */
function catchJobs() {
  const jobs: { job: PdfJob; pictures: Buffer[] }[] = [];
  setPdfJobs({
    run: async (job, { dir }) => {
      assert.ok(checkJob(job), 'a job the worker would take');
      const pictures =
        job.kind === 'place'
          ? [
              ...new Set(
                job.things.flatMap((one) =>
                  one.kind === 'picture' ? [one.file] : [],
                ),
              ),
            ].map((file) => readFileSync(file))
          : [];
      jobs.push({ job, pictures });
      const file = path.join(dir, 'signed.pdf');
      writeFileSync(file, '%PDF-1.7 made up');
      return { files: [file] };
    },
  });
  return jobs;
}

function ended(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const look = (job: ToolJob) => {
      if (job.id !== id) return;
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', look);
        resolve(job);
      }
    };
    queue.on('job-updated', look);
  });
}

let cases = 0;
async function runSign(values: Record<string, unknown>) {
  const at = path.join(root, `case-${cases++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, 'Lease.pdf');
  writeFileSync(input, await made.text(3));
  const queue = new ToolQueue({
    handlers: new Map([['sign-pdf', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const [job] = queue.run('sign-pdf', { files: [input], links: [], values });
  return { job: await ended(queue, job.id), save, input };
}

describe('saving a signed copy', () => {
  const things: Thing[] = [
    thing({ id: 't1', page: 0 }),
    thing({ id: 't2', page: 1, box: [400, 700, 60, 20] }),
    thing({ id: 't3', page: 2, picture: INITIALS, box: [500, 780, 40, 28] }),
    { id: 't4', kind: 'tick', page: 2, box: [72, 72, 14, 14] },
  ];

  test('puts each signature’s own picture where it was placed', async () => {
    const asked = serve({ [SIG]: png(1), [INITIALS]: png(2) });
    const jobs = catchJobs();
    const { job, save, input } = await runSign(runValues(things, '', true));
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(jobs.length, 1);
    const { job: sent, pictures } = jobs[0];
    assert.equal(sent.kind, 'place');
    if (sent.kind !== 'place') return;
    assert.equal(sent.input, input);
    assert.equal(sent.flatten, true);
    assert.deepEqual(sent.fields, []);
    assert.deepEqual(
      sent.things.map((one) => [one.kind, one.page, one.box]),
      things.map((one) => [one.kind, one.page, one.box]),
    );
    // Each signature read and written once, however often it is placed.
    assert.deepEqual(asked, [SIG, INITIALS]);
    assert.deepEqual(pictures, [png(1), png(2)]);
    const files = sent.things.flatMap((one) =>
      one.kind === 'picture' ? [one.file] : [],
    );
    assert.equal(files[0], files[1]);
    // Its pictures are gone once it ends, and only the copy is left.
    for (const file of files) assert.equal(existsSync(file), false);
    assert.deepEqual(readdirSync(save), ['Lease-signed.pdf']);
  });

  test('typed text goes to the job in its colour', async () => {
    serve({});
    const jobs = catchJobs();
    const typed: Thing[] = [
      {
        id: 't1',
        kind: 'text',
        text: '2 Dec 2026',
        size: 12,
        colour: 'blue',
        page: 1,
        box: [300, 700, 70, 14.4],
      },
    ];
    const { job } = await runSign(runValues(typed, '', false));
    assert.equal(job.status, 'done', job.error ?? '');
    const [{ job: sent }] = jobs;
    assert.ok(sent.kind === 'place');
    assert.deepEqual(sent.things, [
      {
        kind: 'text',
        page: 1,
        box: [300, 700, 70, 14.4],
        text: '2 Dec 2026',
        size: 12,
        colour: 'blue',
      },
    ]);
  });

  test('named as typed, with Make Permanent off', async () => {
    serve({ [SIG]: png(1), [INITIALS]: png(2) });
    const jobs = catchJobs();
    const { job, save } = await runSign(
      runValues(things.slice(0, 1), 'Lease (signed by me)', false),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(jobs[0].job.kind === 'place' && jobs[0].job.flatten, false);
    assert.deepEqual(readdirSync(save), ['Lease (signed by me).pdf']);
  });

  test('a signature deleted since it was placed is said so, and nothing is made', async () => {
    serve({ [SIG]: png(1) });
    const jobs = catchJobs();
    const { job, save } = await runSign(runValues(things, '', true));
    assert.equal(job.status, 'failed');
    assert.equal(job.error, SIGNATURE_GONE);
    assert.equal(jobs.length, 0);
    assert.deepEqual(readdirSync(save), []);
  });

  test('things it can’t read are refused before anything is read', async () => {
    const asked = serve({ [SIG]: png(1) });
    const jobs = catchJobs();
    for (const sent of [
      '[]',
      '[{"kind":"picture","page":0,"box":[1,1,9,9],"signature":"/etc/passwd"}]',
    ]) {
      const { job, save } = await runSign({
        things: sent,
        name: '',
        flatten: true,
      });
      assert.equal(job.status, 'failed');
      assert.equal(job.error, UNREADABLE);
      assert.deepEqual(readdirSync(save), []);
    }
    assert.deepEqual(asked, []);
    assert.equal(jobs.length, 0);
  });

  test('with no signatures to read from, it says so plainly', async () => {
    catchJobs();
    const { job } = await runSign(runValues(things.slice(0, 1), '', true));
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /^Signatures can’t be read now/);
    await assert.rejects(signaturePng(SIG), /can’t be read now/);
  });
});

describe('the store gives a signature’s picture to a run', () => {
  test('the PNG it keeps, and a gone one as gone', async () => {
    const dir = path.join(root, 'store');
    const store = new SignatureStore({
      dir,
      sealer: {
        available: async () => false,
        encrypt: async () => Buffer.alloc(0),
        decrypt: async () => '',
      },
      reencode: async (bytes) => ({
        png: Buffer.from(bytes),
        width: 2,
        height: 1,
      }),
    });
    const picture = await sharpPng();
    const info = await store.add({
      label: 'Mine',
      kind: 'drawn',
      png: picture,
      keep: false,
    });
    serveSignatures(store);
    const kept = await signaturePng(info.id);
    assert.ok(
      kept.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])),
    );
    assert.equal(
      await store.picture(info.id),
      `data:image/png;base64,${kept.toString('base64')}`,
    );
    await assert.rejects(signaturePng('c'.repeat(32)), SignatureGone);
    await assert.rejects(signaturePng('../x'), SignatureGone);
    await store.remove(info.id);
    await assert.rejects(signaturePng(info.id), SignatureGone);
  });
});

/** A real two-by-one PNG, as a page would send. */
async function sharpPng(): Promise<Uint8Array> {
  const sharp = (await import('sharp')).default;
  return new Uint8Array(
    await sharp({
      create: { width: 2, height: 1, channels: 4, background: '#000000' },
    })
      .png()
      .toBuffer(),
  );
}
