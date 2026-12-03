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

import {
  type EngineDocument,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import {
  LOCK_LEFT,
  fileOrder,
  fileTitle,
  freeName,
  joinedLabels,
} from '../../../src/pdf/worker/join';
import {
  SIGNATURES_LEFT,
  fieldNames,
} from '../../../src/pdf/worker/joinFields';
import { GONE, shown, withoutGone } from '../../../src/pdf/worker/joinOutline';
import { runPages } from '../../../src/pdf/worker/pages';
import { CHANGED, LOCKED, TAGS_LOST } from '../../../src/pdf/worker/source';
import type { JobSecrets } from '../../../shared/pdf/jobs';
import type { PagePlan, PlanPage } from '../../../shared/pdf/plan';
import * as made from './documents';

type PDFDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PDFPage = Extract<
  ReturnType<EngineDocument['loadPage']>,
  { getWidgets: unknown }
>;
type Outline = ReturnType<PDFDocument['loadOutline']>;

let root = '';
let count = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-join-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Input files holding each of `files`, named as given, and an empty
 *  folder for a job. */
async function place(...files: (Uint8Array | [string, Uint8Array])[]) {
  count += 1;
  const inputs: string[] = [];
  for (const [index, file] of files.entries()) {
    const [name, bytes] = Array.isArray(file)
      ? file
      : [`in-${count}-${index}.pdf`, file];
    const input = path.join(root, `${count}-${name}`);
    await writeFile(input, bytes);
    inputs.push(input);
  }
  const dir = path.join(root, `job-${count}`);
  await mkdir(dir);
  return { inputs, dir };
}

const p = (
  file: number,
  page: number,
  turn: 0 | 90 | 180 | 270 = 0,
): PlanPage => ['p', file, page, turn];

/** Every page of each file, in turn: `counts` is how many each has. */
const all = (...counts: number[]): PlanPage[] =>
  counts.flatMap((n, file) => Array.from({ length: n }, (_, k) => p(file, k)));

const onePart = (pages: PlanPage[]): PagePlan => ({
  v: 1,
  parts: [{ name: 'Joined', pages }],
});

const keepAll = { outline: true, perFile: false, fields: true };

/** Runs a pages job on `inputs` into `dir`. */
function run(
  inputs: string[],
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
    { kind: 'pages', inputs, plan, keep: { ...keepAll, ...options.keep } },
    {
      dir,
      secrets: options.secrets ?? {},
      signal: options.signal ?? new AbortController().signal,
      progress: options.progress ?? (() => {}),
    },
  );
}

/** Opens a saved file, which is never locked. */
async function opened(file: string): Promise<PDFDocument> {
  const document = await openPdf(await readFile(file));
  assert.ok(!document.needsPassword(), 'a joined file has no password');
  const pdf = document.asPDF();
  assert.ok(pdf);
  return pdf;
}

const pageOf = (pdf: PDFDocument, index: number) =>
  pdf.loadPage(index) as PDFPage;

const textOf = (pdf: EngineDocument, index: number) =>
  pdf.loadPage(index).toStructuredText('').asText().trim();

const textsOf = (pdf: EngineDocument) =>
  Array.from({ length: pdf.countPages() }, (_, i) => textOf(pdf, i));

const labelsOf = (pdf: EngineDocument) =>
  Array.from({ length: pdf.countPages() }, (_, i) =>
    pdf.loadPage(i).getLabel(),
  );

/** Each bookmark's title, with those under it, and the text of the page it
 *  goes to. */
interface Seen {
  title: string;
  page: string;
  down: Seen[];
}
function marksOf(pdf: PDFDocument): Seen[] {
  const walk = (items: Outline): Seen[] =>
    (items ?? []).map((item) => ({
      title: item.title ?? '',
      page: item.page === undefined ? '' : textOf(pdf, item.page),
      down: walk(item.down ?? null),
    }));
  return walk(pdf.loadOutline());
}

/** Every field's name and value, by page. */
const fieldsOf = (pdf: PDFDocument) =>
  Array.from({ length: pdf.countPages() }, (_, i) =>
    pageOf(pdf, i)
      .getWidgets()
      .map((widget) => [widget.getName(), widget.getValue()]),
  );

