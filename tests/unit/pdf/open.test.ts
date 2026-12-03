// The reader opening and describing documents, with the real engine, on
// files written from the test documents.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { answerClose } from '../../../src/pdf/worker/close';
import { loadEngine, openPdf } from '../../../src/pdf/worker/engine';
import {
  CHANGED,
  NOT_OPEN,
  STILL_LOCKED,
  answerOpen,
  describe as describeDocument,
  forget,
  heldCounts,
  heldDocument,
  turnOf,
  unlockHeld,
} from '../../../src/pdf/worker/open';
import type { PdfId, PdfInfo, PdfOpened } from '../../../shared/pdf/types';
import * as made from './documents';

// The temporary folder is reached through a link on macOS; the reader is
// always given the real path.
const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-open-')));
after(() => rmSync(dir, { recursive: true, force: true }));

let next = 0;
/** A new id, as main makes them. */
const newDoc = (): PdfId => `doc_${String(next++).padStart(16, '0')}`;
const used: PdfId[] = [];
afterEach(() => {
  for (const doc of used.splice(0)) forget(doc);
});

/** Writes `bytes` to a file of its own; its path. */
function write(name: string, bytes: Uint8Array): string {
  const file = path.join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

const signal = new AbortController().signal;

/** Opens `file` in the reader as a new document. */
async function open(file: string, doc = newDoc()) {
  used.push(doc);
  return {
    doc,
    opened: await answerOpen({ do: 'open', doc, path: file }, { signal }),
  };
}

/** Opens `bytes` and gives what was said, which must be `ready`. */
async function ready(name: string, bytes: Uint8Array): Promise<PdfInfo> {
  const { opened } = await open(write(name, bytes));
  assert.equal(opened.state, 'ready', JSON.stringify(opened));
  return (opened as Extract<PdfOpened, { state: 'ready' }>).info;
}

const sizes = (info: PdfInfo) =>
  info.pages.map((page) => [page.width, page.height, page.turn]);

describe('opening documents', () => {
  test('plain pages: their size, labels and the facts', async () => {
    const bytes = await made.text(3);
    const info = await ready('Lease.pdf', bytes);
    assert.equal(info.name, 'Lease.pdf');
    assert.equal(info.bytes, bytes.length);
    assert.equal(info.version, 1);
    assert.deepEqual(sizes(info), [
      [595, 842, 0],
      [595, 842, 0],
      [595, 842, 0],
    ]);
    assert.deepEqual(
      info.pages.map((page) => page.label),
      ['1', '2', '3'],
    );
    assert.deepEqual(
      {
        outline: info.outline,
        forms: info.forms,
        signed: info.signed,
        xfa: info.xfa,
        attachments: info.attachments,
        repaired: info.repaired,
        limits: info.limits,
        encrypted: info.encrypted,
      },
      {
        outline: false,
        forms: false,
        signed: false,
        xfa: false,
        attachments: 0,
        repaired: false,
        limits: { print: false, copy: false, edit: false },
        encrypted: 'no',
      },
    );
  });

  test('pages of mixed sizes keep each size', async () => {
    const info = await ready('mixed.pdf', await made.mixedSizes());
    assert.deepEqual(
      info.pages.map((page) => [page.width, page.height]),
      made.mixedSizesPages.map(([width, height]) => [width, height]),
    );
  });

  test('turned pages are told as seen, with their turn', async () => {
    const info = await ready('turned.pdf', await made.turned());
    assert.deepEqual(sizes(info), [
      [595, 842, 0],
      [842, 595, 90],
      [595, 842, 180],
      [842, 595, 270],
    ]);
  });

  test('cropped pages are their crop box, turned', async () => {
    const info = await ready('cropped.pdf', await made.cropped());
    assert.deepEqual(
      sizes(info),
      made.crops.map(({ box: [x0, y0, x1, y1], turn }) =>
        turn % 180 ? [y1 - y0, x1 - x0, turn] : [x1 - x0, y1 - y0, turn],
      ),
    );
  });

  test('a page’s own unit scales it', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    const page = pdf.addPage([0, 0, 100, 200], 90, pdf.addObject({}), '');
    page.put('UserUnit', 3);
    pdf.insertPage(-1, page);
    const info = await ready(
      'unit.pdf',
      pdf.saveToBuffer({}).asUint8Array().slice(),
    );
    assert.deepEqual(sizes(info), [[600, 300, 90]]);
  });

  test('labels are the document’s own', async () => {
    const info = await ready('labelled.pdf', await made.labelled());
    assert.deepEqual(
      info.pages.map((page) => page.label),
      made.labels,
    );
  });

  test('bookmarks, forms, signatures and attachments are noticed', async () => {
    assert.equal(
      (await ready('o.pdf', await made.withOutline())).outline,
      true,
    );
    const form = await ready('f.pdf', await made.withForm());
    assert.deepEqual([form.forms, form.signed], [true, false]);
    const signed = await ready('s.pdf', await made.signedLooking());
    assert.deepEqual([signed.forms, signed.signed], [true, true]);
    assert.equal(
      (await ready('a.pdf', await made.attachments())).attachments,
      Object.keys(made.attached).length,
    );
  });

  test('an XFA form is noticed', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    pdf.insertPage(-1, pdf.addPage([0, 0, 200, 200], 0, pdf.addObject({}), ''));
    pdf
      .getTrailer()
      .get('Root')
      .put(
        'AcroForm',
        pdf.addObject({ Fields: [], XFA: pdf.addStream('<xdp/>', {}) }),
      );
    const info = await ready(
      'xfa.pdf',
      pdf.saveToBuffer({}).asUint8Array().slice(),
    );
    assert.equal(info.xfa, true);
  });

  test('every other test document opens, with what its name says', async () => {
    assert.equal(
      (await ready('links.pdf', await made.withLinks())).pages.length,
      3,
    );
    assert.equal((await ready('scan.pdf', await made.scan(2))).pages.length, 2);
    assert.equal(
      (await ready('pictures.pdf', await made.pictures())).pages.length,
      made.pictureKinds.length,
    );
    assert.equal(
      (await ready('blank.pdf', await made.blankPages())).pages.length,
      5,
    );
    assert.equal(
      (await ready('secret.pdf', await made.secretEverywhere())).pages.length,
      2,
    );
    assert.equal(
      (await ready('huge.pdf', await made.huge(300))).pages.length,
      300,
    );
  });

  test('a damaged file is repaired and says so', async () => {
    const info = await ready('truncated.pdf', await made.truncated());
    assert.equal(info.pages.length, made.truncatedPages);
    assert.equal(info.repaired, true);
  });

  test('a file with limits opens, and its limits are told', async () => {
    const info = await ready('limited.pdf', await made.limited('Owner Words'));
    assert.deepEqual(info.limits, { print: true, copy: true, edit: true });
    assert.equal(info.encrypted, 'limits');
  });

  test('a locked file is locked until its password is given', async () => {
    const password = 'Grüße, “quoted” 🔒';
    const file = write('locked.pdf', await made.locked(password));
    const { doc, opened } = await open(file);
    assert.deepEqual(opened, { state: 'locked', id: doc, name: 'locked.pdf' });
    await assert.rejects(heldDocument(doc), { message: STILL_LOCKED });
    assert.equal(await unlockHeld(doc, 'wrong'), false);
    assert.equal(await unlockHeld(doc, password), true);
    assert.equal((await heldDocument(doc)).countPages(), 2);
  });

  test('what isn’t a PDF, or isn’t there, fails with a fixed reason', async () => {
    const says = async (file: string) => (await open(file)).opened;
    assert.deepEqual(await says(write('notes.pdf', made.notPdf())), {
      state: 'failed',
      name: 'notes.pdf',
      reason: 'not-pdf',
    });
    assert.deepEqual(await says(write('empty.pdf', new Uint8Array())), {
      state: 'failed',
      name: 'empty.pdf',
      reason: 'not-pdf',
    });
    const folder = path.join(dir, 'folder.pdf');
    mkdirSync(folder);
    assert.deepEqual(await says(folder), {
      state: 'failed',
      name: 'folder.pdf',
      reason: 'not-pdf',
    });
    assert.deepEqual(await says(path.join(dir, 'missing.pdf')), {
      state: 'failed',
      name: 'missing.pdf',
      reason: 'gone',
    });
    // Says it is a PDF, and is nothing else.
    const nonsense = new TextEncoder().encode(`%PDF-1.7\n${'@'.repeat(2000)}`);
    assert.deepEqual(await says(write('nonsense.pdf', nonsense)), {
      state: 'failed',
      name: 'nonsense.pdf',
      reason: 'damaged',
    });
    assert.equal(heldCounts().known, 0);
  });

  test('a link in the file’s place is not followed', async () => {
    const file = write('real.pdf', await made.text(1));
    const link = path.join(dir, 'link.pdf');
    symlinkSync(file, link);
    assert.deepEqual((await open(link)).opened, {
      state: 'failed',
      name: 'link.pdf',
      reason: 'gone',
    });
  });

  test('a file that claims pages it doesn’t have is damaged', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    pdf.insertPage(-1, pdf.addPage([0, 0, 200, 200], 0, pdf.addObject({}), ''));
    pdf.getTrailer().get('Root', 'Pages').put('Count', 25_000);
    const file = write(
      'claims.pdf',
      pdf.saveToBuffer({}).asUint8Array().slice(),
    );
    assert.deepEqual((await open(file)).opened, {
      state: 'failed',
      name: 'claims.pdf',
      reason: 'damaged',
    });
  });

  test('more pages than may be opened is too big', async () => {
    const document = await openPdf(await made.text(4));
    try {
      const doc = newDoc();
      assert.deepEqual(
        await describeDocument(document, doc, 'Long.pdf', 1, { maxPages: 3 }),
        { state: 'failed', name: 'Long.pdf', reason: 'too-big' },
      );
      const fits = await describeDocument(document, doc, 'Long.pdf', 1, {
        maxPages: 4,
      });
      assert.equal(fits.state, 'ready');
    } finally {
      document.destroy();
    }
  });

  test('a description stopped part way says so', async () => {
    const document = await openPdf(await made.huge(2_500));
    try {
      const stop = new AbortController();
      const told = describeDocument(document, newDoc(), 'Huge.pdf', 1, {
        signal: stop.signal,
      });
      stop.abort();
      await assert.rejects(told, { message: 'Cancelled' });
    } finally {
      document.destroy();
    }
  });

  test('turns are any multiple of a quarter, either way', () => {
    assert.deepEqual(
      [0, 90, 180, 270, 360, 450, -90, -180, -270, 720].map(turnOf),
      [0, 90, 180, 270, 0, 90, 270, 180, 90, 0],
    );
  });
});

