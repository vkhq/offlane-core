// SPDX-License-Identifier: GPL-3.0-or-later
// The document converter: what pandoc is asked to do for each pair of
// kinds, the memory ceiling written into its program, the worker's check
// of what main sends, and main's side of the worker with a fake one for
// every way a conversion can end (done, each failure, a crash, a hang, a
// cancel, nothing downloaded), with pictures beside HTML and Markdown and
// nothing left behind. Also how it is offered for download. The real
// program runs only where a newer Node than 22 runs these tests and the
// build is given in OFFLANE_PANDOC_WASM: Node 22 can't run it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  ConvertDocumentError,
  DOCUMENT_CONVERTER_PART,
  PandocConverter,
  type PandocWorkerHandle,
  canConvertDocuments,
  convertDocument,
  plainTextDocument,
  setPandocConverter,
} from '../../src/engines/pandoc';
import { Turns } from '../../src/engines/documents';
import {
  type ConvertRequest,
  PandocService,
  inputName,
  isConvertRequest,
  outputName,
  pandocOptions,
  runtimeArgs,
  withMemoryCeiling,
} from '../../src/engines/pandocWorker';
import { EngineDownloads } from '../../src/engines/downloads';
import { downloadPart } from '../../src/toolkits/parts';
import { publishedParts } from '../../src/toolkits/publishedParts';
import {
  engineFamilies,
  partsEngine,
  sheetTitle,
} from '../../shared/engineDownloads';
import { documentConvertKind } from '../../shared/documentFormats';
import { type EngineSources, engineOffers } from '../../shared/engines';
import { freshDir } from '../fixtures/texts';

const sha = (data: string | Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

const ZIP = 'PK\x03\x04 a document';

/** A picture four pixels square. */
const PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGP4z8AARwzEcQCukw/x0F8jngAAAABJRU5ErkJggg==';

/** A request as main would send it, with any field given. */
function request(over: Partial<ConvertRequest> = {}): ConvertRequest {
  return {
    type: 'convert',
    id: 1,
    wasm: { path: '/engines/pandoc/pandoc.wasm', sha256: 'a'.repeat(64) },
    folder: '/work/.convert-document-1',
    from: 'docx',
    to: 'odt',
    pictures: null,
    title: null,
    memoryMiB: 2048,
    ...over,
  };
}

describe('what pandoc is asked to do', () => {
  test('always its own sandbox, and the files by plain names', () => {
    const options = pandocOptions(request());
    assert.deepEqual(options, {
      from: 'docx',
      to: 'odt',
      'input-files': ['input.docx'],
      'output-file': 'output.odt',
      sandbox: true,
    });
  });

  test('HTML whole, with its pictures in their folder and a title', () => {
    const options = pandocOptions(
      request({ to: 'html', pictures: 'Report_files', title: 'Report' }),
    );
    assert.equal(options.to, 'html5');
    assert.equal(options.standalone, true);
    assert.equal(options['extract-media'], 'Report_files');
    assert.deepEqual(options.metadata, { pagetitle: 'Report' });
    assert.equal(options.sandbox, true);
  });

  test('RTF whole; Markdown, LaTeX and plain text by their readers', () => {
    assert.equal(pandocOptions(request({ to: 'rtf' })).standalone, true);
    assert.equal(pandocOptions(request({ from: 'md' })).from, 'markdown');
    assert.equal(pandocOptions(request({ from: 'tex' })).from, 'latex');
    assert.equal(pandocOptions(request({ to: 'txt' })).to, 'plain');
    // Plain text is handed over as pandoc's own format.
    const text = pandocOptions(request({ from: 'txt' }));
    assert.equal(text.from, 'json');
    assert.deepEqual(text['input-files'], ['input.json']);
    assert.equal(inputName('txt'), 'input.json');
    assert.equal(outputName('epub'), 'output.epub');
  });

  test('a file is read as the kind its extension names', () => {
    assert.equal(documentConvertKind('/a/Report.DOCX'), 'docx');
    assert.equal(documentConvertKind('Page.htm'), 'html');
    assert.equal(documentConvertKind('Notes.markdown'), 'md');
    assert.equal(documentConvertKind('Book.tex'), 'tex');
    for (const name of ['Old.doc', 'Report', '.md', '/a.md/Report', 'x.']) {
      assert.equal(documentConvertKind(name), null, name);
    }
  });

  test('its runtime stops a quarter below the memory’s ceiling', () => {
    assert.deepEqual(runtimeArgs(2048), [
      'pandoc.wasm',
      '+RTS',
      '-H64m',
      '-M1536m',
      '-RTS',
    ]);
  });

  test('plain text is words in paragraphs, never markup', () => {
    const document = JSON.parse(
      plainTextDocument('# not a heading\n*not* `code`\n\n\n  second  one\n'),
    );
    assert.deepEqual(document['pandoc-api-version'], [1, 23, 1, 2]);
    assert.deepEqual(document.blocks, [
      {
        t: 'Para',
        c: [
          { t: 'Str', c: '#' },
          { t: 'Space' },
          { t: 'Str', c: 'not' },
          { t: 'Space' },
          { t: 'Str', c: 'a' },
          { t: 'Space' },
          { t: 'Str', c: 'heading' },
          { t: 'LineBreak' },
          { t: 'Str', c: '*not*' },
          { t: 'Space' },
          { t: 'Str', c: '`code`' },
        ],
      },
      {
        t: 'Para',
        c: [{ t: 'Str', c: 'second' }, { t: 'Space' }, { t: 'Str', c: 'one' }],
      },
    ]);
    assert.deepEqual(JSON.parse(plainTextDocument('')).blocks, []);
  });
});

/** The smallest module with a memory of one page, exported. */
const memoryModule = (flags = 0, more: number[] = []) =>
  new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    // The memory section: one memory, its flags, one page, and any more.
    0x05,
    3 + more.length,
    0x01,
    flags,
    0x01,
    ...more,
    // The export section: "memory", memory 0.
    0x07,
    0x0a,
    0x01,
    0x06,
    ...Buffer.from('memory'),
    0x02,
    0x00,
  ]);