/** How many objects in `pdf` are pages, in its page tree or not. */
function pageObjects(pdf: PDFDocument): number {
  let pages = 0;
  for (let number = 1; number < pdf.countObjects(); number++) {
    const object = pdf.newIndirect(number).resolve();
    if (!object.isDictionary()) continue;
    const type = object.get('Type');
    if (type.isName() && type.asName() === 'Page') pages += 1;
  }
  return pages;
}

const hash = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex');

/** Runs a job that must fail, and gives its words and what it left. */
async function failing(
  inputs: string[],
  dir: string,
  plan: PagePlan,
  options: Parameters<typeof run>[3] = {},
) {
  const error = await run(inputs, dir, plan, options).then(
    () => assert.fail('the job should have failed'),
    (thrown: unknown) => thrown as Error,
  );
  return { message: error.message, left: await readdir(dir) };
}

// Documents only these tests need, made in memory as the shared ones are.

/** One page, tagged for screen readers. */
async function tagged(): Promise<Uint8Array> {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const page = pdf.addPage([0, 0, 595, 842], 0, {}, '');
  pdf.insertPage(-1, page);
  const rootObject = pdf.getTrailer().get('Root');
  rootObject.put(
    'StructTreeRoot',
    pdf.addObject({ Type: 'StructTreeRoot', K: [] }),
  );
  rootObject.put('MarkInfo', { Marked: true });
  return pdf.saveToBuffer({}).asUint8Array().slice();
}

/** Two pages; the first links to the second by a name for its place. */
async function namedPlace(): Promise<Uint8Array> {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
  const resources = pdf.addObject({ Font: { F1: font } });
  for (const words of ['Named 1', 'Named 2']) {
    pdf.insertPage(
      -1,
      pdf.addPage(
        [0, 0, 595, 842],
        0,
        resources,
        `BT /F1 24 Tf 72 700 Td (${words}) Tj ET`,
      ),
    );
  }
  const second = pdf.findPage(1);
  const rootObject = pdf.getTrailer().get('Root');
  rootObject.put('Names', {
    Dests: { Names: [pdf.newString('there'), [second, 'Fit']] },
  });
  const first = pdf.findPage(0);
  first.put('Annots', [
    pdf.addObject({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [72, 600, 300, 620],
      Dest: pdf.newString('there'),
    }),
  ]);
  return pdf.saveToBuffer({}).asUint8Array().slice();
}

/** Three pages; the first has a web link that leads on to the third page,
 *  and does something more when the page opens, as a crafted file might,
 *  to bring the third page along wherever the first goes. */
async function leadingOn(): Promise<Uint8Array> {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  for (let k = 0; k < 3; k++) {
    pdf.insertPage(-1, pdf.addPage([0, 0, 595, 842], 0, {}, ''));
  }
  const third = pdf.findPage(2);
  const goThere = pdf.addObject({ S: 'GoTo', D: [third, 'Fit'] });
  const first = pdf.findPage(0);
  first.put('Annots', [
    pdf.addObject({
      Type: 'Annot',
      Subtype: 'Link',
      Rect: [72, 600, 300, 620],
      A: {
        S: 'URI',
        URI: pdf.newString('https://example.com/'),
        Next: goThere,
      },
    }),
  ]);
  first.put('AA', { O: goThere });
  return pdf.saveToBuffer({}).asUint8Array().slice();
}

/** One page with something drawn in a layer of its own, `name`. */
async function layered(name: string): Promise<Uint8Array> {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const group = pdf.addObject({ Type: 'OCG', Name: pdf.newString(name) });
  const page = pdf.addPage(
    [0, 0, 595, 842],
    0,
    { Properties: { L1: group } },
    '/OC /L1 BDC 0 0 1 rg 72 72 200 200 re f EMC',
  );
  pdf.insertPage(-1, page);
  pdf
    .getTrailer()
    .get('Root')
    .put('OCProperties', {
      OCGs: [group],
      D: { Order: [group], OFF: [group] },
    });
  return pdf.saveToBuffer({}).asUint8Array().slice();
}

