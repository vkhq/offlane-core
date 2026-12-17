// SPDX-License-Identifier: GPL-3.0-or-later
// Extract Text's searchable copy of a scanned PDF: the text recognized on
// its scanned pages is written into them, unseen, where it was read, so the
// copy's text can be selected and searched on the right pages while every
// page looks exactly as it did. The PDF reader and the job worker are the
// real ones, their code run in this process over the real engine;
// recognition is the fake helper.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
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

import sharp from 'sharp';

import { Engines, setEngines } from '../../src/engines';
import { HelperRunner } from '../../src/helper/run';
import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../src/pdf/pool';
import { PdfReader, setPdfReader } from '../../src/pdf/reader';
import { pdfSecrets } from '../../src/pdf/secrets';
import { type Engine, loadEngine } from '../../src/pdf/worker/engine';
import { CHANGED } from '../../src/pdf/worker/source';
import { serveJob, serveReader } from '../../src/pdf/worker/serve';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { localOwner } from '../../shared/core/owner';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import type { Values } from '../../shared/launcher/launch';
import { type PdfJob, checkJob } from '../../shared/pdf/jobs';
import {
  MAX_SEARCH_CHARS,
  MAX_SEARCH_LINE,
  MAX_SEARCH_LINES,
  type SearchPage,
  checkSearchPages,
  codesHex,
  fitLines,
  letterAdvance,
  letterCodes,
  placeLine,
  searchLetters,
  searchableNote,
  toUnicodeMap,
  utf16Hex,
  visualOrder,
} from '../../shared/pdf/searchable';
import { type ToolJob, defaultValues } from '../../shared/tools';
import handler, { saveAs } from '../../tools/text/extract-text/handler';
import launch from '../../tools/text/extract-text/launch';
import { options } from '../../tools/text/extract-text/options';
import * as made from './pdf/documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'searchable-')));
after(() => rmSync(root, { recursive: true, force: true }));

describe('what a searchable job may be given', () => {
  const line = { text: 'Offlane', box: [0.1, 0.1, 0.5, 0.1] };
  const good = [
    { page: 2, lines: [line] },
    { page: 0, lines: [] },
  ];

  test('pages of lines with boxes in shares of the page', () => {
    assert.deepEqual(checkSearchPages(good, 10), good);
    const job = { kind: 'searchable', input: '/a.pdf', pages: good };
    assert.deepEqual(checkJob(job), job);
  });

  test('anything else is turned away', () => {
    const bad: unknown[] = [
      [],
      [
        { page: 1, lines: [] },
        { page: 1, lines: [] },
      ],
      [{ page: -1, lines: [] }],
      [{ page: 0.5, lines: [] }],
      [{ page: 10, lines: [] }],
      [{ page: 0, lines: 'Offlane' }],
      [{ page: 0, lines: [{ ...line, text: '' }] }],
      [
        {
          page: 0,
          lines: [{ ...line, text: 'x'.repeat(MAX_SEARCH_LINE + 1) }],
        },
      ],
      [{ page: 0, lines: [{ ...line, text: 7 }] }],
      [{ page: 0, lines: [{ ...line, box: [0.1, 0.1, 0.5] }] }],
      [{ page: 0, lines: [{ ...line, box: [0.1, 0.1, 0, 0.1] }] }],
      [{ page: 0, lines: [{ ...line, box: [-0.1, 0.1, 0.5, 0.1] }] }],
      [{ page: 0, lines: [{ ...line, box: [0.6, 0.1, 0.5, 0.1] }] }],
      [{ page: 0, lines: [{ ...line, box: [0.1, 0.1, Number.NaN, 0.1] }] }],
      [{ page: 0, lines: Array(MAX_SEARCH_LINES + 1).fill(line) }],
      'pages',
      null,
    ];
    for (const raw of bad) {
      assert.equal(checkSearchPages(raw, 10), null, JSON.stringify(raw));
    }
    assert.equal(
      checkJob({ kind: 'searchable', input: 'a.pdf', pages: good }),
      null,
    );
  });

  test('no more text than a job may write, in all', () => {
    const long = { text: 'x'.repeat(MAX_SEARCH_LINE), box: line.box };
    const lines = Array(MAX_SEARCH_LINES).fill(long);
    const pages = Math.ceil(
      MAX_SEARCH_CHARS / (MAX_SEARCH_LINE * lines.length),
    );
    const many = Array.from({ length: pages + 1 }, (_, page) => ({
      page,
      lines,
    }));
    assert.equal(checkSearchPages(many, 20_000), null);
  });

  test('only what is checked goes further', () => {
    const [page] = checkSearchPages(
      [{ page: 0, lines: [{ ...line, extra: 1 }], also: 2 }],
      10,
    )!;
    assert.deepEqual(Object.keys(page), ['page', 'lines']);
    assert.deepEqual(Object.keys(page.lines[0]), ['text', 'box']);
  });
});