describe('the memory ceiling written into the program', () => {
  const memoryOf = (bytes: Uint8Array<ArrayBuffer>) =>
    new WebAssembly.Instance(new WebAssembly.Module(bytes)).exports
      .memory as WebAssembly.Memory;

  test('a memory without one gets it, and can’t grow past it', () => {
    const memory = memoryOf(withMemoryCeiling(memoryModule(), 3));
    memory.grow(2);
    assert.throws(() => memory.grow(1), RangeError);
  });

  test('a lower ceiling of its own is kept', () => {
    const memory = memoryOf(withMemoryCeiling(memoryModule(0x01, [0x02]), 9));
    memory.grow(1);
    assert.throws(() => memory.grow(1), RangeError);
  });

  test('anything not laid out as expected is refused', () => {
    assert.throws(() => withMemoryCeiling(new Uint8Array([1, 2, 3]), 3));
    // A 64-bit memory.
    assert.throws(() => withMemoryCeiling(memoryModule(0x04), 3));
    // No memory of its own.
    assert.throws(() =>
      withMemoryCeiling(
        new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]),
        3,
      ),
    );
    // A section that says it is longer than the module.
    const cut = memoryModule();
    cut[9] = 0x7f;
    assert.throws(() => withMemoryCeiling(cut, 3));
    // A least size above the ceiling.
    assert.throws(() => withMemoryCeiling(memoryModule(), 0));
  });
});

describe('what the worker takes from main', () => {
  test('a request as main makes it', () => {
    assert.ok(isConvertRequest(request()));
    assert.ok(
      isConvertRequest(
        request({ to: 'md', pictures: 'Notes_files', title: null }),
      ),
    );
  });

  test('anything else, field by field', () => {
    const refused: Partial<ConvertRequest>[] = [
      { from: 'pdf' as never },
      { to: 'pptx' as never },
      { folder: 'work' },
      { folder: '/work/../etc' },
      { wasm: { path: 'pandoc.wasm', sha256: 'a'.repeat(64) } },
      { wasm: { path: '/p.wasm', sha256: 'nope' } },
      // Pictures only beside HTML and Markdown, as one plain name.
      { pictures: 'media' },
      { to: 'html', pictures: '../up' },
      { to: 'html', pictures: '..' },
      { to: 'html', pictures: '' },
      { title: 'a\0b' },
      { memoryMiB: 64 },
      { memoryMiB: 8192 },
      { memoryMiB: 1000 },
      { id: 1.5 },
    ];
    for (const over of refused) {
      assert.equal(
        isConvertRequest(request(over)),
        false,
        JSON.stringify(over),
      );
    }
    assert.equal(isConvertRequest(null), false);
    assert.equal(isConvertRequest({ ...request(), type: 'translate' }), false);
  });

  test('a program not as downloaded is never run', async () => {
    const dir = freshDir('pandoc-damaged');
    const wasm = path.join(dir, 'pandoc.wasm');
    writeFileSync(wasm, memoryModule());
    const folder = freshDir('pandoc-damaged-work');
    const answer = await new PandocService().handle(
      request({ wasm: { path: wasm, sha256: 'b'.repeat(64) }, folder }),
    );
    assert.deepEqual(answer, { type: 'failed', id: 1, code: 'damaged' });
    // Nothing was started in its folder.
    assert.deepEqual(readdirSync(folder), []);
  });

  test('a program that isn’t pandoc fails without its words', async () => {
    const dir = freshDir('pandoc-other');
    const bytes = memoryModule();
    const wasm = path.join(dir, 'pandoc.wasm');
    writeFileSync(wasm, bytes);
    const answer = await new PandocService().handle(
      request({
        wasm: { path: wasm, sha256: sha(bytes) },
        folder: freshDir('pandoc-other-work'),
      }),
    );
    assert.deepEqual(answer, { type: 'failed', id: 1, code: 'failed' });
  });
});