describe('deciding how files are joined', () => {
  test('files are read in the order their pages first come', () => {
    assert.deepEqual(
      fileOrder([p(2, 0), ['b', 100, 100], p(0, 1), p(2, 1), p(1, 0)]),
      [2, 0, 1],
    );
    assert.deepEqual(fileOrder([['b', 100, 100]]), []);
  });

  test('each page keeps its own file’s label, and plain files are numbered', () => {
    const labels = new Map([
      [0, [{ start: 0, style: 'r' as const, prefix: '', first: 1 }]],
      [1, null],
    ]);
    assert.deepEqual(
      joinedLabels([p(0, 1), p(1, 0), ['b', 100, 100], p(1, 2)], labels),
      [
        { style: 'r', prefix: '', n: 2 },
        { style: 'D', prefix: '', n: 1 },
        { style: '', prefix: '', n: 1 },
        { style: 'D', prefix: '', n: 3 },
      ],
    );
    assert.equal(
      joinedLabels(
        [p(0, 0), p(1, 0)],
        new Map([
          [0, null],
          [1, []],
        ]),
      ),
      null,
    );
  });

  test('a later file’s same-named fields are renamed, once each', () => {
    assert.deepEqual(
      fieldNames([
        ['Name', 'First name', 'addr', null],
        ['Name', 'Name', 'First name', 'Name_2', null],
        ['addr', 'Other'],
      ]),
      [
        ['Name', 'First name', 'addr', null],
        ['Name_3', 'Name_3', 'First name_2', 'Name_2', null],
        ['addr_2', 'Other'],
      ],
    );
    // Dots and spaces are part of a name, never read as anything else.
    assert.deepEqual(fieldNames([['a.b c'], ['a.b c']]), [
      ['a.b c'],
      ['a.b c_2'],
    ]);
  });

  test('a second attachment of one name is numbered', () => {
    const taken = new Set(['notes.txt', 'notes 2.txt', 'README']);
    assert.equal(freeName('notes.txt', taken), 'notes 3.txt');
    assert.equal(freeName('README', taken), 'README 2');
    assert.equal(freeName('other.csv', taken), 'other.csv');
  });

  test('a file’s own bookmark is its name', () => {
    assert.equal(fileTitle('/a/b/Lease 2026.PDF'), 'Lease 2026');
    assert.equal(fileTitle('/a/b/.pdf'), 'PDF');
  });

  test('a bookmark to a page left out goes, and those under it take its place', () => {
    const mark = (title: string, to: string | null, down = []) => ({
      title,
      to,
      open: true,
      down,
    });
    const kept = withoutGone([
      mark('A', 'a'),
      {
        ...mark('B', GONE),
        down: [mark('B1', 'b1'), mark('B2', GONE), mark('B3', null)],
      },
      mark('C', 'c'),
    ] as never);
    assert.deepEqual(
      kept.map((item) => item.title),
      ['A', 'B1', 'B3', 'C'],
    );
  });

  test('a bookmark counts those shown under it', () => {
    const leaf = { title: '', to: null, open: true, down: [] };
    const closed = { ...leaf, open: false, down: [leaf, leaf] };
    const open = { ...leaf, down: [leaf, closed] };
    assert.equal(shown([leaf]), 1);
    assert.equal(shown([closed]), 1);
    assert.equal(shown([open]), 3);
    assert.equal(shown([open, closed]), 4);
  });
});