describe('how the text is written', () => {
  test('letters composed, breaks as spaces, nothing that isn’t text', () => {
    assert.deepEqual(searchLetters('  été\tà\n'), ['é', 't', 'é', ' ', 'à']);
    assert.deepEqual(searchLetters('a\u0000b\u0007\ud800c'), ['a', 'b', 'c']);
    // A letter past the first plane is one letter.
    assert.deepEqual(searchLetters('𝄞!'), ['𝄞', '!']);
    assert.deepEqual(searchLetters(' \n '), []);
  });

  test('each letter numbered once, from 1, in the order met', () => {
    const pages: SearchPage[] = [
      { page: 0, lines: [{ text: 'abba', box: [0, 0, 1, 1] }] },
      { page: 3, lines: [{ text: '漢a', box: [0, 0, 1, 1] }] },
    ];
    const codes = letterCodes(pages);
    assert.deepEqual(
      [...codes],
      [
        ['a', 1],
        ['b', 2],
        ['漢', 3],
      ],
    );
    assert.equal(codesHex(['a', 'b', 'x', '漢'], codes), '000100020003');
  });

  test('the map says which letter each number stands for', () => {
    assert.equal(utf16Hex('A'), '0041');
    assert.equal(utf16Hex('𝄞'), 'D834DD1E');
    const codes = new Map(
      Array.from({ length: 150 }, (_, i) => [
        String.fromCodePoint(0x4e00 + i),
        i + 1,
      ]),
    );
    const map = toUnicodeMap(codes);
    // In blocks of at most 100, as the standard asks.
    assert.match(map, /100 beginbfchar\n<0001> <4E00>\n/);
    assert.match(map, /50 beginbfchar\n<0065> <4E64>\n/);
    assert.match(map, /<0000> <FFFF>/);
    assert.equal(map.match(/endbfchar/g)?.length, 2);
  });

  test('a line fills its box: its height, and stretched to its width', () => {
    // A box a tenth of a letter page down and across, half its width,
    // for 20 letters half an em wide.
    const at = placeLine([0.1, 0.1, 0.5, 0.02], 612, 792, 10)!;
    assert.ok(Math.abs(at.x - 61.2) < 1e-9);
    assert.ok(Math.abs(at.size - 15.84) < 1e-9);
    assert.ok(Math.abs(at.baseline - (79.2 + 0.8 * 15.84)) < 1e-9);
    // 20 letters half an em wide make 10 ems; the box is 306 points.
    assert.ok(Math.abs(at.stretch - (306 / (10 * 15.84)) * 100) < 1e-9);
  });

  test('a line with no letters, or too small to select, isn’t written', () => {
    assert.equal(placeLine([0, 0, 0.5, 0.1], 612, 792, 0), null);
    assert.equal(placeLine([0, 0, 0.5, 0.0001], 612, 792, 4), null);
    assert.equal(placeLine([0, 0, 0.0001, 0.1], 612, 792, 4), null);
    assert.equal(placeLine([0, 0, 0.5, 0.1], 0, 792, 4), null);
  });

  test('a mark takes no room', () => {
    assert.equal(letterAdvance('a'), 0.5);
    assert.equal(letterAdvance('\u0e31'), 0);
    assert.equal(letterAdvance('\u0301'), 0);
  });

  test('letters as they are seen, from left to right', () => {
    const seen = (text: string) => visualOrder([...text]).join('');
    assert.equal(seen('Plain text 42'), 'Plain text 42');
    // A right-to-left line reads from the right; its number keeps its
    // order.
    assert.equal(seen('שלום 123 עולם'), 'םלוע 123 םולש');
    // Right-to-left words inside a left-to-right line are turned round,
    // and the spaces about them stay where they are.
    assert.equal(seen('Say שלום now'), 'Say םולש now');
    // A left-to-right word inside a right-to-left line keeps its order.
    assert.equal(seen('שלום PDF עולם'), 'םלוע PDF םולש');
    // A mark is turned round with its letter.
    assert.equal(seen('\u05e9\u05c1\u05dc'), '\u05dc\u05c1\u05e9');
    assert.deepEqual(visualOrder([]), []);
  });

  test('what is said', () => {
    assert.equal(searchableNote(3, 0, 0), 'Made 3 pages searchable.');
    assert.equal(
      searchableNote(1, 1, 0),
      'Made 1 page searchable. No text was found on 1 other scanned page.',
    );
    assert.equal(
      searchableNote(2, 3, 2),
      'Made 2 pages searchable. No text was found on 3 other scanned pages. 2 pages couldn’t be drawn to be read, so they aren’t searchable.',
    );
    assert.equal(
      searchableNote(4, 0, 0, 2),
      'Made 4 pages searchable. The last 2 pages had more text than one copy can hold, so they aren’t searchable.',
    );
  });

  test('recognized lines are fitted to what a job takes', () => {
    const fitted = fitLines([
      // A hair past the page's right edge: pulled back onto it.
      { text: 'Edge', box: [0.6, 0.1, 0.5, 0.05] },
      // No size, or no text: left out.
      { text: 'Flat', box: [0.1, 0.1, 0.5, 0] },
      { text: '   ', box: [0.1, 0.1, 0.5, 0.05] },
      // Too long: cut at a whole letter, never inside a pair.
      { text: `${'x'.repeat(MAX_SEARCH_LINE - 1)}𝄞`, box: [0, 0, 1, 1] },
    ]);
    assert.deepEqual(fitted[0], { text: 'Edge', box: [0.6, 0.1, 0.4, 0.05] });
    assert.equal(fitted.length, 2);
    assert.equal(fitted[1].text, 'x'.repeat(MAX_SEARCH_LINE - 1));
    // Whatever recognition gives, the job takes it.
    assert.ok(checkSearchPages([{ page: 0, lines: fitted }], 1));
    const many = Array(MAX_SEARCH_LINES + 5).fill({
      text: 'a',
      box: [0, 0, 1, 1],
    });
    assert.equal(fitLines(many).length, MAX_SEARCH_LINES);
  });

  test('a searchable copy is made only of a PDF', () => {
    assert.deepEqual(saveAs('Searchable PDF', true, 'Scan.pdf'), {
      searchable: true,
      text: 'Plain Text',
      note: null,
    });
    assert.deepEqual(saveAs('Searchable PDF', false, 'Page.png'), {
      searchable: false,
      text: 'Plain Text',
      note: 'A searchable copy is made only of a PDF, so the text of Page.png was saved as plain text.',
    });
    assert.equal(saveAs('Markdown', true, 'Scan.pdf').text, 'Markdown');
    assert.equal(saveAs('Plain Text', false, 'a.png').searchable, false);
  });
});

