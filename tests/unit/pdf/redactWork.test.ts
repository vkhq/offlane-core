import assert from 'node:assert/strict';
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

import sharp from 'sharp';

import { CANCELLED } from '../../../src/pdf/messages';
import { WorkFailure } from '../../../src/pdf/worker/context';
import {
  type Engine,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import {
  CHANGED,
  LOCKED,
  checkRedacted,
  runRedact,
} from '../../../src/pdf/worker/redact';
import { pageText } from '../../../src/pdf/worker/text';
import type { Box, JobSecrets, RedactMark } from '../../../shared/pdf/jobs';
import {
  NOT_REDACTED,
  REDACT_CHECKED,
  SPACING_HINTS,
  attachmentsRemoved,
  termPattern,
} from '../../../shared/pdf/redact';
import { locked, secret, secretEverywhere, withForm } from './documents';

type PDFDocument = InstanceType<Engine['PDFDocument']>;
type PDFObject = ReturnType<PDFDocument['newDictionary']>;

let root: string;
let count = 0;

before(async () => {
  // Through realpath: on macOS the temporary folder is reached by a link,
  // and a job never opens a file through one.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-redact-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

const folder = async () =>
  realpath(await mkdtemp(path.join(root, `job-${count++}-`)));

/** Writes `bytes` as a PDF of its own and gives its path. */
async function input(bytes: Uint8Array): Promise<string> {
  const file = path.join(await folder(), 'in.pdf');
  await writeFile(file, bytes);
  return file;
}

async function redact(
  file: string,
  marks: RedactMark[],
  options: { secrets?: JobSecrets; signal?: AbortSignal } = {},
) {
  const dir = await folder();
  const result = await runRedact(
    { kind: 'redact', input: file, marks },
    {
      dir,
      secrets: options.secrets ?? {},
      signal: options.signal ?? new AbortController().signal,
      progress: () => {},
    },
  );
  return { dir, result };
}

/** The words of page `index` of `bytes`, as a screen is told them. */
async function wordsOn(bytes: Uint8Array, index: number, password = '') {
  const document = await openPdf(bytes);
  try {
    if (document.needsPassword()) document.authenticatePassword(password);
    return (await pageText(document, index)).words;
  } finally {
    document.destroy();
  }
}

/** The box of the first word on page `index` that starts with `start`. */
async function boxOf(
  bytes: Uint8Array,
  index: number,
  start: string,
  password = '',
): Promise<Box> {
  const words = await wordsOn(bytes, index, password);
  const word = words.find((one) => one.text.startsWith(start));
  assert.ok(word, `“${start}” is on page ${index + 1}`);
  return word.box;
}

/** What the page `index` says, word by word. */
async function said(bytes: Uint8Array, index: number, password = '') {
  return (await wordsOn(bytes, index, password)).map((word) => word.text);
}

/** Every stream of a PDF decompressed and its objects written out, as one
 *  piece of text in which to look for a word. */
async function decompressed(bytes: Uint8Array, password = '') {
  const document = await openPdf(bytes);
  try {
    if (document.needsPassword()) document.authenticatePassword(password);
    const pdf = document.asPDF()!;
    const buffer = pdf.saveToBuffer({ decompress: true, encrypt: 'none' });
    try {
      return new TextDecoder('latin1').decode(buffer.asUint8Array());
    } finally {
      buffer.destroy();
    }
  } finally {
    document.destroy();
  }
}

/** Runs `work` on a PDF opened from `bytes`, and lets it go after. */
async function withPdf<T>(
  bytes: Uint8Array,
  work: (pdf: PDFDocument) => T,
  password = '',
): Promise<T> {
  const document = await openPdf(bytes);
  try {
    if (document.needsPassword()) document.authenticatePassword(password);
    return work(document.asPDF()!);
  } finally {
    document.destroy();
  }
}

/** The new file a job made. */
async function made(result: { files: string[] }) {
  assert.equal(result.files.length, 1);
  return new Uint8Array(await readFile(result.files[0]));
}

// Test documents with a word put where redacting finds it hard.

/** A new document with Helvetica, as the shared test documents start. */
async function start() {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
  return { engine, pdf, font };
}

function save(pdf: PDFDocument, options: Record<string, unknown> = {}) {
  return pdf.saveToBuffer(options).asUint8Array().slice();
}

/** An A4 page drawing `content`, with the font as /F1. */
function page(
  pdf: PDFDocument,
  content: string,
  resources: Record<string, unknown>,
  turn: 0 | 90 | 180 | 270 = 0,
) {
  pdf.insertPage(-1, pdf.addPage([0, 0, 595, 842], turn, resources, content));
}

/** The word, written in three pieces, one of them its own text run. */
async function splitRuns() {
  const { pdf, font } = await start();
  page(pdf, 'BT /F1 24 Tf 72 700 Td [(Zan) -40 (zi)] TJ (bar is here) Tj ET', {
    Font: { F1: font },
  });
  return save(pdf);
}

/** "Confidential plan", its "fi" one ligature's glyph, and a title with
 *  the word. */
async function ligature() {
  const { engine, pdf } = await start();
  const font = pdf.addObject({
    Type: 'Font',
    Subtype: 'Type1',
    BaseFont: 'Helvetica',
    Encoding: { Type: 'Encoding', Differences: [1, pdf.newName('fi')] },
  });
  page(pdf, 'BT /F1 24 Tf 72 700 Td (Con\\001dential plan) Tj ET', {
    Font: { F1: font },
  });
  pdf.setMetaData(engine.Document.META_INFO_TITLE, 'Confidential report');
  return save(pdf);
}

/** The secret on a page turned a quarter right. */
async function rotated() {
  const { pdf, font } = await start();
  page(
    pdf,
    `BT /F1 24 Tf 72 700 Td (Meet in ${secret} soon) Tj ET`,
    {
      Font: { F1: font },
    },
    90,
  );
  return save(pdf);
}

/** A page that is a picture, as a scan is, with the secret in the hidden
 *  text laid over it that makes a scan searchable. */
async function scanWithText() {
  const { engine, pdf, font } = await start();
  const [width, height] = [300, 400];
  const pixels = new Uint8Array(width * height * 3);
  for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 37) % 251;
  const jpeg = await sharp(pixels, { raw: { width, height, channels: 3 } })
    .png()
    .toBuffer();
  const picture = pdf.addImage(new engine.Image(jpeg));
  page(
    pdf,
    `q 595 0 0 842 0 0 cm /Im0 Do Q BT 3 Tr /F1 24 Tf 72 700 Td (Scanned ${secret} page) Tj ET`,
    { Font: { F1: font }, XObject: { Im0: picture } },
  );
  return save(pdf);
}

/** A stroked square, wholly where a mark goes, and the secret above. */
async function lineArt() {
  const { pdf, font } = await start();
  page(
    pdf,
    `BT /F1 24 Tf 72 700 Td (${secret}) Tj ET 0 G 2 w 300 300 50 50 re S`,
    { Font: { F1: font } },
  );
  return save(pdf);
}

/** The secret on the page in one version of the file, and in its title,
 *  which a later version, added after it, changes. Both are in the file. */
async function incremental() {
  const { engine, pdf, font } = await start();
  page(pdf, `BT /F1 24 Tf 72 700 Td (Meet in ${secret}) Tj ET`, {
    Font: { F1: font },
  });
  pdf.setMetaData(engine.Document.META_INFO_TITLE, `Plans for ${secret}`);
  const first = save(pdf);
  const later = (await openPdf(first)).asPDF()!;
  later.setMetaData(engine.Document.META_INFO_TITLE, 'Plans');
  return save(later, { incremental: true });
}

/** The secret on both pages, and in a form field's value on the first. */
async function twice() {
  const { engine, pdf, font } = await start();
  for (const words of [`Meet in ${secret}`, `Back from ${secret}`]) {
    page(pdf, `BT /F1 24 Tf 72 700 Td (${words}) Tj ET`, {
      Font: { F1: font },
    });
  }
  pdf.setMetaData(engine.Document.META_INFO_KEYWORDS, `${secret}, travel`);
  return save(pdf);
}

/** The secret where a page draws it from elsewhere: in a drawing of its
 *  own that the page uses, in a layer that is turned off, and as the words
 *  a tagged page gives for its letters. */
async function hiddenWays() {
  const { pdf, font } = await start();
  const nested = pdf.addStream(
    `BT /F1 24 Tf 72 700 Td (Nested ${secret}) Tj ET`,
    {
      Type: 'XObject',
      Subtype: 'Form',
      BBox: [0, 0, 595, 842],
      Resources: { Font: { F1: font } },
    },
  );
  page(pdf, '/Fm0 Do', { XObject: { Fm0: nested } });
  const layer = pdf.addObject({ Type: 'OCG', Name: pdf.newString('Off') });
  const root = pdf.getTrailer().get('Root');
  root.put('OCProperties', pdf.newDictionary());
  const layers = pdf.newArray();
  layers.push(layer);
  const off = pdf.newArray();
  off.push(layer);
  const shown = pdf.newDictionary();
  shown.put('OFF', off);
  root.get('OCProperties').put('OCGs', layers);
  root.get('OCProperties').put('D', shown);
  page(
    pdf,
    `BT /F1 24 Tf 72 700 Td (Layer) Tj ET /OC /oc1 BDC BT /F1 24 Tf 200 700 Td (${secret}) Tj ET EMC`,
    { Font: { F1: font }, Properties: { oc1: layer } },
  );
  page(
    pdf,
    `/Span <</ActualText (Tagged ${secret})>> BDC BT /F1 24 Tf 72 700 Td (Tagged ${secret}) Tj ET EMC`,
    { Font: { F1: font } },
  );
  return save(pdf);
}

// The tests.

describe('redacting a PDF', () => {
  test('the word goes from the page and from everywhere else it was', async () => {
    const bytes = await secretEverywhere();
    const file = await input(bytes);
    const before = await decompressed(bytes);
    assert.match(before, new RegExp(secret));

    const { result } = await redact(file, [
      { page: 0, box: await boxOf(bytes, 0, secret) },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['Meet', 'in', 'at', 'noon.']);
    assert.deepEqual(await said(out, 1), ['Page', '2']);

    await withPdf(out, (pdf) => {
      assert.equal(pdf.getMetaData('info:Title'), 'Plans for');
      assert.equal(pdf.getMetaData('info:Subject'), 'trip');
      assert.deepEqual(
        pdf.loadOutline()?.map((item) => item.title),
        ['Getting to'],
      );
      const first = pdf.loadPage(0);
      assert.deepEqual(first.getLinks(), [], 'the link to it is gone');
      const notes = first
        .getAnnotations()
        .filter((note) => note.getType() === 'Text');
      assert.deepEqual(
        notes.map((note) => note.getContents()),
        ['Remember.'],
      );
      assert.deepEqual(Object.keys(pdf.getEmbeddedFiles()), []);
    });
    assert.doesNotMatch(await decompressed(out), new RegExp(secret, 'i'));
    assert.equal(
      result.note,
      `${REDACT_CHECKED} ${attachmentsRemoved(1)} ${SPACING_HINTS}`,
    );
    // The file it was made from is as it was.
    assert.deepEqual(new Uint8Array(await readFile(file)), bytes);
  });

  test('a word is taken whole when only part of it is marked', async () => {
    const bytes = await secretEverywhere();
    const [x, y, , height] = await boxOf(bytes, 0, secret);
    // Over the "Z" alone.
    const { result } = await redact(await input(bytes), [
      { page: 0, box: [x + 1, y + 2, 6, height - 4] },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['Meet', 'in', 'at', 'noon.']);
    assert.equal(
      await withPdf(out, (pdf) => pdf.getMetaData('info:Title')),
      'Plans for',
    );
  });

  test('a word written in several pieces goes whole', async () => {
    const bytes = await splitRuns();
    assert.deepEqual(await said(bytes, 0), [secret, 'is', 'here']);
    const [x, y, , height] = await boxOf(bytes, 0, 'Zan');
    const { result } = await redact(await input(bytes), [
      { page: 0, box: [x, y, 10, height] },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['is', 'here']);
    assert.doesNotMatch(await decompressed(out), /Zan|zi\)|bar /);
  });

  test('a word with a ligature goes, and its letters from the title', async () => {
    const bytes = await ligature();
    assert.deepEqual(await said(bytes, 0), ['Confidential', 'plan']);
    const { result } = await redact(await input(bytes), [
      { page: 0, box: await boxOf(bytes, 0, 'Con') },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['plan']);
    assert.equal(
      await withPdf(out, (pdf) => pdf.getMetaData('info:Title')),
      'report',
    );
  });

  test('a mark on a turned page is where it is seen', async () => {
    const bytes = await rotated();
    const box = await boxOf(bytes, 0, secret);
    // Turned a quarter, the line runs down the page as seen.
    assert.ok(box[3] > box[2]);
    const { result } = await redact(await input(bytes), [{ page: 0, box }]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['Meet', 'in', 'soon']);
  });

  test('the hidden text over a scan goes, and the picture under the mark', async () => {
    const bytes = await scanWithText();
    const box = await boxOf(bytes, 0, secret);
    const pixelsOf = (pdf: PDFDocument) => {
      // Its name may change once its pixels are, so the one there is
      // taken, whatever it is called.
      const pictures: PDFObject[] = [];
      pdf
        .loadPage(0)
        .getObject()
        .get('Resources', 'XObject')
        .forEach((picture) => pictures.push(picture));
      assert.equal(pictures.length, 1);
      const image = pdf.loadImage(pictures[0]);
      const pixmap = image.toPixmap();
      return {
        width: pixmap.getWidth(),
        height: pixmap.getHeight(),
        n: pixmap.getNumberOfComponents() + (pixmap.getAlpha() ? 1 : 0),
        pixels: pixmap.getPixels().slice(),
      };
    };
    const { result } = await redact(await input(bytes), [{ page: 0, box }]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['Scanned', 'page']);
    const was = await withPdf(bytes, pixelsOf);
    const now = await withPdf(out, pixelsOf);
    assert.equal(now.width, was.width);
    // A pixel in the middle of the mark is blanked; one far from it isn't.
    const at = (picture: typeof was, x: number, y: number) => {
      const px = Math.floor((x / 595) * picture.width);
      const py = Math.floor((y / 842) * picture.height);
      const i = (py * picture.width + px) * picture.n;
      return Array.from(picture.pixels.subarray(i, i + 3));
    };
    const [mx, my] = [box[0] + box[2] / 2, box[1] + box[3] / 2];
    assert.notDeepEqual(at(now, mx, my), at(was, mx, my));
    assert.deepEqual(at(now, 500, 800), at(was, 500, 800));
  });

  test('lines and shapes wholly under a mark are removed', async () => {
    const bytes = await lineArt();
    const engine = await loadEngine();
    const strokes = (pdf: PDFDocument) => {
      let n = 0;
      const device = new engine.Device({
        strokePath: () => {
          n += 1;
        },
      });
      try {
        pdf.loadPage(0).run(device, [1, 0, 0, 1, 0, 0]);
      } finally {
        device.close();
        device.destroy();
      }
      return n;
    };
    assert.equal(await withPdf(bytes, strokes), 1);
    // The square is at 300, 300 from the bottom: 492 from the top.
    const { result } = await redact(await input(bytes), [
      { page: 0, box: [290, 482, 70, 70] },
    ]);
    const out = await made(result);
    assert.equal(await withPdf(out, strokes), 0);
    assert.deepEqual(await said(out, 0), [secret], 'unmarked text stays');
  });

  test('an earlier version of the file never comes with it', async () => {
    const bytes = await incremental();
    assert.ok(
      new TextDecoder('latin1').decode(bytes).includes(`Plans for ${secret}`),
      'the old title is still in the file',
    );
    const { result } = await redact(await input(bytes), [
      { page: 0, box: await boxOf(bytes, 0, secret) },
    ]);
    const out = await made(result);
    assert.equal(await withPdf(out, (pdf) => pdf.countVersions()), 1);
    assert.doesNotMatch(await decompressed(out), new RegExp(secret, 'i'));
  });

  test('the word goes however a page draws it', async () => {
    const bytes = await hiddenWays();
    // Over the whole line on every page: the one in the layer that is
    // off isn't read, so it can't be found to mark.
    const line: Box = [60, 110, 450, 60];
    const { result } = await redact(await input(bytes), [
      { page: 0, box: await boxOf(bytes, 0, secret) },
      { page: 1, box: line },
      { page: 2, box: await boxOf(bytes, 2, secret) },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['Nested']);
    assert.deepEqual(await said(out, 2), ['Tagged']);
    assert.doesNotMatch(await decompressed(out), new RegExp(secret, 'i'));
  });

  test('a word shown where it wasn’t marked stays there, and nowhere else', async () => {
    const bytes = await twice();
    const { result } = await redact(await input(bytes), [
      { page: 0, box: await boxOf(bytes, 0, secret) },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 0), ['Meet', 'in']);
    assert.deepEqual(await said(out, 1), ['Back', 'from', secret]);
    assert.equal(
      await withPdf(out, (pdf) => pdf.getMetaData('info:Keywords')),
      ', travel',
    );
  });

  test('a form field over a mark is removed, and a value with the word is cleaned', async () => {
    const bytes = await withForm();
    const field = (pdf: PDFDocument) =>
      pdf
        .loadPage(0)
        .getWidgets()
        .map((widget) => [widget.getName(), widget.getValue()]);
    const fields = await withPdf(bytes, field);
    const text = fields.find(([, value]) => value === 'Typed before');
    assert.ok(text);
    const widget = await withPdf(bytes, (pdf) =>
      pdf
        .loadPage(0)
        .getWidgets()
        .find((one) => one.getValue() === 'Typed before')!
        .getBounds(),
    );
    const { result } = await redact(await input(bytes), [
      { page: 0, box: [widget[0] + 5, widget[1] + 5, 20, 10] },
    ]);
    const out = await made(result);
    const left = await withPdf(out, field);
    assert.equal(left.length, fields.length - 1);
    assert.ok(!left.some(([name]) => name === text[0]));
  });

  test('a field that holds the word elsewhere is cleaned and drawn again', async () => {
    const engine = await loadEngine();
    const pdf = (await openPdf(await withForm())).asPDF()!;
    const text = (pdf.loadPage(0) as InstanceType<Engine['PDFPage']>)
      .getWidgets()
      .find((one) => one.getFieldType() === 'text')!;
    text.setTextValue(`Ask ${secret} first`);
    text.update();
    const font = pdf.addSimpleFont(new engine.Font('Helvetica'));
    page(pdf, `BT /F1 24 Tf 72 700 Td (${secret}) Tj ET`, {
      Font: { F1: font },
    });
    const bytes = save(pdf);
    assert.match(await decompressed(bytes), new RegExp(`Ask ${secret}`));

    const { result } = await redact(await input(bytes), [
      { page: 1, box: await boxOf(bytes, 1, secret) },
    ]);
    const out = await made(result);
    assert.equal(
      await withPdf(out, (doc) =>
        doc
          .loadPage(0)
          .getWidgets()
          .find((one) => one.getFieldType() === 'text')!
          .getValue(),
      ),
      'Ask first',
    );
    assert.doesNotMatch(await decompressed(out), new RegExp(secret, 'i'));
  });

  test('a locked PDF is redacted with its password, and stays locked', async () => {
    const password = 'correct horse, battery';
    const bytes = await locked(password);
    const box = await boxOf(bytes, 0, 'Page', password);
    const file = await input(bytes);
    await assert.rejects(redact(file, [{ page: 0, box }]), {
      message: LOCKED,
    });
    const { result } = await redact(file, [{ page: 0, box }], {
      secrets: { open: [password] },
    });
    const out = await made(result);
    assert.equal(await withPdf(out, (pdf) => pdf.needsPassword()), true);
    assert.deepEqual(await said(out, 0, password), ['1']);
  });

  test('a mark on a page the PDF no longer has fails, and leaves nothing', async () => {
    const file = await input(await secretEverywhere());
    const dir = await folder();
    await assert.rejects(
      runRedact(
        {
          kind: 'redact',
          input: file,
          marks: [{ page: 5, box: [0, 0, 9, 9] }],
        },
        {
          dir,
          secrets: {},
          signal: new AbortController().signal,
          progress: () => {},
        },
      ),
      { message: CHANGED },
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('a mark over nothing still makes a checked copy', async () => {
    const bytes = await secretEverywhere();
    const { result } = await redact(await input(bytes), [
      { page: 1, box: [300, 600, 50, 50] },
    ]);
    const out = await made(result);
    assert.deepEqual(await said(out, 1), ['Page', '2']);
    assert.equal(result.note, `${REDACT_CHECKED} ${SPACING_HINTS}`);
  });

  test('a job no longer wanted stops, and leaves nothing', async () => {
    const file = await input(await secretEverywhere());
    const stop = new AbortController();
    stop.abort();
    const dir = await folder();
    await assert.rejects(
      runRedact(
        {
          kind: 'redact',
          input: file,
          marks: [{ page: 0, box: [0, 0, 9, 9] }],
        },
        { dir, secrets: {}, signal: stop.signal, progress: () => {} },
      ),
      { message: CANCELLED },
    );
    assert.deepEqual(await readdir(dir), []);
  });
});

describe('the check of a redacted PDF', () => {
  const pattern = termPattern([secret])!;
  const noSignal = new AbortController().signal;

  test('turns away a file with text left under a mark', async () => {
    const bytes = await secretEverywhere();
    const file = await input(bytes);
    const box = await boxOf(bytes, 0, secret);
    await assert.rejects(
      checkRedacted(
        file,
        {
          marks: new Map([[0, [box]]]),
          kept: [new Map(), new Map()],
          pattern: null,
          gone: null,
          password: '',
        },
        noSignal,
      ),
      (error) => error instanceof WorkFailure && error.message === NOT_REDACTED,
    );
  });

  test('turns away a file whose details still hold the word', async () => {
    const { engine, pdf, font } = await start();
    page(pdf, 'BT /F1 24 Tf 72 700 Td (Nothing here) Tj ET', {
      Font: { F1: font },
    });
    pdf.setMetaData(engine.Document.META_INFO_AUTHOR, secret);
    const file = await input(save(pdf));
    await assert.rejects(
      checkRedacted(
        file,
        {
          marks: new Map(),
          kept: [new Map()],
          pattern,
          gone: null,
          password: '',
        },
        noSignal,
      ),
      { message: NOT_REDACTED },
    );
  });

  test('turns away a page that shows the word more than it was left', async () => {
    const bytes = await twice();
    const file = await input(bytes);
    const expected = (kept: number) => ({
      marks: new Map<number, Box[]>(),
      kept: [
        new Map([[secret.toLowerCase(), kept]]),
        new Map([[secret.toLowerCase(), 1]]),
      ],
      pattern: termPattern([secret, 'travel'])!,
      gone: null,
      password: '',
    });
    // The keywords hold it too, so only the pages are looked at here.
    await assert.rejects(checkRedacted(file, expected(0), noSignal), {
      message: NOT_REDACTED,
    });
  });

  test('turns away a stream that holds a word no page shows any more', async () => {
    const { pdf, font } = await start();
    page(pdf, 'BT /F1 24 Tf 72 700 Td (Nothing here) Tj ET', {
      Font: { F1: font },
    });
    pdf
      .getTrailer()
      .get('Root')
      .put(
        'Metadata',
        pdf.addStream(`<x:xmpmeta><dc:title>${secret}</dc:title></x:xmpmeta>`, {
          Type: 'Metadata',
          Subtype: 'XML',
        }),
      );
    const file = await input(save(pdf));
    await assert.rejects(
      checkRedacted(
        file,
        {
          marks: new Map(),
          kept: [new Map()],
          pattern,
          gone: pattern,
          password: '',
        },
        noSignal,
      ),
      { message: NOT_REDACTED },
    );
  });

  test('passes a file that holds none of it', async () => {
    const { pdf, font } = await start();
    page(pdf, 'BT /F1 24 Tf 72 700 Td (Nothing here) Tj ET', {
      Font: { F1: font },
    });
    const file = await input(save(pdf));
    await checkRedacted(
      file,
      {
        marks: new Map([[0, [[300, 300, 50, 50] as Box]]]),
        kept: [new Map()],
        pattern,
        gone: pattern,
        password: '',
      },
      noSignal,
    );
  });
});

describe('XMP details', () => {
  test('a details stream that holds the word is taken out', async () => {
    const { pdf, font } = await start();
    page(pdf, `BT /F1 24 Tf 72 700 Td (${secret} here) Tj ET`, {
      Font: { F1: font },
    });
    pdf
      .getTrailer()
      .get('Root')
      .put(
        'Metadata',
        pdf.addStream(`<x:xmpmeta><dc:title>${secret}</dc:title></x:xmpmeta>`, {
          Type: 'Metadata',
          Subtype: 'XML',
        }),
      );
    const bytes = save(pdf);
    const { result } = await redact(await input(bytes), [
      { page: 0, box: await boxOf(bytes, 0, secret) },
    ]);
    const out = await made(result);
    assert.equal(
      await withPdf(out, (doc) =>
        doc.getTrailer().get('Root', 'Metadata').isNull(),
      ),
      true,
    );
    assert.deepEqual(await said(out, 0), ['here']);
  });
});