describe('documents kept open', () => {
  test('at most eight are open; one closed opens again on use', async () => {
    const bytes = await made.text(2);
    const docs: PdfId[] = [];
    for (let k = 0; k < 10; k++) {
      docs.push((await open(write(`many-${k}.pdf`, bytes))).doc);
    }
    assert.deepEqual(heldCounts(), { open: 8, known: 10 });
    // The first was closed to make room; asked for, it opens again, and
    // the one used least lately now closes.
    assert.equal((await heldDocument(docs[0])).countPages(), 2);
    assert.deepEqual(heldCounts(), { open: 8, known: 10 });
    assert.equal((await heldDocument(docs[2])).countPages(), 2);
    assert.deepEqual(heldCounts(), { open: 8, known: 10 });
  });

  test('one whose file was replaced is not opened again', async () => {
    const file = write('replaced.pdf', await made.text(2));
    const { doc } = await open(file);
    const others = [];
    for (let k = 0; k < 8; k++) {
      others.push((await open(write(`push-${k}.pdf`, await made.text(1)))).doc);
    }
    // Put in its place, under the same name: the pages told are wrong now.
    const swap = write('swap.pdf', await made.text(5));
    rmSync(file);
    writeFileSync(file, await made.text(5));
    rmSync(swap);
    await assert.rejects(heldDocument(doc), { message: CHANGED });
  });

  test('one still open reads the file as it was', async () => {
    const file = write('kept.pdf', await made.text(2));
    const { doc } = await open(file);
    rmSync(file);
    assert.equal((await heldDocument(doc)).countPages(), 2);
  });

  test('closing forgets it, and opening the same id again starts afresh', async () => {
    const file = write('closing.pdf', await made.text(2));
    const { doc } = await open(file);
    assert.equal(await answerClose({ do: 'close', doc }, { signal }), null);
    await assert.rejects(heldDocument(doc), { message: NOT_OPEN });
    writeFileSync(file, await made.text(4));
    const again = await open(file, doc);
    assert.equal(
      again.opened.state === 'ready' && again.opened.info.pages.length,
      4,
    );
  });

  test('an id it was never told of is not open', async () => {
    await assert.rejects(heldDocument(newDoc()), { message: NOT_OPEN });
  });
});