/** What a fake worker does with a request: answer (after writing files
 *  into the conversion's folder), hang, or crash. */
type Behaviour =
  | {
      answer: (request: ConvertRequest) => unknown;
      files?: Record<string, string>;
      /** Links to make in the conversion's folder: name → where to. */
      links?: Record<string, string>;
    }
  | 'hang'
  | 'crash';

/** Workers started for main, each doing what `behave` says. */
function fakeWorkers(behave: (request: ConvertRequest) => Behaviour) {
  const started: {
    killed: boolean;
    sent: ConvertRequest[];
    /** Each conversion's folder as the worker found it. */
    seen: Record<string, string>[];
  }[] = [];
  const start = (): PandocWorkerHandle => {
    const record = {
      killed: false,
      sent: [] as ConvertRequest[],
      seen: [] as Record<string, string>[],
    };
    started.push(record);
    const listeners: {
      message: ((raw: unknown) => void)[];
      exit: ((code: number) => void)[];
    } = { message: [], exit: [] };
    const exit = (code: number) =>
      setTimeout(() => {
        for (const one of listeners.exit) one(code);
      }, 0);
    return {
      postMessage(raw) {
        assert.ok(isConvertRequest(raw), 'main sends only checked requests');
        record.sent.push(raw);
        record.seen.push(
          Object.fromEntries(
            readdirSync(raw.folder).map((name) => [
              name,
              readFileSync(path.join(raw.folder, name), 'utf8'),
            ]),
          ),
        );
        const behaviour = behave(raw);
        setTimeout(() => {
          if (record.killed) return;
          if (behaviour === 'hang') return;
          if (behaviour === 'crash') {
            exit(134);
            return;
          }
          for (const [name, data] of Object.entries(behaviour.files ?? {})) {
            const at = path.join(raw.folder, name);
            mkdirSync(path.dirname(at), { recursive: true });
            writeFileSync(at, data);
          }
          for (const [name, to] of Object.entries(behaviour.links ?? {})) {
            const at = path.join(raw.folder, name);
            mkdirSync(path.dirname(at), { recursive: true });
            symlinkSync(to, at);
          }
          for (const one of listeners.message) one(behaviour.answer(raw));
        }, 5);
      },
      kill() {
        if (record.killed) return false;
        record.killed = true;
        exit(0);
        return true;
      },
      on(event: 'message' | 'exit', listener: (value: never) => void) {
        listeners[event].push(listener as never);
        return this;
      },
    } as PandocWorkerHandle;
  };
  return { start, started };
}

const done = (raw: ConvertRequest) => ({ type: 'done', id: raw.id });
const failed = (code: string) => (raw: ConvertRequest) => ({
  type: 'failed',
  id: raw.id,
  code,
});

/** A converter on a fake worker, its program installed (or not), each
 *  test with a line of its own. */
function converter(
  behave: (request: ConvertRequest) => Behaviour,
  {
    installed = true,
    timeoutMs = 10_000,
    idleMs = 10_000,
    plainDocumentBytes,
  }: {
    installed?: boolean;
    timeoutMs?: number;
    idleMs?: number;
    plainDocumentBytes?: number;
  } = {},
) {
  const workers = fakeWorkers(behave);
  const engines = freshDir('pandoc-engines');
  writeFileSync(path.join(engines, 'pandoc.wasm'), 'program');
  const engine = new PandocConverter({
    installed: (id) =>
      installed && id === DOCUMENT_CONVERTER_PART
        ? { dir: engines, files: { 'pandoc.wasm': sha('program') } }
        : null,
    start: workers.start,
    timeoutMs: () => timeoutMs,
    idleMs,
    turns: new Turns(),
    plainDocumentBytes,
  });
  return { engine, workers };
}

/** A job's folder with one document in it. */
function job(name: string, data: string | Uint8Array = ZIP) {
  const dir = freshDir('pandoc-job');
  const input = path.join(dir, name);
  writeFileSync(input, data);
  return { dir, input };
}

/** What a failed conversion was refused with. */
async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as ConvertDocumentError;
  }
  assert.fail('the conversion should have failed');
}

/** Only these names are left in `dir`: no conversion folder, no part of
 *  an output. */
const leftIn = (dir: string) => readdirSync(dir).sort();

