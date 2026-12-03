// Filling in a form's fields with the `place` job, and reading the facts a
// screen needs about them, run for real on forms made here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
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

import { answerFields } from '../../../src/pdf/worker/fields';
import { FIELDS_NOT_KEPT, checkFilled } from '../../../src/pdf/worker/fill';
import {
  type Engine,
  type EngineDocument,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import { answerOpen, forget } from '../../../src/pdf/worker/open';
import { CHANGED, runPlace } from '../../../src/pdf/worker/place';
import type { FieldValue, JobSecrets } from '../../../shared/pdf/jobs';
import type { FormField } from '../../../shared/pdf/text';

type PDFDocument = InstanceType<Engine['PDFDocument']>;
type PDFObject = ReturnType<PDFDocument['newDictionary']>;
type Widget = InstanceType<Engine['PDFWidget']>;

let root = '';
let count = 0;
const signal = new AbortController().signal;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-fill-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

async function folder(): Promise<string> {
  return realpath(await mkdtemp(path.join(root, `job-${count++}-`)));
}

async function input(bytes: Uint8Array): Promise<string> {
  const file = path.join(await folder(), 'in.pdf');
  await writeFile(file, bytes);
  return file;
}

// A form with a field of every kind. Its names, and what each starts as.
const LABEL = 'Your Name';
const COLOURS = [
  ['r', 'Red'],
  ['g', 'Green'],
] as const;
const FRUITS = ['Apple', 'Pear', 'Plum'];
const SIZES = ['S', 'M', 'L'];

/** A field's own drawing for a tick or radio button being on, or off. */
const box = (pdf: PDFDocument, fill: boolean) =>
  pdf.addStream(fill ? '0 g 4 4 12 12 re f' : '0 g 1 1 18 18 re S', {
    Type: 'XObject',
    Subtype: 'Form',
    BBox: [0, 0, 20, 20],
  });

/**
 * Two pages. On the first: a text field `name` (labelled, also shown on the
 * second page), `code` (at most four letters), a needed `email`, a tick
 * box `agree`, radio buttons `size`, a drop-down `colour` whose values
 * differ from what it shows, `city` (a drop-down that also takes typing),
 * lists `fruits` (several) and `one`, a read-only `locked`, and `total`
 * and `sum`, worked out by scripts in two ways. `options.lock` locks it.
 */
async function form(options: { lock?: string } = {}): Promise<Uint8Array> {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
  const resources = pdf.addObject({ Font: { F1: font } });
  const pages = [0, 1].map(() => {
    const page = pdf.addPage([0, 0, 595, 842], 0, resources, '');
    pdf.insertPage(-1, page);
    return pdf.findPage(pdf.countPages() - 1);
  });
  const helv = pdf.addObject({
    Type: 'Font',
    Subtype: 'Type1',
    BaseFont: 'Helvetica',
    Encoding: 'WinAnsiEncoding',
  });
  const acro = pdf.addObject({
    Fields: [],
    DA: pdf.newString('/Helv 0 Tf 0 g'),
    DR: { Font: { Helv: helv } },
  });
  pdf.getTrailer().get('Root').put('AcroForm', acro);
  const style = pdf.newString('/Helv 12 Tf 0 g');
  const widget = (
    page: number,
    rect: number[],
    more: Record<string, unknown>,
  ): PDFObject => {
    const made = pdf.addObject({
      Type: 'Annot',
      Subtype: 'Widget',
      Rect: rect,
      P: pages[page],
      F: 4,
      DA: style,
      ...more,
    });
    let annots = pages[page].get('Annots');
    if (!annots.isArray()) annots = pages[page].put('Annots', pdf.newArray());
    annots.push(made);
    return made;
  };
  const field = (page: number, rect: number[], more: Record<string, unknown>) =>
    acro.get('Fields').push(widget(page, rect, more));
  const s = (text: string) => pdf.newString(text);

  // `name`: one field, shown on both pages.
  const name = pdf.addObject({
    FT: 'Tx',
    T: s('name'),
    TU: s(LABEL),
    Kids: [],
  });
  acro.get('Fields').push(name);
  for (const page of [0, 1]) {
    name.get('Kids').push(widget(page, [72, 760, 300, 784], { Parent: name }));
  }
  field(0, [320, 760, 400, 784], { FT: 'Tx', T: s('code'), MaxLen: 4 });
  field(0, [72, 720, 300, 744], { FT: 'Tx', T: s('email'), Ff: 2 });
  field(0, [72, 690, 92, 710], {
    FT: 'Btn',
    T: s('agree'),
    V: 'Off',
    AS: 'Off',
    AP: { N: { Yes: box(pdf, true), Off: box(pdf, false) } },
  });
  const size = pdf.addObject({
    FT: 'Btn',
    Ff: 1 << 15,
    T: s('size'),
    Kids: [],
  });
  acro.get('Fields').push(size);
  SIZES.forEach((option, i) => {
    size.get('Kids').push(
      widget(0, [72 + i * 30, 650, 92 + i * 30, 670], {
        Parent: size,
        AS: 'Off',
        AP: { N: { [option]: box(pdf, true), Off: box(pdf, false) } },
      }),
    );
  });
  field(0, [72, 610, 300, 634], {
    FT: 'Ch',
    Ff: 1 << 17,
    T: s('colour'),
    Opt: COLOURS.map(([kept, shown]) => [s(kept), s(shown)]),
  });
  field(0, [320, 610, 500, 634], {
    FT: 'Ch',
    Ff: (1 << 17) | (1 << 18),
    T: s('city'),
    Opt: ['Oslo', 'Rome'].map(s),
  });
  field(0, [72, 520, 300, 600], {
    FT: 'Ch',
    Ff: 1 << 21,
    T: s('fruits'),
    Opt: FRUITS.map(s),
  });
  field(0, [320, 520, 500, 600], { FT: 'Ch', T: s('one'), Opt: FRUITS.map(s) });
  field(0, [72, 480, 300, 504], {
    FT: 'Tx',
    Ff: 1,
    T: s('locked'),
    V: s('Fixed'),
  });
  field(0, [72, 440, 300, 464], {
    FT: 'Tx',
    T: s('total'),
    AA: { C: { S: 'JavaScript', JS: s('event.value = 1;') } },
  });
  const sum = widget(0, [320, 440, 500, 464], { FT: 'Tx', T: s('sum') });
  acro.get('Fields').push(sum);
  acro.put('CO', [sum]);

  const saved = options.lock
    ? {
        encrypt: 'aes-256',
        'user-password': options.lock,
        'owner-password': options.lock,
      }
    : {};
  return pdf.saveToBuffer(saved).asUint8Array().slice();
}

/** Runs a place job filling in `fields` on `file`, and gives its result. */
async function fill(
  file: string,
  fields: FieldValue[],
  options: { flatten?: boolean; secrets?: JobSecrets } = {},
) {
  const dir = await folder();
  return runPlace(
    {
      kind: 'place',
      input: file,
      things: [],
      fields,
      flatten: options.flatten ?? false,
    },
    { dir, secrets: options.secrets ?? {}, signal, progress: () => {} },
  );
}

/** Each widget of a saved copy, by its field's name, a page at a time. */
async function widgetsOf(
  result: { files: string[] },
  password = '',
): Promise<{ pdf: EngineDocument; byName: Map<string, Widget[]> }> {
  assert.equal(result.files.length, 1);
  const pdf = await openPdf(await readFile(result.files[0]));
  if (password) assert.ok(pdf.authenticatePassword(password));
  const byName = new Map<string, Widget[]>();
  for (let index = 0; index < pdf.countPages(); index++) {
    const page = pdf.loadPage(index);
    assert.ok('getWidgets' in page);
    for (const widget of page.getWidgets()) {
      const list = byName.get(widget.getName()) ?? [];
      list.push(widget);
      byName.set(widget.getName(), list);
    }
  }
  return { pdf, byName };
}

const textOf = (pdf: EngineDocument, page: number) =>
  pdf.loadPage(page).toStructuredText('').asText();

describe('what a screen is told of a form', () => {
  let next = 0;
  async function told(bytes: Uint8Array): Promise<FormField[]> {
    const doc = `fill_${String(next++).padStart(16, '0')}`;
    const file = path.join(await folder(), 'told.pdf');
    await writeFile(file, bytes);
    const open = await answerOpen({ do: 'open', doc, path: file }, { signal });
    assert.equal(open.state, 'ready');
    try {
      return await answerFields({ do: 'fields', doc }, { signal });
    } finally {
      forget(doc);
    }
  }

  test('a label, worked-out fields, lists of several and choices that take typing', async () => {
    const all = await told(await form());
    // A field shown in several places is told for each: the last here.
    const fields = new Map(all.map((field) => [field.name, field]));
    assert.equal(fields.get('name')?.label, LABEL);
    // Said only when it says more than the name.
    assert.equal(fields.get('code')?.label, undefined);
    assert.equal(fields.get('total')?.calculated, true);
    assert.equal(fields.get('sum')?.calculated, true);
    assert.equal(fields.get('code')?.calculated, undefined);
    assert.equal(fields.get('fruits')?.several, true);
    assert.equal(fields.get('one')?.several, undefined);
    assert.equal(fields.get('city')?.typed, true);
    assert.equal(fields.get('colour')?.typed, undefined);
    assert.deepEqual(fields.get('colour')?.choices, ['Red', 'Green']);
    assert.equal(fields.get('email')?.needed, true);
    assert.equal(fields.get('locked')?.readOnly, true);
    assert.equal(fields.get('code')?.maxLength, 4);
    assert.deepEqual(
      all
        .filter((field) => field.kind === 'radio')
        .map((field) => field.option),
      SIZES,
    );
  });
});

describe('filling in a form', () => {
  test('every kind is filled in, and the copy holds it', async () => {
    const file = await input(await form());
    const result = await fill(file, [
      { name: 'name', value: 'Ada Lovelace' },
      { name: 'email', value: 'ada@example.com' },
      { name: 'agree', value: true },
      { name: 'size', value: 'M' },
      { name: 'colour', value: 'Green' },
      { name: 'city', value: 'Bergen' },
      { name: 'fruits', value: ['Apple', 'Plum'] },
      { name: 'one', value: ['Pear'] },
    ]);
    const { byName } = await widgetsOf(result);
    const value = (name: string) => byName.get(name)![0].getValue();
    assert.equal(value('name'), 'Ada Lovelace');
    assert.equal(value('email'), 'ada@example.com');
    assert.equal(value('agree'), 'Yes');
    assert.equal(value('size'), 'M');
    assert.deepEqual(
      byName.get('size')!.map((one) => one.getObject().get('AS').asName()),
      ['Off', 'M', 'Off'],
    );
    // The PDF keeps a choice's own value, not the words it shows.
    assert.equal(value('colour'), 'g');
    assert.equal(value('city'), 'Bergen');
    const fruits = byName.get('fruits')![0].getObject().get('V');
    assert.ok(fruits.isArray());
    assert.deepEqual(
      [0, 1].map((i) => fruits.get(i).asString()),
      ['Apple', 'Plum'],
    );
    assert.deepEqual(
      [0, 1].map((i) =>
        byName.get('fruits')![0].getObject().get('I').get(i).valueOf(),
      ),
      [0, 2],
    );
    assert.equal(byName.get('one')![0].getObject().get('V').asString(), 'Pear');
    // Untouched fields are as they were.
    assert.equal(value('locked'), 'Fixed');
    assert.equal(value('code'), '');
  });

  test('what is typed is drawn in every place the field is shown, and made permanent', async () => {
    const file = await input(await form());
    const fields = [{ name: 'name', value: 'Ada Lovelace' }];
    const { byName } = await widgetsOf(await fill(file, fields));
    assert.equal(byName.get('name')!.length, 2);
    for (const widget of byName.get('name')!) {
      const drawing = widget.getObject().get('AP', 'N').readStream().asString();
      assert.match(drawing, /Ada Lovelace/);
    }
    const flat = await widgetsOf(await fill(file, fields, { flatten: true }));
    assert.equal(flat.byName.size, 0);
    for (const page of [0, 1]) {
      assert.match(textOf(flat.pdf, page), /Ada Lovelace/);
    }
  });

  test('accents, Greek and Cyrillic are kept as typed', async () => {
    const file = await input(await form());
    const typed = 'Zoë Ωμέγα Жанна';
    const { byName } = await widgetsOf(
      await fill(file, [{ name: 'name', value: typed }]),
    );
    assert.equal(byName.get('name')![0].getValue(), typed);
  });

  test('a tick and a choice can be cleared again', async () => {
    const file = await input(await form());
    const first = await fill(file, [
      { name: 'agree', value: true },
      { name: 'fruits', value: ['Pear'] },
    ]);
    const again = await fill(first.files[0], [
      { name: 'agree', value: false },
      { name: 'fruits', value: [] },
    ]);
    const { byName } = await widgetsOf(again);
    assert.equal(byName.get('agree')![0].getValue(), 'Off');
    assert.ok(byName.get('fruits')![0].getObject().get('V').isNull());
  });

  test('text is cut to the most a field takes', async () => {
    const file = await input(await form());
    const { byName } = await widgetsOf(
      await fill(file, [{ name: 'code', value: 'ABCDEFG' }]),
    );
    assert.equal(byName.get('code')![0].getValue(), 'ABCD');
  });

  test('text that looks like PDF syntax stays text', async () => {
    const file = await input(await form());
    const { byName } = await widgetsOf(
      await fill(file, [
        { name: 'city', value: '(Oslo)' },
        { name: 'email', value: '/Name) Tj' },
        { name: 'one', value: ['Plum'] },
      ]),
    );
    for (const name of ['city', 'email', 'one']) {
      assert.ok(byName.get(name)![0].getObject().get('V').isString(), name);
    }
    assert.equal(byName.get('city')![0].getValue(), '(Oslo)');
  });

  test('a read-only field is left as it is, whatever is asked', async () => {
    const file = await input(await form());
    const { byName } = await widgetsOf(
      await fill(file, [
        { name: 'locked', value: 'Changed' },
        { name: 'code', value: 'X' },
      ]),
    );
    assert.equal(byName.get('locked')![0].getValue(), 'Fixed');
    assert.equal(byName.get('code')![0].getValue(), 'X');
  });

  test('a worked-out field holds what was typed: no script runs', async () => {
    const file = await input(await form());
    const { byName } = await widgetsOf(
      await fill(file, [{ name: 'total', value: '41' }]),
    );
    assert.equal(byName.get('total')![0].getValue(), '41');
  });

  test('a locked PDF stays locked with its password, its fields filled in', async () => {
    const password = 'Fïeld, pass';
    const file = await input(await form({ lock: password }));
    const result = await fill(file, [{ name: 'name', value: 'Ada' }], {
      secrets: { open: [password] },
    });
    const { pdf, byName } = await widgetsOf(result, password);
    assert.ok(pdf.needsPassword());
    assert.equal(byName.get('name')![0].getValue(), 'Ada');
  });

  test('the PDF it was made from is never changed', async () => {
    const file = await input(await form());
    const sha = async () =>
      createHash('sha256')
        .update(await readFile(file))
        .digest('hex');
    const was = await sha();
    await fill(file, [{ name: 'name', value: 'Ada' }], { flatten: true });
    assert.equal(await sha(), was);
  });
});

describe('when fields can’t be filled in', () => {
  /** Expects `fields` to fail with `words`, leaving nothing. */
  async function refused(fields: FieldValue[], words: string) {
    const file = await input(await form());
    const dir = await folder();
    await assert.rejects(
      runPlace(
        { kind: 'place', input: file, things: [], fields, flatten: false },
        { dir, secrets: {}, signal, progress: () => {} },
      ),
      (error: unknown) => error instanceof Error && error.message === words,
    );
    assert.deepEqual(await readdir(dir), []);
  }

  test('a field the PDF doesn’t have', async () => {
    await refused([{ name: 'nobody', value: 'x' }], CHANGED);
  });

  test('a value of the wrong kind', async () => {
    await refused([{ name: 'name', value: true }], CHANGED);
    await refused([{ name: 'agree', value: 'Yes' }], CHANGED);
    await refused([{ name: 'fruits', value: 'Apple' }], CHANGED);
  });

  test('a choice or list value it doesn’t offer', async () => {
    await refused([{ name: 'colour', value: 'Purple' }], CHANGED);
    await refused([{ name: 'fruits', value: ['Apple', 'Kiwi'] }], CHANGED);
    await refused([{ name: 'size', value: 'XL' }], CHANGED);
    // A list of one takes one.
    await refused([{ name: 'one', value: ['Apple', 'Pear'] }], CHANGED);
  });

  test('a saved copy that doesn’t hold what was filled in is refused', async () => {
    const pdf = (await openPdf(await form())).asPDF()!;
    assert.throws(
      () =>
        checkFilled(pdf, new Map([['name', { kind: 'text', value: 'Ada' }]])),
      new RegExp(FIELDS_NOT_KEPT),
    );
    assert.throws(
      () =>
        checkFilled(pdf, new Map([['nobody', { kind: 'text', value: '' }]])),
      new RegExp(FIELDS_NOT_KEPT),
    );
    checkFilled(pdf, new Map([['name', { kind: 'text', value: '' }]]));
  });
});