/** A worker whose code runs in this process, with every message copied as
 *  it would be between processes. */
function inProcess(
  serve: (send: (message: unknown) => void) => (raw: unknown) => void,
): WorkerHandle {
  const events = new EventEmitter();
  const take = serve((message) =>
    setImmediate(() => events.emit('message', structuredClone(message))),
  );
  return {
    postMessage: (message) => take(structuredClone(message)),
    kill: () => {
      setImmediate(() => events.emit('exit', 0));
      return true;
    },
    on: events.on.bind(events) as WorkerHandle['on'],
  };
}

type Document = InstanceType<Engine['Document']>;

/** A line of a page's text as the engine reads it, with its box on the
 *  page as seen, as shares of the page from its top left corner. */
interface ReadLine {
  text: string;
  box: [number, number, number, number];
}

/** Each page's lines of text, as the engine reads them. */
async function readLines(
  bytes: Uint8Array,
  password = '',
): Promise<ReadLine[][]> {
  const engine = await loadEngine();
  const doc: Document = engine.Document.openDocument(bytes, 'application/pdf');
  try {
    if (doc.needsPassword()) assert.ok(doc.authenticatePassword(password));
    const pages: ReadLine[][] = [];
    for (let index = 0; index < doc.countPages(); index++) {
      const page = doc.loadPage(index);
      const [x0, y0, x1, y1] = page.getBounds();
      const text = page.toStructuredText('');
      const lines: ReadLine[] = [];
      const json = JSON.parse(text.asJSON()) as {
        blocks: {
          lines?: {
            text: string;
            bbox: { x: number; y: number; w: number; h: number };
          }[];
        }[];
      };
      for (const block of json.blocks) {
        for (const line of block.lines ?? []) {
          const { x, y, w, h } = line.bbox;
          const [width, height] = [x1 - x0, y1 - y0];
          lines.push({
            text: line.text,
            box: [(x - x0) / width, (y - y0) / height, w / width, h / height],
          });
        }
      }
      text.destroy();
      page.destroy();
      pages.push(lines);
    }
    return pages;
  } finally {
    doc.destroy();
  }
}