describe('converting a document, with a fake worker', () => {
  test('a Word document to OpenDocument: checked, put in place, tidied', async () => {
    const { engine, workers } = converter(() => ({
      answer: done,
      files: { 'output.odt': ZIP },
    }));
    const { dir, input } = job('Report.docx');
    const out = path.join(dir, 'Report.odt');
    const result = await engine.convert(input, out);
    assert.deepEqual(result, { pictures: null });
    assert.equal(readFileSync(out, 'utf8'), ZIP);
    assert.deepEqual(leftIn(dir), ['Report.docx', 'Report.odt']);
    const [sent] = workers.started[0].sent;
    assert.equal(sent.from, 'docx');
    assert.equal(sent.to, 'odt');
    assert.equal(sent.pictures, null);
    assert.equal(sent.wasm.sha256, sha('program'));
    // The input was copied in under a plain name, and nothing else.
    assert.deepEqual(workers.started[0].seen[0], { 'input.docx': ZIP });
    engine.stop();
  });

  test('HTML gets its pictures beside it, in a folder named after it', async () => {
    const { engine, workers } = converter((raw) => ({
      answer: done,
      files: {
        'output.html': `<img src="${raw.pictures}/media/a.png">`,
        [`${raw.pictures}/media/a.png`]: 'png',
      },
    }));
    const { dir, input } = job('Notes.docx');
    // A folder of that name is there already: the next name is used.
    mkdirSync(path.join(dir, 'Notes_files'));
    const out = path.join(dir, 'Notes.html');
    const result = await engine.convert(input, out);
    const pictures = path.join(dir, 'Notes_files 2');
    assert.deepEqual(result, { pictures });
    assert.equal(
      readFileSync(path.join(pictures, 'media', 'a.png'), 'utf8'),
      'png',
    );
    assert.equal(
      readFileSync(out, 'utf8'),
      '<img src="Notes_files 2/media/a.png">',
    );
    const [sent] = workers.started[0].sent;
    assert.equal(sent.title, 'Notes');
    assert.deepEqual(leftIn(dir), [
      'Notes.docx',
      'Notes.html',
      'Notes_files',
      'Notes_files 2',
    ]);
    engine.stop();
  });

  test('Markdown with no pictures makes no folder', async () => {
    const { engine } = converter(() => ({
      answer: done,
      files: { 'output.md': '' },
    }));
    const { dir, input } = job('Empty.odt');
    const result = await engine.convert(input, path.join(dir, 'Empty.md'));
    assert.deepEqual(result, { pictures: null });
    assert.deepEqual(leftIn(dir), ['Empty.md', 'Empty.odt']);
    engine.stop();
  });

  test('text is made UTF-8, and plain text pandoc’s own format', async () => {
    const { engine, workers } = converter(() => ({
      answer: done,
      files: { 'output.docx': ZIP },
    }));
    const latin = job('Café.md', Buffer.from('# Caf\xe9\n', 'latin1'));
    await engine.convert(latin.input, path.join(latin.dir, 'Café.docx'));
    assert.deepEqual(workers.started[0].seen[0], { 'input.md': '# Café\n' });
    const plain = job('Plain.txt', '*one*\r\ntwo\r\n');
    await engine.convert(plain.input, path.join(plain.dir, 'Plain.docx'));
    const seen = workers.started[0].seen[1];
    assert.deepEqual(Object.keys(seen), ['input.json']);
    assert.deepEqual(JSON.parse(seen['input.json']).blocks, [
      {
        t: 'Para',
        c: [
          { t: 'Str', c: '*one*' },
          { t: 'LineBreak' },
          { t: 'Str', c: 'two' },
        ],
      },
    ]);
    engine.stop();
  });

  test('an older web page’s name and Markdown’s long one are read by kind', async () => {
    const { engine, workers } = converter((raw) => ({
      answer: done,
      files: { [outputName(raw.to)]: ZIP },
    }));
    const page = job('Old.HTM', '<p>Old</p>');
    await engine.convert(page.input, path.join(page.dir, 'Old.docx'));
    const notes = job('Notes.markdown', '# Notes\n');
    await engine.convert(notes.input, path.join(notes.dir, 'Notes.docx'));
    const [first, second] = workers.started[0].sent;
    assert.equal(first.from, 'html');
    assert.equal(second.from, 'md');
    assert.deepEqual(workers.started[0].seen[0], {
      'input.html': '<p>Old</p>',
    });
    assert.deepEqual(workers.started[0].seen[1], { 'input.md': '# Notes\n' });
    engine.stop();
  });

  test('plain text is written a little at a time, and too much is refused', async () => {
    const { engine, workers } = converter(() => ({
      answer: done,
      files: { 'output.md': 'made' },
    }));
    const text = 'one two\nthree\n\n\nfour\n'.repeat(50_000);
    const plain = job('Long.txt', text);
    await engine.convert(plain.input, path.join(plain.dir, 'Long.md'));
    assert.equal(
      workers.started[0].seen[0]['input.json'],
      plainTextDocument(text),
    );
    engine.stop();

    // Short words take several times their size: past the limit, it is
    // too big before any worker starts, and nothing is left.
    const small = converter(() => ({ answer: done }), {
      plainDocumentBytes: 4096,
    });
    const many = job('Many.txt', 'a\n'.repeat(1000));
    const refused = await refusal(
      small.engine.convert(many.input, path.join(many.dir, 'Many.md')),
    );
    assert.equal(refused.code, 'too-big');
    assert.match(refused.message, /too big/);
    assert.equal(small.workers.started.length, 0);
    assert.deepEqual(leftIn(many.dir), ['Many.txt']);
  });

  test('a pictures folder’s name never breaks its links', async () => {
    const { engine, workers } = converter((raw) => ({
      answer: done,
      files: { 'output.html': `<img src="${raw.pictures}/a.png">` },
    }));
    const { dir, input } = job('Invoice #3?%:x\\y.docx');
    await engine.convert(input, path.join(dir, 'Invoice #3?%:x\\y.html'));
    const [sent] = workers.started[0].sent;
    assert.equal(sent.pictures, 'Invoice _3___x_y_files');
    // The page's title is still the name it is saved under.
    assert.equal(sent.title, 'Invoice #3?%:x\\y');
    engine.stop();
  });

  // Every way the worker can say it failed, each in plain words, with
  // nothing left behind.
  const failures: {
    code: string;
    error: string;
    words: RegExp;
    stops: boolean;
  }[] = [
    {
      code: 'unreadable',
      error: 'unreadable',
      words: /couldn’t be read/,
      stops: false,
    },
    { code: 'too-big', error: 'too-big', words: /too big/, stops: true },
    {
      code: 'damaged',
      error: 'failed',
      words: /isn’t as it was downloaded/,
      stops: false,
    },
    { code: 'failed', error: 'failed', words: /couldn’t convert/, stops: true },
  ];
  for (const { code, error, words, stops } of failures) {
    test(`the worker says “${code}”`, async () => {
      const { engine, workers } = converter(() => ({
        answer: failed(code),
        // What it made part way is never put in place.
        files: { 'output.docx': ZIP },
      }));
      const { dir, input } = job('Bad.odt');
      const out = path.join(dir, 'Bad.docx');
      const refused = await refusal(engine.convert(input, out));
      assert.equal(refused.code, error);
      assert.match(refused.message, words);
      assert.ok(!refused.message.includes(dir));
      assert.deepEqual(leftIn(dir), ['Bad.odt']);
      assert.equal(workers.started[0].killed, stops);
      engine.stop();
    });
  }

  test('pandoc’s own words, if a worker sent any, never reach a person', async () => {
    const { engine } = converter(() => ({
      answer: (raw) => ({
        ...failed('unreadable')(raw),
        message: 'ERROR: /Users/someone/secret.docx: parse error',
      }),
    }));
    const { dir, input } = job('Bad.docx');
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Bad.md')),
    );
    assert.ok(!refused.message.includes('secret'));
    assert.ok(!refused.detail.includes('secret'));
    engine.stop();
  });

  test('an answer that isn’t one stops the worker', async () => {
    for (const answer of [
      () => 'done',
      (raw: ConvertRequest) => ({ type: 'done', id: raw.id + 1 }),
      failed('something else'),
    ]) {
      const { engine, workers } = converter(() => ({ answer }));
      const { dir, input } = job('Odd.docx');
      const refused = await refusal(
        engine.convert(input, path.join(dir, 'Odd.rtf')),
      );
      assert.equal(refused.code, 'failed');
      assert.equal(workers.started[0].killed, true);
      assert.deepEqual(leftIn(dir), ['Odd.docx']);
    }
  });

  test('a worker that ends part way', async () => {
    const { engine, workers } = converter(() => 'crash');
    const { dir, input } = job('Crash.docx');
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Crash.odt')),
    );
    assert.equal(refused.code, 'failed');
    assert.match(refused.message, /stopped unexpectedly/);
    assert.deepEqual(leftIn(dir), ['Crash.docx']);
    // The next conversion starts a new one.
    const again = job('Again.docx');
    await refusal(engine.convert(again.input, path.join(again.dir, 'A.odt')));
    assert.equal(workers.started.length, 2);
  });

  test('a worker that hangs is stopped at its time limit', async () => {
    const { engine, workers } = converter(() => 'hang', { timeoutMs: 50 });
    const { dir, input } = job('Slow.docx');
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Slow.html')),
    );
    assert.equal(refused.code, 'too-long');
    assert.match(refused.message, /took too long/);
    assert.equal(workers.started[0].killed, true);
    assert.deepEqual(leftIn(dir), ['Slow.docx']);
  });

  test('cancelling stops the worker and leaves nothing', async () => {
    const { engine, workers } = converter(() => 'hang');
    const { dir, input } = job('Long.docx');
    const controller = new AbortController();
    const running = refusal(
      engine.convert(input, path.join(dir, 'Long.epub'), {
        signal: controller.signal,
      }),
    );
    while (workers.started[0]?.sent.length !== 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    controller.abort();
    const refused = await running;
    assert.equal(refused.code, 'cancelled');
    assert.equal(workers.started[0].killed, true);
    assert.deepEqual(leftIn(dir), ['Long.docx']);
  });

  test('one at a time: the next waits its turn, and can leave the line', async () => {
    const workers = fakeWorkers(() => ({
      answer: done,
      files: { 'output.txt': 'text' },
    }));
    // The line is held by another conversion (the Office converter's,
    // say) until released.
    const turns = new Turns();
    const release = await turns.take();
    const shared = new PandocConverter({
      installed: () => ({
        dir: freshDir('pandoc-shared'),
        files: { 'pandoc.wasm': sha('program') },
      }),
      start: workers.start,
      turns,
    });
    const first = job('One.docx');
    const second = job('Two.docx');
    const controller = new AbortController();
    const one = shared.convert(first.input, path.join(first.dir, 'One.txt'));
    const two = refusal(
      shared.convert(second.input, path.join(second.dir, 'Two.txt'), {
        signal: controller.signal,
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(workers.started.length, 0, 'nothing runs out of turn');
    controller.abort();
    const left = await two;
    assert.ok(left instanceof ConvertDocumentError);
    assert.equal(left.code, 'cancelled');
    release();
    await one;
    assert.equal(workers.started[0].sent.length, 1);
    assert.deepEqual(leftIn(second.dir), ['Two.docx']);
    shared.stop();
  });

  test('the worker is let go of once idle', async () => {
    const { engine, workers } = converter(
      () => ({ answer: done, files: { 'output.rtf': '{\\rtf1 a}' } }),
      { idleMs: 20 },
    );
    const { dir, input } = job('Idle.docx');
    await engine.convert(input, path.join(dir, 'Idle.rtf'));
    assert.equal(workers.started[0].killed, false);
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(workers.started[0].killed, true);
  });

  test('nothing made, or not the kind asked for', async () => {
    const outputs: Record<string, string>[] = [
      {},
      { 'output.docx': 'not a zip' },
    ];
    for (const files of outputs) {
      const { engine } = converter(() => ({ answer: done, files }));
      const { dir, input } = job('Nothing.odt');
      const refused = await refusal(
        engine.convert(input, path.join(dir, 'Nothing.docx')),
      );
      assert.equal(refused.code, 'failed');
      assert.match(refused.message, /made no usable file/);
      assert.deepEqual(leftIn(dir), ['Nothing.odt']);
      engine.stop();
    }
  });

  test('an output that is a link is never followed or put in place', async () => {
    const outside = job('Secret.docx', ZIP);
    const { engine } = converter(() => ({
      answer: done,
      links: { 'output.docx': outside.input },
    }));
    const { dir, input } = job('Linked.odt');
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Linked.docx')),
    );
    assert.match(refused.message, /made no usable file/);
    assert.deepEqual(leftIn(dir), ['Linked.odt']);
    engine.stop();
  });

  test('links among the pictures are left out', async () => {
    const outside = freshDir('pandoc-outside');
    writeFileSync(path.join(outside, 'secret.png'), 'secret');
    const { engine } = converter((raw) => ({
      answer: done,
      files: {
        'output.html': '<p>pictures</p>',
        [`${raw.pictures}/media/a.png`]: 'png',
      },
      links: {
        [`${raw.pictures}/media/b.png`]: path.join(outside, 'secret.png'),
        [`${raw.pictures}/more`]: outside,
      },
    }));
    const { dir, input } = job('Mixed.docx');
    const result = await engine.convert(input, path.join(dir, 'Mixed.html'));
    const pictures = path.join(dir, 'Mixed_files');
    assert.deepEqual(result, { pictures });
    assert.deepEqual(readdirSync(pictures), ['media']);
    assert.deepEqual(readdirSync(path.join(pictures, 'media')), ['a.png']);
    engine.stop();
  });

  test('a pictures folder that is a link is none, and leaves no folder', async () => {
    const outside = freshDir('pandoc-outside');
    writeFileSync(path.join(outside, 'secret.png'), 'secret');
    const { engine } = converter((raw) => ({
      answer: done,
      files: { 'output.md': 'text' },
      links: { [raw.pictures!]: outside },
    }));
    const { dir, input } = job('Away.docx');
    const result = await engine.convert(input, path.join(dir, 'Away.md'));
    assert.deepEqual(result, { pictures: null });
    assert.deepEqual(leftIn(dir), ['Away.docx', 'Away.md']);
    engine.stop();
  });

  test('a file of that name already there is never replaced', async () => {
    const { engine } = converter((raw) => ({
      answer: done,
      files: {
        'output.html': '<p>new</p>',
        [`${raw.pictures}/media/a.png`]: 'png',
      },
    }));
    const { dir, input } = job('Taken.docx');
    const out = path.join(dir, 'Taken.html');
    writeFileSync(out, 'old');
    const refused = await refusal(engine.convert(input, out));
    assert.match(refused.message, /is there already/);
    assert.equal(readFileSync(out, 'utf8'), 'old');
    // Its pictures, put beside it first, went again.
    assert.deepEqual(leftIn(dir), ['Taken.docx', 'Taken.html']);
    engine.stop();
  });

  test('refused before anything starts', async () => {
    const { engine, workers } = converter(() => 'hang');
    const { dir, input } = job('Slides.pptx');
    const cases: [Promise<unknown>, string, RegExp][] = [
      [
        engine.convert(input, path.join(dir, 'Slides.docx')),
        'unsupported',
        /can’t read this kind/,
      ],
      [
        engine.convert(job('A.docx').input, path.join(dir, 'A.pdf')),
        'unsupported',
        /can’t make this kind/,
      ],
      [engine.convert('relative.docx', path.join(dir, 'B.odt')), 'failed', /./],
      [
        engine.convert(path.join(dir, 'missing.docx'), path.join(dir, 'C.odt')),
        'unreadable',
        /couldn’t be read/,
      ],
    ];
    for (const [promise, code, words] of cases) {
      const refused = await refusal(promise);
      assert.equal(refused.code, code);
      assert.match(refused.message, words);
    }
    assert.equal(workers.started.length, 0);
  });

  test('an empty file: said so, by its name, not as damaged', async () => {
    const { engine, workers } = converter(() => 'hang');
    for (const name of ['Empty.docx', 'Empty.txt']) {
      const { dir, input } = job(name, '');
      const refused = await refusal(
        engine.convert(input, path.join(dir, 'Out.odt')),
      );
      assert.equal(refused.code, 'empty');
      assert.equal(
        refused.message,
        `${name} is empty, so there’s nothing to convert.`,
      );
      assert.ok(!refused.message.includes(dir));
      assert.deepEqual(leftIn(dir), [name]);
    }
    assert.equal(workers.started.length, 0);
  });

  test('not downloaded: said so, and where to get it', async () => {
    const { engine, workers } = converter(() => 'hang', { installed: false });
    assert.equal(engine.available(), false);
    const { dir, input } = job('Report.docx');
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Report.odt')),
    );
    assert.equal(refused.code, 'not-downloaded');
    assert.match(refused.message, /Settings › Engines/);
    assert.equal(workers.started.length, 0);
    assert.deepEqual(leftIn(dir), ['Report.docx']);
  });

  test('the functions tools call go to the converter set', async () => {
    setPandocConverter(null);
    assert.equal(canConvertDocuments(), false);
    const { dir, input } = job('Set.docx');
    const early = await refusal(convertDocument(input, path.join(dir, 'S.md')));
    assert.match(early.message, /isn’t ready yet/);
    const { engine } = converter(() => ({
      answer: done,
      files: { 'output.md': 'text' },
    }));
    setPandocConverter(engine);
    assert.equal(canConvertDocuments(), true);
    await convertDocument(input, path.join(dir, 'S.md'));
    assert.ok(existsSync(path.join(dir, 'S.md')));
    setPandocConverter(null);
    engine.stop();
  });
});