describe('joining PDFs', () => {
  test('pages come from each file in the plan’s order, and the files are untouched', async () => {
    const { inputs, dir } = await place(
      await made.text(3),
      await made.mixedSizes(),
    );
    const before = await Promise.all(inputs.map(hash));
    const { files } = await run(
      inputs,
      dir,
      onePart([p(1, 0), p(0, 2), p(0, 0), p(1, 1), p(0, 1)]),
    );
    assert.deepEqual(files, [path.join(dir, 'Joined.pdf')]);
    const pdf = await opened(files[0]);
    const mixed = await opened(inputs[1]);
    assert.deepEqual(textsOf(pdf), [
      textOf(mixed, 0),
      'Page 3',
      'Page 1',
      textOf(mixed, 1),
      'Page 2',
    ]);
    assert.deepEqual(await Promise.all(inputs.map(hash)), before);
  });

  test('a link goes to its page’s new place, and bookmarks nest per file', async () => {
    const { inputs, dir } = await place(
      ['Outline.pdf', await made.withOutline()],
      ['Links.pdf', await made.withLinks()],
    );
    const { files } = await run(inputs, dir, onePart(all(4, 3)), {
      keep: { perFile: true },
    });
    const pdf = await opened(files[0]);
    const links = pageOf(pdf, 4).getLinks();
    const inside = links.filter((link) => !link.isExternal());
    assert.equal(inside.length, 1);
    assert.equal(pdf.resolveLink(inside[0]), 6);
    assert.ok(links.some((link) => link.getURI() === made.links.web));
    assert.ok(links.some((link) => link.getURI() === made.links.mail));

    const marks = marksOf(pdf);
    assert.deepEqual(
      marks.map((mark) => [mark.title, mark.page]),
      [
        [`${count}-Outline`, 'Page 1'],
        [`${count}-Links`, 'Page 1'],
      ],
    );
    const strip = (list: made.Mark[]): Seen[] =>
      list.map((mark) => ({
        title: mark.title,
        page: made.pageWords(mark.page + 1),
        down: strip(mark.down ?? []),
      }));
    assert.deepEqual(marks[0].down, strip(made.outline));
    assert.deepEqual(marks[1].down, []);
  });

  test('bookmarks can be one after another, only the files’, or none', async () => {
    const { inputs, dir } = await place(
      await made.withOutline(),
      await made.withOutline(),
    );
    const flat = await run(inputs, dir, onePart(all(4, 4)));
    const titles = marksOf(await opened(flat.files[0])).map(
      (mark) => mark.title,
    );
    assert.deepEqual(titles, ['Part One', 'Part Two', 'Part One', 'Part Two']);

    const second = await place(await made.withOutline(), await made.text(1));
    const files = await run(second.inputs, second.dir, onePart(all(4, 1)), {
      keep: { outline: false, perFile: true },
    });
    const marks = marksOf(await opened(files.files[0]));
    assert.equal(marks.length, 2);
    assert.ok(marks.every((mark) => mark.down.length === 0));

    const third = await place(await made.withOutline(), await made.text(1));
    const none = await run(third.inputs, third.dir, onePart(all(4, 1)), {
      keep: { outline: false },
    });
    assert.equal((await opened(none.files[0])).loadOutline(), null);
  });

  test('a link across a page left out goes, and bookmarks to it go too', async () => {
    const { inputs, dir } = await place(
      await made.withLinks(),
      await made.withOutline(),
    );
    const { files } = await run(
      inputs,
      dir,
      onePart([p(0, 0), p(0, 1), p(1, 0), p(1, 1), p(1, 2)]),
    );
    const pdf = await opened(files[0]);
    const uris = pageOf(pdf, 0)
      .getLinks()
      .map((link) => link.getURI());
    assert.ok(!uris.some((uri) => uri.startsWith('#')), uris.join(' '));
    assert.ok(uris.includes(made.links.web));
    const titles = (list: Seen[]): string[] =>
      list.flatMap((mark) => [mark.title, ...titles(mark.down)]);
    assert.ok(!titles(marksOf(pdf)).includes('Chapter 3'));
    assert.ok(titles(marksOf(pdf)).includes('Part Two'));
  });

  test('a link to a named place still goes there', async () => {
    const { inputs, dir } = await place(await made.text(1), await namedPlace());
    const { files } = await run(
      inputs,
      dir,
      onePart([p(0, 0), p(1, 1), p(1, 0)]),
    );
    const pdf = await opened(files[0]);
    const [link] = pageOf(pdf, 2).getLinks();
    assert.equal(textOf(pdf, pdf.resolveLink(link)), 'Named 2');
  });

  test('three files with a form each keep every field, filled in as it was', async () => {
    const { inputs, dir } = await place(
      await made.withForm('A'),
      await made.withForm('B'),
      await made.withForm('C'),
    );
    const { files } = await run(inputs, dir, onePart(all(1, 1, 1)));
    const pdf = await opened(files[0]);
    const fields = fieldsOf(pdf);
    for (const [index, name] of ['A', 'B', 'C'].entries()) {
      const names = made.formFields(name);
      assert.deepEqual(fields[index], [
        [names.text, 'Typed before'],
        [names.tick, 'Yes'],
        [names.choice, made.formChosen],
        [names.signature, ''],
      ]);
    }
  });

  test('the same file twice works, and filling in one field leaves its twin', async () => {
    const form = await made.withForm('Same');
    const { inputs, dir } = await place(form, form);
    const { files } = await run(inputs, dir, onePart(all(1, 1)));
    const names = made.formFields('Same');
    const pdf = await opened(files[0]);
    assert.deepEqual(
      fieldsOf(pdf).map((page) => page.map(([name]) => name)),
      [
        [names.text, names.tick, names.choice, names.signature],
        [
          `${names.text}_2`,
          `${names.tick}_2`,
          `${names.choice}_2`,
          `${names.signature}_2`,
        ],
      ],
    );
    const [typed] = pageOf(pdf, 1).getWidgets();
    typed.setTextValue('Changed');
    typed.update();
    const saved = path.join(dir, 'edited.pdf');
    await writeFile(saved, pdf.saveToBuffer({}).asUint8Array());
    const again = await opened(saved);
    assert.equal(fieldsOf(again)[0][0][1], 'Typed before');
    assert.equal(fieldsOf(again)[1][0][1], 'Changed');
  });

  test('a page used twice gets its fields once, and its notes twice', async () => {
    const { inputs, dir } = await place(
      await made.withForm('Twice'),
      await made.secretEverywhere(),
    );
    const { files } = await run(
      inputs,
      dir,
      onePart([p(0, 0), p(0, 0), p(1, 0), p(1, 0)]),
    );
    const pdf = await opened(files[0]);
    assert.equal(pageOf(pdf, 0).getWidgets().length, 4);
    assert.equal(pageOf(pdf, 1).getWidgets().length, 0);
    const notes = (index: number) =>
      pageOf(pdf, index)
        .getAnnotations()
        .filter((annotation) => annotation.getType() === 'Text')
        .map((annotation) => annotation.getContents());
    assert.deepEqual(notes(2), [made.secretPlaces.note]);
    assert.deepEqual(notes(3), [made.secretPlaces.note]);
    assert.notEqual(pdf.findPage(2).asIndirect(), pdf.findPage(3).asIndirect());
  });

  test('fields can be left out', async () => {
    const { inputs, dir } = await place(
      await made.withForm('A'),
      await made.withForm('B'),
    );
    const { files } = await run(inputs, dir, onePart(all(1, 1)), {
      keep: { fields: false },
    });
    const pdf = await opened(files[0]);
    assert.deepEqual(fieldsOf(pdf), [[], []]);
    assert.ok(pdf.getTrailer().get('Root', 'AcroForm').isNull());
  });

  test('a signature is taken out, its field left empty, and the job says so', async () => {
    const { inputs, dir } = await place(
      await made.signedLooking(),
      await made.text(1),
    );
    const result = await run(inputs, dir, onePart(all(1, 1)));
    assert.equal(result.note, SIGNATURES_LEFT);
    const pdf = await opened(result.files[0]);
    const [field] = pageOf(pdf, 0).getWidgets();
    assert.equal(field.getFieldType(), 'signature');
    assert.ok(field.getObject().get('V').isNull());
  });

  test('a locked file opens with its password, and the job says the new one isn’t', async () => {
    const password = 'Clé, "quoted" 🔑';
    const { inputs, dir } = await place(
      await made.text(1),
      await made.locked(password),
    );
    const result = await run(inputs, dir, onePart([p(1, 1), p(0, 0)]), {
      secrets: { open: ['', password] },
    });
    assert.equal(result.note, LOCK_LEFT);
    assert.ok(!result.note?.includes(password));
    assert.deepEqual(textsOf(await opened(result.files[0])), [
      'Page 2',
      'Page 1',
    ]);
  });

  test('a locked file with the wrong password, or none, saves nothing', async () => {
    const { inputs, dir } = await place(
      await made.text(1),
      await made.locked('right'),
    );
    for (const secrets of [{ open: ['', 'wrong'] }, { open: ['right'] }, {}]) {
      const { message, left } = await failing(inputs, dir, onePart(all(1, 1)), {
        secrets,
      });
      assert.equal(message, LOCKED);
      assert.deepEqual(left, []);
    }
  });

  test('each file’s pages keep their labels', async () => {
    const { inputs, dir } = await place(
      await made.labelled(),
      await made.text(2),
    );
    const { files } = await run(inputs, dir, onePart(all(4, 2)));
    assert.deepEqual(labelsOf(await opened(files[0])), [
      ...made.labels,
      '1',
      '2',
    ]);
  });

  test('attachments are kept, and a second of one name is numbered', async () => {
    const { inputs, dir } = await place(
      await made.attachments(),
      await made.attachments(),
    );
    const { files } = await run(inputs, dir, onePart(all(1, 1)));
    const pdf = await opened(files[0]);
    const attached = pdf.getEmbeddedFiles();
    assert.deepEqual(Object.keys(attached).sort(), [
      'figures 2.csv',
      'figures.csv',
      'notes 2.txt',
      'notes.txt',
    ]);
    const contents = pdf.getEmbeddedFileContents(attached['notes 2.txt']);
    assert.equal(contents?.asString(), made.attached['notes.txt']);
  });

  test('the title and other facts are the first file’s', async () => {
    const { inputs, dir } = await place(
      await made.secretEverywhere(),
      await made.text(1),
    );
    const { files } = await run(inputs, dir, onePart([p(1, 0), p(0, 1)]));
    const pdf = await opened(files[0]);
    // The first file read is the one whose page comes first.
    assert.equal(pdf.getMetaData('info:Title'), undefined);

    const second = await place(
      await made.secretEverywhere(),
      await made.text(1),
    );
    const firstFirst = await run(second.inputs, second.dir, onePart(all(2, 1)));
    assert.equal(
      (await opened(firstFirst.files[0])).getMetaData('info:Title'),
      made.secretPlaces.title,
    );
  });

  test('turned pages, sizes and blank pages are as asked', async () => {
    const { inputs, dir } = await place(
      await made.turned(),
      await made.mixedSizes(),
      await made.cropped(),
    );
    const { files } = await run(
      inputs,
      dir,
      onePart([p(0, 1, 90), ['b', 300, 400], p(1, 2), p(2, 0, 180), p(0, 0)]),
    );
    const pdf = await opened(files[0]);
    const turnedPdf = await opened(inputs[0]);
    const mixed = await opened(inputs[1]);
    const cropped = await opened(inputs[2]);
    const size = (document: EngineDocument, index: number) => {
      const [x0, y0, x1, y1] = document.loadPage(index).getBounds();
      return [Math.round(x1 - x0), Math.round(y1 - y0)];
    };
    assert.deepEqual(size(pdf, 0), size(turnedPdf, 1).reverse());
    assert.deepEqual(size(pdf, 1), [300, 400]);
    assert.deepEqual(size(pdf, 2), size(mixed, 2));
    assert.deepEqual(size(pdf, 3), size(cropped, 0));
    assert.deepEqual(size(pdf, 4), size(turnedPdf, 0));
    assert.equal(textOf(pdf, 1), '');
  });

  test('pages left out are nowhere in the new file', async () => {
    const { inputs, dir } = await place(
      await made.withOutline(),
      await made.withLinks(),
    );
    const { files } = await run(inputs, dir, onePart([p(0, 1), p(1, 0)]));
    const pdf = await opened(files[0]);
    assert.equal(pageObjects(pdf), 2);
  });

  test('an action that leads on to a page left out doesn’t bring it along', async () => {
    const { inputs, dir } = await place(await leadingOn(), await made.text(1));
    const { files } = await run(inputs, dir, onePart([p(0, 0), p(1, 0)]));
    const pdf = await opened(files[0]);
    assert.equal(pageObjects(pdf), 2);
    const [link] = pageOf(pdf, 0).getLinks();
    assert.equal(link.getURI(), 'https://example.com/');
  });

  test('layers are kept, still hidden where they were', async () => {
    const { inputs, dir } = await place(
      await layered('Notes'),
      await layered('Marks'),
    );
    const { files } = await run(inputs, dir, onePart(all(1, 1)));
    const pdf = await opened(files[0]);
    const properties = pdf.getTrailer().get('Root', 'OCProperties');
    const groups = properties.get('OCGs');
    assert.equal(groups.length, 2);
    const off = properties.get('D', 'OFF');
    assert.equal(off.length, 2);
    for (let index = 0; index < 2; index++) {
      const used = pdf
        .findPage(index)
        .get('Resources', 'Properties', 'L1')
        .asIndirect();
      assert.equal(groups.get(index).asIndirect(), used);
    }
    assert.equal(pdf.countLayers(), 2);
  });

  test('tags for screen readers aren’t kept, and the job says so', async () => {
    const { inputs, dir } = await place(await tagged(), await made.text(1));
    const joined = await run(inputs, dir, onePart(all(1, 1)));
    assert.equal(joined.note, TAGS_LOST);
    const one = await run([inputs[0]], dir, onePart([p(0, 0)]));
    assert.equal(one.note, TAGS_LOST);
    const plain = await run([inputs[1]], dir, onePart([p(0, 0)]));
    assert.equal(plain.note, undefined);
  });

  test('two hundred small files join into one', async () => {
    const page = await made.text(1);
    const { inputs, dir } = await place(
      ...Array.from({ length: 200 }, () => page),
    );
    let last = 0;
    const { files } = await run(
      inputs,
      dir,
      onePart(inputs.map((_, file) => p(file, 0))),
      {
        keep: { perFile: true },
        progress: (percent) => {
          assert.ok(percent >= last);
          last = percent;
        },
      },
    );
    assert.equal(last, 100);
    const pdf = await opened(files[0]);
    assert.equal(pdf.countPages(), 200);
    assert.equal(marksOf(pdf).length, 200);
  });

  test('each part is a file of its own', async () => {
    const { inputs, dir } = await place(await made.text(2), await made.text(3));
    const { files } = await run(inputs, dir, {
      v: 1,
      parts: [
        { name: 'One', pages: [p(0, 0), p(1, 2)] },
        { name: 'Two', pages: [p(1, 0), p(0, 1)] },
      ],
    });
    assert.deepEqual(
      files.map((file) => path.basename(file)),
      ['One.pdf', 'Two.pdf'],
    );
    assert.deepEqual(textsOf(await opened(files[0])), ['Page 1', 'Page 3']);
    assert.deepEqual(textsOf(await opened(files[1])), ['Page 1', 'Page 2']);
  });

  test('a page a file doesn’t have, or a file that’s gone, saves nothing', async () => {
    const { inputs, dir } = await place(await made.text(1), await made.text(1));
    const missing = await failing(inputs, dir, onePart([p(0, 0), p(1, 1)]));
    assert.equal(missing.message, CHANGED);
    assert.deepEqual(missing.left, []);

    const gone = await failing(
      [inputs[0], path.join(root, 'not-there.pdf')],
      dir,
      onePart(all(1, 1)),
    );
    assert.match(gone.message, /moved or deleted/);
    assert.ok(!gone.message.includes(root));
    assert.deepEqual(gone.left, []);
  });

  test('a job no longer wanted stops, and leaves nothing', async () => {
    const { inputs, dir } = await place(await made.text(2), await made.text(2));
    const plan: PagePlan = {
      v: 1,
      parts: [
        { name: 'One', pages: all(2, 2) },
        { name: 'Two', pages: all(2, 2) },
      ],
    };
    const later = new AbortController();
    await assert.rejects(
      run(inputs, dir, plan, {
        signal: later.signal,
        progress: (percent) => {
          if (percent >= 50) later.abort();
        },
      }),
    );
    assert.deepEqual(await readdir(dir), []);
  });
});