/** Each page drawn as raw pixels, at 72 dpi. */
async function pixels(bytes: Uint8Array, password = ''): Promise<string[]> {
  const engine = await loadEngine();
  const doc: Document = engine.Document.openDocument(bytes, 'application/pdf');
  try {
    if (doc.needsPassword()) assert.ok(doc.authenticatePassword(password));
    const drawn: string[] = [];
    for (let index = 0; index < doc.countPages(); index++) {
      const page = doc.loadPage(index);
      const pixmap = page.toPixmap(
        engine.Matrix.identity,
        engine.ColorSpace.DeviceRGB,
        false,
        true,
      );
      drawn.push(Buffer.from(pixmap.getPixels()).toString('base64'));
      pixmap.destroy();
      page.destroy();
    }
    return drawn;
  } finally {
    doc.destroy();
  }
}

/** Whether two boxes are the same, as near as a page's text keeps them. */
function near(
  a: readonly number[],
  b: readonly number[],
  slack = 0.01,
): boolean {
  return a.every((value, i) => Math.abs(value - b[i]) <= slack);
}

describe('the searchable job', () => {
  let cases = 0;
  /** Runs a searchable job on `bytes`; the copy's bytes, or what failed. */
  async function searchable(
    bytes: Uint8Array,
    pages: SearchPage[],
    password = '',
  ): Promise<Uint8Array> {
    const at = path.join(root, `job-${cases++}`);
    mkdirSync(path.join(at, 'out'), { recursive: true });
    const input = path.join(at, 'in.pdf');
    writeFileSync(input, bytes);
    const runner = new PdfJobs({ fork: () => inProcess(serveJob) });
    const { files } = await runner.run(
      { kind: 'searchable', input, pages },
      {
        dir: path.join(at, 'out'),
        signal: new AbortController().signal,
        ...(password && { secrets: { open: [password] } }),
      },
    );
    assert.equal(files.length, 1);
    // Only the copy is left in the job's folder.
    assert.deepEqual(readdirSync(path.join(at, 'out')), [
      path.basename(files[0]),
    ]);
    return new Uint8Array(readFileSync(files[0]));
  }

  const box = [0.1, 0.2, 0.5, 0.03] as const;

  test('the words are read back on the right pages, where they were put', async () => {
    const scan = await made.scan(3);
    const copy = await searchable(scan, [
      { page: 0, lines: [{ text: 'First page words', box }] },
      {
        page: 2,
        lines: [
          { text: 'Third page', box },
          { text: 'and a second line', box: [0.1, 0.3, 0.6, 0.03] },
        ],
      },
    ]);
    const read = await readLines(copy);
    assert.deepEqual(
      read.map((lines) => lines.map((line) => line.text)),
      [['First page words'], [], ['Third page', 'and a second line']],
    );
    assert.ok(near(read[0][0].box, box), JSON.stringify(read[0][0].box));
    assert.ok(near(read[2][1].box, [0.1, 0.3, 0.6, 0.03]));
  });

  test('every page looks exactly as it did', async () => {
    const scan = await made.scan(2);
    const copy = await searchable(scan, [
      { page: 1, lines: [{ text: 'Hidden', box }] },
    ]);
    assert.deepEqual(await pixels(copy), await pixels(scan));
  });

  test('text in any script, and letters past the first plane', async () => {
    const words = [
      '日本語のテキスト',
      'مرحبا بالعالم',
      'שלום עולם',
      'สวัสดี',
      'नमस्ते दुनिया',
      'Grüße 𝄞',
    ];
    const copy = await searchable(await made.scan(1), [
      {
        page: 0,
        lines: words.map((text, i) => ({
          text,
          box: [0.1, 0.1 + i * 0.1, 0.5, 0.03] as const,
        })),
      },
    ]);
    const [lines] = await readLines(copy);
    // Read back in the order each was recognized, whichever way it runs.
    assert.deepEqual(
      lines.map((line) => line.text),
      words,
    );
  });

  test('turned and cropped pages: the words land where they were read', async () => {
    for (const bytes of [await made.turned(), await made.cropped()]) {
      const before = await readLines(bytes);
      const pages = before.map((_, page) => ({
        page,
        lines: [{ text: `Found ${page}`, box }],
      }));
      const after = await readLines(await searchable(bytes, pages));
      for (const [page, lines] of after.entries()) {
        const found = lines.find((line) => line.text === `Found ${page}`);
        assert.ok(found, `page ${page}: ${JSON.stringify(lines)}`);
        assert.ok(near(found.box, box), `page ${page}: ${found.box}`);
        // The page's own text is still there, where the crop shows any.
        for (const own of before[page]) {
          assert.ok(lines.some((line) => line.text === own.text));
        }
      }
    }
  });

  test('a locked PDF stays locked, with the same password', async () => {
    const password = 'Grüße, “friend”';
    const copy = await searchable(
      await made.locked(password),
      [{ page: 0, lines: [{ text: 'Behind a lock', box }] }],
      password,
    );
    const engine = await loadEngine();
    const doc = engine.Document.openDocument(copy, 'application/pdf');
    assert.ok(doc.needsPassword());
    doc.destroy();
    const read = await readLines(copy, password);
    assert.ok(read[0].some((line) => line.text === 'Behind a lock'));
  });

  test('a page the file doesn’t have means it changed', async () => {
    await assert.rejects(
      searchable(await made.scan(1), [
        { page: 4, lines: [{ text: 'Gone', box }] },
      ]),
      (error: Error) => error.message === CHANGED,
    );
  });

  test('the copy is small: a font of no letters, and the text', async () => {
    const scan = await made.scan(1);
    const copy = await searchable(scan, [
      { page: 0, lines: [{ text: 'A few words', box }] },
    ]);
    assert.ok(
      copy.length - scan.length < 20_000,
      `${copy.length - scan.length}`,
    );
  });
});