describe('offered for download', () => {
  const pandoc = publishedParts.find(
    (one) => one.id === DOCUMENT_CONVERTER_PART,
  )!;
  const row = downloadPart(pandoc);

  test('as an engine of its own, with no macOS engine beside it', () => {
    const sources: EngineSources = {
      mac: { status: 'checking' } as EngineSources['mac'],
      part: (id) => (id === 'pandoc' ? row : null),
      installed: () => null,
      toolkit: () => null,
    };
    const [offer, ...others] = engineOffers('document', 'Convert', sources);
    assert.equal(others.length, 0);
    assert.equal(offer.id, 'pandoc');
    assert.equal(offer.ready, false);
    assert.equal(offer.download?.bytes, 17_294_326);
    assert.ok(partsEngine('document', 'pandoc'));
  });

  test('its sheet shows its size, maker and licence first', async () => {
    const downloads = new EngineDownloads({
      parts: {
        part: (id) => (id === 'pandoc' ? row : null),
        installed: () => null,
        updateAvailable: () => false,
        state: () => ({ state: 'idle' }),
        busy: () => false,
        space: async () => ({ needed: 1, free: 2 }),
        install: async () => {},
        cancel: () => {},
        remove: async () => {},
      },
      catalog: publishedParts,
      tools: [],
      offers: () => [],
    });
    const sheet = await downloads.sheet('document', 'pandoc');
    assert.equal(
      sheetTitle(sheet.engine),
      'Download Document Converter to convert documents on this Mac',
    );
    assert.equal(sheet.bytes, 17_294_326);
    assert.deepEqual(
      sheet.parts.map((part) => [part.name, part.madeBy, part.licence.name]),
      [['pandoc', 'The pandoc project', 'GPL-3.0-or-later']],
    );
    const family = engineFamilies({
      catalog: publishedParts,
      part: (id) => (id === 'pandoc' ? row : null),
      installed: () => null,
      progress: () => ({
        bytes: 1,
        installed: false,
        busy: false,
        state: { state: 'idle' },
      }),
      tools: () => [],
    }).find((one) => one.id === 'pandoc');
    assert.equal(family?.offered, true);
    assert.deepEqual(family?.engines, [
      {
        id: 'pandoc',
        area: 'document',
        name: 'Document Converter',
        ready: false,
      },
    ]);
  });
});

// The real program, on a Node that can run it, given in
// OFFLANE_PANDOC_WASM (pandoc.wasm from the pandoc-3.14-r1 release).
const realWasm = process.env.OFFLANE_PANDOC_WASM;
const nodeMajor = Number(process.versions.node.split('.')[0]);
const realSkip = !realWasm
  ? 'OFFLANE_PANDOC_WASM isn’t set'
  : nodeMajor < 24
    ? 'Node 22 can’t run pandoc’s WebAssembly'
    : false;

describe('the real document converter', { skip: realSkip }, () => {
  const bytes = realWasm ? readFileSync(realWasm) : Buffer.alloc(0);
  const wasm = { path: realWasm ?? '', sha256: sha(bytes) };

  /** A converter whose worker runs in this process, through the same
   *  check of what main sends. */
  function inProcess(memoryMiB = 2048) {
    const service = new PandocService();
    const engine = new PandocConverter({
      installed: () => ({
        dir: path.dirname(wasm.path),
        files: { 'pandoc.wasm': wasm.sha256 },
      }),
      memoryMiB,
      turns: new Turns(),
      start: () => {
        const listeners: ((raw: unknown) => void)[] = [];
        return {
          postMessage(raw: unknown) {
            if (!isConvertRequest(raw)) return;
            void service.handle(raw).then((answer) => {
              for (const one of listeners) one(answer);
            });
          },
          kill: () => true,
          on(event: string, listener: (raw: never) => void) {
            if (event === 'message') {
              listeners.push(listener as (raw: unknown) => void);
            }
            return this;
          },
        } as PandocWorkerHandle;
      },
    });
    return engine;
  }

  test('a notebook with a picture to Word, then HTML with it beside', async () => {
    const engine = inProcess();
    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        {
          cell_type: 'markdown',
          id: 'a',
          metadata: {},
          source: ['# A Story\n', '\n', 'Some *text*.'],
        },
        {
          cell_type: 'code',
          id: 'b',
          metadata: {},
          execution_count: 1,
          // Python is one of the languages converted without colour.
          source: ['print(1)'],
          outputs: [
            {
              output_type: 'display_data',
              metadata: {},
              data: { 'image/png': PNG },
            },
          ],
        },
      ],
    };
    const { dir, input } = job('Story.ipynb', JSON.stringify(notebook));
    await engine.convert(input, path.join(dir, 'Story.docx'));
    assert.equal(
      readFileSync(path.join(dir, 'Story.docx')).subarray(0, 2).toString(),
      'PK',
    );
    const { pictures } = await engine.convert(
      path.join(dir, 'Story.docx'),
      path.join(dir, 'Story.html'),
    );
    assert.equal(pictures, path.join(dir, 'Story_files'));
    const html = readFileSync(path.join(dir, 'Story.html'), 'utf8');
    assert.match(html, /<title>.*A Story|<h1[^>]*>A Story/);
    const [src] = /src="(Story_files\/[^"]+)"/.exec(html)!.slice(1);
    assert.ok(existsSync(path.join(dir, src)), src);
    await engine.convert(input, path.join(dir, 'Story.txt'));
    assert.match(readFileSync(path.join(dir, 'Story.txt'), 'utf8'), /text/);
    const plain = job('Plain.txt', '# not a heading\n');
    await engine.convert(plain.input, path.join(plain.dir, 'Plain.md'));
    assert.match(
      readFileSync(path.join(plain.dir, 'Plain.md'), 'utf8'),
      /\\# not a heading/,
    );
    assert.deepEqual(leftIn(dir), [
      'Story.docx',
      'Story.html',
      'Story.ipynb',
      'Story.txt',
      'Story_files',
    ]);
  });

  test('a damaged Word document, said plainly', async () => {
    const engine = inProcess();
    const { dir, input } = job('Broken.docx', 'PK\x03\x04 but no more');
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Broken.html')),
    );
    assert.equal(refused.code, 'unreadable');
    assert.deepEqual(leftIn(dir), ['Broken.docx']);
  });

  test('a document too big for the memory allowed', async () => {
    const engine = inProcess(256);
    const words = 'alpha *beta* gamma `delta` epsilon '.repeat(40);
    const { dir, input } = job(
      'Big.md',
      Array.from({ length: 6000 }, (_, at) => `## ${at}\n\n${words}\n`).join(
        '\n',
      ),
    );
    const refused = await refusal(
      engine.convert(input, path.join(dir, 'Big.docx')),
    );
    assert.equal(refused.code, 'too-big');
    assert.deepEqual(leftIn(dir), ['Big.md']);
  });
});