describe('Extract Text, saving a searchable PDF', () => {
  const fake = path.resolve(__dirname, '../fakes/helper.mjs');
  const capabilities: Capabilities = {
    macos: '27.0.1',
    text: { available: true, languages: ['en-US', 'fr-FR'] },
    subject: { available: true },
    speech: { available: false, languages: [], installed: [] },
    translation: { available: false, languages: [] },
    model: { availability: 'unsupported-os', contextSize: null },
  };
  const mac: MacState = { status: 'known', capabilities };

  afterEach(() => {
    setPdfJobs(null);
    setPdfReader(null);
    setEngines(null);
  });

  let places = 0;
  /** `bytes` saved as `name`, in a folder of its own. */
  function setup(bytes: Uint8Array, name = 'Scan.pdf') {
    const at = path.join(root, `case-${places++}`);
    mkdirSync(path.join(at, 'save'), { recursive: true });
    const input = path.join(at, name);
    writeFileSync(input, bytes);
    return { input, save: path.join(at, 'save'), log: path.join(at, 'log') };
  }

  /** Runs Extract Text on `input` as a searchable PDF, the fake helper set
   *  by `env`; what it ended as, made, and the jobs it ran. */
  async function extract(
    input: string,
    save: string,
    log: string,
    values: Record<string, unknown> = {},
    env: Record<string, string> = {},
    { cancelOn }: { cancelOn?: PdfJob['kind'] } = {},
  ) {
    setPdfReader(
      new PdfReader({
        fork: () => inProcess((send) => serveReader(send, () => 1)),
      }),
    );
    const jobs: PdfJob[] = [];
    const runner = new PdfJobs({ fork: () => inProcess(serveJob) });
    const helper = new HelperRunner({
      program: () => ({ file: process.execPath, args: [fake] }),
      env: { FAKE_HELPER_LOG: log, ...env },
    });
    const engines = new Engines({
      tools: [{ id: 'extract-text', name: 'Extract Text', area: 'text' }],
      mac: () => mac,
      run: (command, request, more) => helper.run(command, request, more),
    });
    setEngines(engines);
    const queue = new ToolQueue({
      handlers: new Map([['extract-text', handler as unknown as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
      macChoices: () => ({
        'text-languages': capabilities.text.languages,
        'speech-languages': [],
        'translation-languages': [],
      }),
      engineOffers: (id) => engines.offersFor(id),
    });
    let id = '';
    const progress: number[] = [];
    // Whether it was ever said, while it ran, to take a few minutes.
    let slow = false;
    setPdfJobs({
      run: (job, jobOptions) => {
        jobs.push(job);
        if (job.kind === cancelOn) queue.cancel(id);
        return runner.run(job, jobOptions);
      },
    });
    try {
      const [job] = queue.run('extract-text', {
        files: [input],
        links: [],
        values: {
          ...defaultValues(options),
          format: 'Searchable PDF',
          ...values,
        },
      });
      id = job.id;
      const ended = await new Promise<ToolJob>((resolve) => {
        const check = () => {
          const now = queue.list().find((one) => one.id === job.id)!;
          if (typeof now.progress === 'number') progress.push(now.progress);
          if (now.status === 'running' && now.slow) slow = true;
          if (now.status !== 'queued' && now.status !== 'running') {
            queue.off('job-updated', check);
            resolve(now);
          }
        };
        queue.on('job-updated', check);
        check();
      });
      return {
        job: ended,
        outputs: queue.outputsOf(job.id),
        jobs,
        progress,
        slow,
        ranWith: queue.ranWith(job.id),
      };
    } finally {
      helper.stop();
    }
  }

  test('scanned pages are recognized and their text written into a copy', async () => {
    const { input, save, log } = setup(await made.scan(2));
    const {
      job,
      outputs,
      jobs,
      progress,
      slow,
      ranWith: ran,
    } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    // Said to take a few minutes while its pages were recognized, and no
    // more once it ended.
    assert.equal(slow, true);
    assert.equal(job.slow, undefined);
    assert.deepEqual(
      outputs.map((one) => path.basename(one)),
      ['Scan-searchable.pdf'],
    );
    assert.deepEqual(readdirSync(save), ['Scan-searchable.pdf']);
    assert.equal(job.note, 'Made 2 pages searchable.');
    assert.deepEqual(
      jobs.map((one) => one.kind),
      ['render-for-text', 'searchable'],
    );
    const copy = new Uint8Array(readFileSync(outputs[0]));
    const read = await readLines(copy);
    for (const lines of read) {
      assert.deepEqual(
        lines.map((line) => line.text),
        ['Offlane', 'on this Mac'],
      );
      // Where the fake said it read them.
      assert.ok(near(lines[0].box, [0.1, 0.1, 0.5, 0.1]));
      assert.ok(near(lines[1].box, [0.1, 0.25, 0.6, 0.1]));
    }
    assert.deepEqual(await pixels(copy), await pixels(readFileSync(input)));
    // What it makes goes on to Convert PDF to Word, which needs its text.
    assert.ok(ran);
    assert.equal(ran.toolId, 'extract-text');
    assert.equal(ran.values.format, 'Searchable PDF');
    assert.deepEqual(launch.next?.(ran.values as Values), [
      { toolId: 'convert-pdf', choice: 'word' },
    ]);
    // The person's file is as it was.
    assert.deepEqual(readFileSync(input), Buffer.from(await made.scan(2)));
    // Progress only goes forward.
    for (let i = 1; i < progress.length; i++) {
      assert.ok(progress[i] >= progress[i - 1], JSON.stringify(progress));
    }
  });

  test('the copy’s text is found by Extract Text with nothing recognized', async () => {
    const { input, save, log } = setup(await made.scan(1));
    const first = await extract(input, save, log);
    assert.equal(first.job.status, 'done', first.job.error ?? '');
    const again = setup(readFileSync(first.outputs[0]), 'Again.pdf');
    const { job, outputs, jobs } = await extract(
      again.input,
      again.save,
      again.log,
      { format: 'Plain Text' },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(jobs, []);
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Offlane\non this Mac\n');
  });

  test('pages with their own text are left as they are', async () => {
    const engine = await loadEngine();
    const words = engine.PDFDocument.openDocument(
      await made.text(2),
      'application/pdf',
    ) as InstanceType<typeof engine.PDFDocument>;
    const scanned = engine.PDFDocument.openDocument(
      await made.scan(1),
      'application/pdf',
    ) as InstanceType<typeof engine.PDFDocument>;
    const pdf = new engine.PDFDocument();
    pdf.graftPage(-1, words, 0);
    pdf.graftPage(-1, scanned, 0);
    pdf.graftPage(-1, words, 1);
    const bytes = pdf.saveToBuffer('').asUint8Array().slice();
    for (const doc of [words, scanned, pdf]) doc.destroy();

    const { input, save, log } = setup(bytes);
    const { job, outputs, jobs } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    const searchableJob = jobs.find((one) => one.kind === 'searchable');
    assert.deepEqual(
      searchableJob?.kind === 'searchable' &&
        searchableJob.pages.map((page) => page.page),
      [1],
    );
    const read = await readLines(new Uint8Array(readFileSync(outputs[0])));
    assert.deepEqual(
      read.map((lines) => lines.map((line) => line.text)),
      [['Page 1'], ['Offlane', 'on this Mac'], ['Page 2']],
    );
    assert.equal(job.note, 'Made 1 page searchable.');
  });

  test('a PDF that is all text already is said so, and nothing saved', async () => {
    const { input, save, log } = setup(await made.text(2), 'Lease.pdf');
    const { job, outputs, jobs, slow } = await extract(input, save, log);
    assert.equal(job.status, 'failed');
    assert.equal(slow, false);
    assert.equal(
      job.error,
      'Lease.pdf can already be searched: every page has text of its own.',
    );
    assert.deepEqual(outputs, []);
    assert.deepEqual(jobs, []);
    assert.deepEqual(readdirSync(save), []);
  });

  test('scanned pages with no text found say so, and save nothing', async () => {
    const { input, save, log } = setup(await made.scan(2));
    const { job, outputs, jobs } = await extract(
      input,
      save,
      log,
      {},
      { FAKE_HELPER_LINES: '[]' },
    );
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'No text was found in Scan.pdf.');
    assert.deepEqual(outputs, []);
    assert.ok(!jobs.some((one) => one.kind === 'searchable'));
    assert.deepEqual(readdirSync(save), []);
  });

  test('a locked scan: one password reads, draws and writes it', async () => {
    const engine = await loadEngine();
    const scanned = engine.PDFDocument.openDocument(
      await made.scan(1),
      'application/pdf',
    ) as InstanceType<typeof engine.PDFDocument>;
    const bytes = scanned
      .saveToBuffer({
        encrypt: 'aes-256',
        'user-password': 'Zanzibar',
        'owner-password': 'Zanzibar',
      })
      .asUint8Array()
      .slice();
    scanned.destroy();
    const { input, save, log } = setup(bytes);
    const ticket = pdfSecrets().ticket(localOwner(1), 'Zanzibar');
    assert.ok(pdfSecrets().claim(localOwner(1), ticket));
    const { job, outputs } = await extract(input, save, log, {
      password: ticket,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    const copy = new Uint8Array(readFileSync(outputs[0]));
    const [lines] = await readLines(copy, 'Zanzibar');
    assert.deepEqual(
      lines.map((line) => line.text),
      ['Offlane', 'on this Mac'],
    );
    assert.ok(!JSON.stringify(job).includes('Zanzibar'));
  });

  test('a picture with Searchable PDF chosen saves its text, and says so', async () => {
    const png = await sharp({
      create: { width: 40, height: 30, channels: 3, background: '#fff' },
    })
      .png()
      .toBuffer();
    const { input, save, log } = setup(new Uint8Array(png), 'Page.png');
    const { job, outputs } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(path.basename(outputs[0]), 'Page.txt');
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Offlane\non this Mac\n');
    assert.match(job.note ?? '', /saved as plain text/);
  });

  test('cancelled while the copy is written, it leaves nothing', async () => {
    const { input, save, log } = setup(await made.scan(2));
    const { job, outputs } = await extract(
      input,
      save,
      log,
      {},
      {},
      { cancelOn: 'searchable' },
    );
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(save), []);
    assert.ok(!existsSync(path.join(save, 'Scan-searchable.pdf')));
  });
});
