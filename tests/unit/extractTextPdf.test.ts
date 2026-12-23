// SPDX-License-Identifier: GPL-3.0-or-later
// Extract Text on PDFs: a page's own text is used where it has some, and
// only pages with none that aren't blank are drawn and recognized; the
// pictures drawn for that are deleted once read; a locked PDF takes its
// password by a ticket, and one that forbids copying its text is refused.
// The PDF reader and the job worker are the real ones, their code run in
// this process over the real engine; recognition is the fake helper.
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
import {
  type HelperDeps,
  type HelperRun,
  HelperRunner,
} from '../../src/helper/run';
import {
  PAGES_COPY_LIMITED,
  PAGES_LOCKED,
  PAGES_WRONG_PASSWORD,
} from '../../src/pdf/facts';
import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../src/pdf/pool';
import { PdfReader, setPdfReader } from '../../src/pdf/reader';
import { pdfSecrets } from '../../src/pdf/secrets';
import { loadEngine } from '../../src/pdf/worker/engine';
import { serveJob, serveReader } from '../../src/pdf/worker/serve';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { localOwner } from '../../shared/core/owner';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import {
  MAX_TEXT_PIXELS,
  MAX_TEXT_SIDE,
  type PagePicture,
  SCAN_ENLARGE,
  SCAN_LEAST_DPI,
  TEXT_DPI,
  scanScale,
  textPictureName,
  textScale,
} from '../../shared/pdf/forText';
import { type PdfJob, checkJob } from '../../shared/pdf/jobs';
import type { Word } from '../../shared/pdf/text';
import {
  inBatches,
  joinPages,
  isScan,
  pagesToRecognize,
  pdfLines,
  readNote,
  readProgress,
} from '../../shared/text/pdfText';
import { layoutText } from '../../shared/text/layout';
import { type ToolJob, defaultValues } from '../../shared/tools';
import handler, {
  GETTING_READY,
  GETTING_READY_AGAIN_MS,
  GETTING_READY_FIRST,
  GETTING_READY_MS,
  pdfRecognitionProblem,
} from '../../tools/text/extract-text/handler';
import { options } from '../../tools/text/extract-text/options';
import * as made from './pdf/documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'extract-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));

describe('whether a PDF is a scan', () => {
  test('only with no words on any page, and a page to recognize', () => {
    assert.equal(
      isScan([
        { words: 0, blank: false, scanned: true },
        { words: 0, blank: true },
      ]),
      true,
    );
    // A slip with little ink on it is still a scan.
    assert.equal(isScan([{ words: 0, blank: true, scanned: true }]), true);
    assert.equal(
      isScan([
        { words: 0, blank: false, scanned: true },
        { words: 4, blank: false },
      ]),
      false,
    );
    // Blank pages alone have nothing to recognize: no text, but no scan.
    assert.equal(isScan([{ words: 0, blank: true }]), false);
    assert.equal(isScan([]), false);
  });
});

describe('which pages are recognized', () => {
  test('only those with no words that aren’t blank', () => {
    assert.deepEqual(
      pagesToRecognize([
        { words: 12, blank: false },
        { words: 0, blank: false },
        { words: 0, blank: true },
        { words: 3, blank: false },
        { words: 0, blank: false },
      ]),
      [1, 4],
    );
    assert.deepEqual(pagesToRecognize([]), []);
  });

  test('a scanned page with little ink is read, not taken for blank', () => {
    // A slip with one short line on it: under half a percent of ink.
    assert.deepEqual(
      pagesToRecognize([
        { words: 0, blank: true, scanned: true },
        { words: 0, blank: true, scanned: false },
      ]),
      [0],
    );
  });

  test('a few at a time, in order', () => {
    assert.deepEqual(inBatches([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.deepEqual(inBatches([], 8), []);
    // A size that makes no sense is taken as one at a time.
    assert.deepEqual(inBatches([1, 2], 0), [[1], [2]]);
  });
});

describe('a page’s own words as lines', () => {
  const word = (
    text: string,
    line: number,
    box: Word['box'],
    hyphen = false,
  ): Word => ({ text, box, line, block: 0, hyphen });
  /** A box's shares, to a millionth: what a page can tell apart. */
  const rounded = (box: readonly number[]) =>
    box.map((n) => Math.round(n * 1e6) / 1e6);

  test('each line’s words joined, with a box in shares of the page', () => {
    const lines = pdfLines(
      [
        word('Dear', 0, [100, 100, 40, 20]),
        word('Sam,', 0, [150, 100, 50, 20]),
        word('Thank', 1, [100, 130, 60, 20]),
      ],
      500,
      1000,
    );
    assert.deepEqual(
      lines.map((one) => ({ ...one, box: rounded(one.box) })),
      [
        { text: 'Dear Sam,', box: [0.2, 0.1, 0.2, 0.02], confidence: 1 },
        { text: 'Thank', box: [0.2, 0.13, 0.12, 0.02], confidence: 1 },
      ],
    );
  });

  test('a box past the page’s edge is kept on it', () => {
    const [line] = pdfLines([word('Edge', 0, [-50, 990, 600, 40])], 500, 1000);
    assert.deepEqual(rounded(line.box), [0, 0.99, 1, 0.01]);
  });

  test('a word broken by a hyphen is made whole when lines are joined', () => {
    const lines = pdfLines(
      [
        word('beauti-', 0, [100, 100, 80, 20], true),
        word('ful', 1, [100, 124, 30, 20]),
      ],
      500,
      1000,
    );
    assert.equal(
      layoutText(lines, { format: 'Plain Text', keepLineBreaks: false }),
      'beautiful\n',
    );
  });

  test('a page with no size has no lines', () => {
    assert.deepEqual(pdfLines([word('a', 0, [0, 0, 1, 1])], 0, 100), []);
  });
});

describe('what is said', () => {
  test('how the pages were read', () => {
    assert.equal(
      readNote(3, 9),
      'Read 3 pages from their text and recognized 9.',
    );
    assert.equal(
      readNote(1, 1),
      'Read 1 page from their text and recognized 1.',
    );
    assert.equal(readNote(0, 2), 'Recognized the text on 2 pages.');
    assert.equal(readNote(0, 1), 'Recognized the text on 1 page.');
    assert.equal(readNote(5, 0), null);
    assert.equal(
      readNote(0, 1, 1),
      'Recognized the text on 1 page. 1 page couldn’t be drawn to be read, so it was left out.',
    );
  });

  test('pages joined with a blank line, empty ones left out', () => {
    assert.equal(joinPages(['One\n', '', 'Two\n']), 'One\n\nTwo\n');
    assert.equal(joinPages(['', '  ']), '');
  });

  test('progress only goes forward, to 100', () => {
    assert.equal(readProgress(0.5, 0, 0), 50);
    assert.equal(readProgress(1, 0, 0), 100);
    assert.equal(readProgress(1, 4, 0), 10);
    assert.equal(readProgress(1, 4, 2, 0.5), 10 + 90 * (2.5 / 4));
    assert.equal(readProgress(1, 4, 4, 0), 100);
    assert.equal(readProgress(1, 4, 4, 1), 100);
    assert.equal(readProgress(Number.NaN, 4, 0), 0);
  });

  test('a scanned page that can’t be read isn’t the person’s to fix', () => {
    assert.equal(
      pdfRecognitionProblem('unreadable', 'Scan.pdf'),
      'The scanned pages of Scan.pdf couldn’t be read. Try again.',
    );
    assert.match(
      pdfRecognitionProblem('language-missing', 'Scan.pdf'),
      /Choose another under Language/,
    );
  });
});

describe('how pages are drawn to be read', () => {
  test('at 300 dpi, up to an A4 page', () => {
    assert.equal(textScale(612, 792), TEXT_DPI / 72);
    assert.equal(textScale(595, 842), TEXT_DPI / 72);
  });

  test('smaller for a page too large, keeping its shape', () => {
    for (const [width, height] of [
      [14_400, 200],
      [3_000, 3_000],
      // A3, A2, and a picture put into a PDF at 72 dpi, one point a pixel.
      [842, 1_191],
      [1_191, 1_684],
      [1_240, 1_754],
    ]) {
      const scale = textScale(width, height)!;
      assert.ok(scale < TEXT_DPI / 72);
      assert.ok(Math.max(width, height) * scale <= MAX_TEXT_SIDE + 1e-6);
      assert.ok(width * scale * height * scale <= MAX_TEXT_PIXELS + 1);
    }
  });

  /** One picture over the whole of a page `width` by `height` points, of
   *  `dpi` dots an inch. */
  const covering = (width: number, height: number, dpi: number) => [
    {
      box: [0, 0, width, height] as const,
      width: Math.round((width * dpi) / 72),
      height: Math.round((height * dpi) / 72),
    },
  ];

  test('a scan at no more than twice its own resolution', () => {
    // A picture of 1240 by 1754 pixels at 72 dpi, one point a pixel: drawn
    // at 150 dpi, its least, about the size the same picture is drawn at
    // on an A4 page, where it was read.
    assert.equal(
      scanScale(1_240, 1_754, covering(1_240, 1_754, 72)),
      SCAN_LEAST_DPI / 72,
    );
    // That is a little more than an A4 page at 300 dpi, so it is drawn a
    // little smaller still.
    const poster = textScale(1_240, 1_754, covering(1_240, 1_754, 72))!;
    assert.ok(poster < SCAN_LEAST_DPI / 72);
    assert.ok(1_240 * poster * 1_754 * poster <= MAX_TEXT_PIXELS + 1);
    // The same picture on an A4 page, where it was read, is drawn at 300
    // dpi as before: just under twice its own resolution.
    const a4 = covering(595, 842, (1_240 / 595) * 72);
    assert.equal(textScale(595, 842, a4), TEXT_DPI / 72);
    // A letter page scanned at 100 dpi: twice its picture's resolution.
    assert.ok(
      Math.abs(textScale(612, 792, covering(612, 792, 100))! - 200 / 72) < 0.01,
    );
    // A scan as fine as 300 dpi, or finer, is drawn at 300 dpi.
    for (const dpi of [150, 300, 600]) {
      assert.equal(textScale(612, 792, covering(612, 792, dpi)), TEXT_DPI / 72);
    }
    // The least is kept to for the coarsest of scans.
    assert.equal(
      textScale(612, 792, covering(612, 792, 30)),
      SCAN_LEAST_DPI / 72,
    );
  });

  test('a scan’s finest picture counts, however it is turned', () => {
    // Two halves of a page, the bottom one scanned four times as finely.
    const halves: PagePicture[] = [
      { box: [0, 0, 612, 396], width: 612, height: 396 },
      { box: [0, 396, 612, 396], width: 2_448, height: 1_584 },
    ];
    assert.equal(scanScale(612, 792, halves), 4 * SCAN_ENLARGE);
    // A picture turned on its side: its width runs down the page.
    const turned: PagePicture[] = [
      { box: [0, 0, 612, 792], width: 1_100, height: 850 },
    ];
    assert.ok(
      Math.abs(scanScale(612, 792, turned)! - (100 / 72) * SCAN_ENLARGE) < 0.01,
    );
  });

  test('only a page its pictures cover is drawn by them', () => {
    // A small coarse picture on a page of text drawn as shapes: the page
    // decides, at 300 dpi.
    const logo: PagePicture[] = [
      { box: [36, 36, 100, 50], width: 50, height: 25 },
    ];
    assert.equal(scanScale(612, 792, logo), null);
    assert.equal(textScale(612, 792, logo), TEXT_DPI / 72);
    // Pictures that say no size, or have none, are left out.
    for (const odd of [
      { box: [0, 0, 612, 792], width: 0, height: 100 },
      { box: [0, 0, 612, 792], width: Number.NaN, height: 100 },
      { box: [0, 0, 0, 792], width: 100, height: 100 },
      { box: [0, 0, Number.POSITIVE_INFINITY, 792], width: 100, height: 100 },
    ] as PagePicture[]) {
      assert.equal(scanScale(612, 792, [odd]), null);
    }
    // A scan of a large page is still kept within what may be drawn.
    const huge = textScale(5_000, 5_000, covering(5_000, 5_000, 300))!;
    assert.ok(5_000 * huge * 5_000 * huge <= MAX_TEXT_PIXELS + 1);
  });

  test('a page with no size isn’t drawn', () => {
    assert.equal(textScale(0, 100), null);
    assert.equal(textScale(100, Number.NaN), null);
    assert.equal(textScale(-1, 100), null);
  });

  test('each picture named by its page, padded', () => {
    assert.equal(textPictureName(0), 'page-00001.png');
    assert.equal(textPictureName(19_999), 'page-20000.png');
  });

  test('the job takes only pages, of a plain path', () => {
    const good = { kind: 'render-for-text', input: '/a.pdf', pages: [2, 0] };
    assert.deepEqual(checkJob(good), good);
    for (const bad of [
      { ...good, pages: [] },
      { ...good, pages: [1, 1] },
      { ...good, pages: [-1] },
      { ...good, pages: [0.5] },
      { ...good, input: 'a.pdf' },
      { ...good, input: '/a/../b.pdf' },
    ]) {
      assert.equal(checkJob(bad), null, JSON.stringify(bad));
    }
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

/** Two pages of text, a scanned page between them, and a blank page. */
async function mixed(): Promise<Uint8Array> {
  const engine = await loadEngine();
  const words = engine.PDFDocument.openDocument(
    await made.text(2),
    'application/pdf',
  ) as InstanceType<typeof engine.PDFDocument>;
  const scanned = engine.PDFDocument.openDocument(
    await made.scan(1),
    'application/pdf',
  ) as InstanceType<typeof engine.PDFDocument>;
  const empty = engine.PDFDocument.openDocument(
    await made.blankPages(),
    'application/pdf',
  ) as InstanceType<typeof engine.PDFDocument>;
  const pdf = new engine.PDFDocument();
  pdf.graftPage(-1, words, 0);
  pdf.graftPage(-1, scanned, 0);
  pdf.graftPage(-1, words, 1);
  pdf.graftPage(-1, empty, 1);
  const bytes = pdf.saveToBuffer('').asUint8Array().slice();
  for (const doc of [words, scanned, empty, pdf]) doc.destroy();
  return bytes;
}

describe('Extract Text, run on a PDF', () => {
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

  /** Runs Extract Text on `input` with `values`, the fake helper set by
   *  `env`; what it ended as, made, noted, and was asked to recognize. */
  async function extract(
    input: string,
    save: string,
    log: string,
    values: Record<string, unknown> = {},
    env: Record<string, string> = {},
    {
      cancelOnJob = false,
      cancelOnStep = false,
      helper: helperDeps = {},
      recognizedBefore = false,
    }: {
      cancelOnJob?: boolean;
      /** Cancelled as soon as its card says what it waits for. */
      cancelOnStep?: boolean;
      helper?: Partial<HelperDeps>;
      /** The engine has recognized text once already, as on a later run. */
      recognizedBefore?: boolean;
    } = {},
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
      ...helperDeps,
    });
    // The earlier run's answer is made up here, so the fake helper's
    // first request, the slow one, is still this run's.
    let earlier = recognizedBefore;
    const engines = new Engines({
      tools: [{ id: 'extract-text', name: 'Extract Text', area: 'text' }],
      mac: () => mac,
      run: ((command, request, more) =>
        earlier
          ? Promise.resolve({ pages: [] })
          : helper.run(command, request, more)) as HelperRun,
    });
    if (recognizedBefore) {
      await engines.run('text', 'macos', {
        command: 'recognize-text',
        input: { images: [], languages: 'auto' },
      });
      earlier = false;
    }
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
    // Whether it was ever said, while it ran, to take a few minutes.
    let slow = false;
    // The steps it was said to be at, while it ran, in order.
    const steps: string[] = [];
    // How far it was said to be, while it ran, in order.
    const progress: number[] = [];
    setPdfJobs({
      run: (job, jobOptions) => {
        jobs.push(job);
        if (cancelOnJob) queue.cancel(id);
        return runner.run(job, jobOptions);
      },
    });
    try {
      const [job] = queue.run('extract-text', {
        files: [input],
        links: [],
        values: { ...defaultValues(options), ...values },
      });
      id = job.id;
      const ended = await new Promise<ToolJob>((resolve) => {
        const check = () => {
          const now = queue.list().find((one) => one.id === job.id)!;
          if (now.status === 'running' && now.slow) slow = true;
          if (now.step && steps.at(-1) !== now.step) steps.push(now.step);
          if (now.status === 'running' && now.progress !== null) {
            progress.push(now.progress);
          }
          if (cancelOnStep && now.step && now.status === 'running') {
            // Not while the queue is still telling of the step.
            setImmediate(() => queue.cancel(job.id));
          }
          if (now.status !== 'queued' && now.status !== 'running') {
            queue.off('job-updated', check);
            resolve(now);
          }
        };
        queue.on('job-updated', check);
        check();
      });
      let sent: string[][] = [];
      try {
        sent = readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(
            (entry) => JSON.parse(entry.slice(entry.indexOf(' ') + 1)).images,
          );
      } catch {
        // Nothing was recognized.
      }
      return {
        job: ended,
        outputs: queue.outputsOf(job.id),
        jobs,
        sent,
        slow,
        steps,
        progress,
      };
    } finally {
      helper.stop();
    }
  }

  /** Folders of drawn pages this run left in the temporary folder. */
  const leftBehind = (images: string[][]) =>
    images.flat().filter((image) => existsSync(path.dirname(image)));

  test('a PDF of text is read from its text, with nothing recognized', async () => {
    const { input, save, log } = setup(await made.text(3), 'Lease.pdf');
    const { job, outputs, jobs, sent, slow } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    // Quick to read: it is never said to take a few minutes.
    assert.equal(slow, false);
    assert.deepEqual(
      outputs.map((one) => path.basename(one)),
      ['Lease.txt'],
    );
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      'Page 1\n\nPage 2\n\nPage 3\n',
    );
    assert.deepEqual(jobs, []);
    assert.deepEqual(sent, []);
    assert.equal(job.note ?? null, null);
  });

  test('blank pages are neither read nor recognized', async () => {
    const { input, save, log } = setup(await made.blankPages());
    const { job, outputs, sent } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Page 1\n\nPage 3\n');
    assert.deepEqual(sent, []);
  });

  test('scanned pages are drawn, recognized, and the pictures deleted', async () => {
    const { input, save, log } = setup(await made.scan(2));
    const { job, outputs, jobs, sent, slow } = await extract(input, save, log, {
      format: 'Markdown',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    // Said to take a few minutes while its pages were recognized, and no
    // more once it ended.
    assert.equal(slow, true);
    assert.equal(job.slow, undefined);
    assert.equal(path.basename(outputs[0]), 'Scan.md');
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      'Offlane  \non this Mac\n\nOfflane  \non this Mac\n',
    );
    assert.deepEqual(jobs, [{ kind: 'render-for-text', input, pages: [0, 1] }]);
    assert.equal(sent.length, 1);
    assert.deepEqual(
      sent[0].map((image) => path.basename(image)),
      ['page-00001.png', 'page-00002.png'],
    );
    assert.equal(job.note, 'Recognized the text on 2 pages.');
    // Nothing is left of the pictures, nor of their folder.
    assert.deepEqual(leftBehind(sent), []);
    assert.deepEqual(readdirSync(save), ['Scan.md']);
  });

  /** The size of page 0 of `bytes` as it is drawn to be read. */
  async function drawnSize(bytes: Uint8Array) {
    const { input } = setup(bytes);
    const dir = realpathSync(mkdtempSync(path.join(root, 'job-')));
    const runner = new PdfJobs({ fork: () => inProcess(serveJob) });
    const { files } = await runner.run(
      { kind: 'render-for-text', input, pages: [0] },
      { dir, signal: new AbortController().signal },
    );
    assert.deepEqual(files, [path.join(dir, 'page-00001.png')]);
    const { format, width, height } = await sharp(files[0]).metadata();
    assert.equal(format, 'png');
    return { width, height };
  }

  test('the pictures are PNGs of the page at 300 dpi', async () => {
    // An A4 page with no pictures on it.
    const [pageWidth, pageHeight] = made.sizes.a4;
    const { width = 0, height = 0 } = await drawnSize(await made.text(1));
    assert.ok(Math.abs(width - (pageWidth * 300) / 72) <= 1, String(width));
    assert.ok(Math.abs(height - (pageHeight * 300) / 72) <= 1, String(height));
  });

  test('a scanned page is drawn at twice its own resolution', async () => {
    // A letter page scanned at 100 dpi, drawn at 200.
    const { width, height } = await drawnSize(await made.scan(1));
    assert.equal(width, 1700);
    assert.equal(height, 2200);
  });

  test('a large page scanned at 72 dpi is drawn small enough to read', async () => {
    // A picture of 1240 by 1754 pixels, one point a pixel: drawn about as
    // large as the same picture on an A4 page, no more than an A4 page at
    // 300 dpi, not at 300 dpi, where it would be some 35 million pixels.
    const [pageWidth, pageHeight] = made.sizes.poster;
    const { width = 0, height = 0 } = await drawnSize(
      await made.scan(1, made.sizes.poster, 72),
    );
    const scale = textScale(pageWidth, pageHeight, [
      {
        box: [0, 0, pageWidth, pageHeight],
        width: pageWidth,
        height: pageHeight,
      },
    ])!;
    assert.ok(Math.abs(width - pageWidth * scale) <= 1, String(width));
    assert.ok(Math.abs(height - pageHeight * scale) <= 1, String(height));
    assert.ok(width * height <= MAX_TEXT_PIXELS + 2 * (width + height));
    assert.ok(width >= 2_400 && height >= 3_400);
  });

  test('a mixed PDF: its own text where it has some, in page order', async () => {
    const { input, save, log } = setup(await mixed());
    const { job, outputs, jobs, sent } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      'Page 1\n\nOfflane\non this Mac\n\nPage 2\n',
    );
    assert.deepEqual(
      jobs.map((one) => (one.kind === 'render-for-text' ? one.pages : null)),
      [[1]],
    );
    assert.deepEqual(
      sent.map((images) => images.map((image) => path.basename(image))),
      [['page-00002.png']],
    );
    assert.equal(job.note, 'Read 2 pages from their text and recognized 1.');
  });

  test('many scanned pages are drawn and recognized a few at a time', async () => {
    const { input, save, log } = setup(await made.scan(10));
    const { job, jobs, sent } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(
      jobs.map((one) =>
        one.kind === 'render-for-text' ? one.pages.length : 0,
      ),
      [8, 2],
    );
    assert.deepEqual(
      sent.map((images) => images.length),
      [8, 2],
    );
    assert.deepEqual(leftBehind(sent), []);
  });

  test('a scan of 2,000 pages stops being read once past what is kept', async () => {
    const { input, save, log } = setup(await made.longScan(2000));
    // Each page holds 100,000 characters: the most kept is reached on
    // the 20th page, in the third batch of pages, and none after it is
    // drawn or recognized.
    const words = 'word '.repeat(20_000).trim();
    const { job, outputs, jobs, sent } = await extract(
      input,
      save,
      log,
      {},
      {
        FAKE_HELPER_LINES: JSON.stringify([
          { text: words, box: [0.1, 0.1, 0.8, 0.1], confidence: 0.9 },
        ]),
      },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(
      sent.map((images) => images.length),
      [8, 8, 8],
    );
    assert.equal(
      jobs.filter((one) => one.kind === 'render-for-text').length,
      3,
    );
    assert.match(job.note ?? '', /on 20 pages/);
    assert.match(job.note ?? '', /2,000,000 characters|left out/);
    assert.ok(readFileSync(outputs[0], 'utf8').length <= 2_000_000);
    assert.deepEqual(leftBehind(sent), []);
  });

  test('a scanned page with no text found says so, and saves nothing', async () => {
    const { input, save, log } = setup(await made.scan(1));
    const { job, outputs } = await extract(
      input,
      save,
      log,
      {},
      {
        FAKE_HELPER_LINES: '[]',
      },
    );
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'No text was found in Scan.pdf.');
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(save), []);
  });

  test('recognition’s own words are never shown', async () => {
    const { input, save, log } = setup(await made.scan(1));
    const { job } = await extract(
      input,
      save,
      log,
      {},
      { FAKE_HELPER: 'error', FAKE_HELPER_ERROR: 'unreadable' },
    );
    assert.equal(job.status, 'failed');
    assert.equal(
      job.error,
      'The scanned pages of Scan.pdf couldn’t be read. Try again.',
    );
  });

  test('a large page scanned at 72 dpi is read', async () => {
    const { input, save, log } = setup(
      await made.scan(1, made.sizes.poster, 72),
    );
    const { job, outputs, sent } = await extract(input, save, log);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Offlane\non this Mac\n');
    assert.equal(sent.length, 1);
    assert.equal(job.note, 'Recognized the text on 1 page.');
  });

  test('the first recognition may wait for macOS to get ready', async () => {
    // The helper is slow on its first call, as macOS is while it loads
    // its models, longer than any later request may take; it is waited
    // for, and the page is read on the first run.
    const { input, save, log } = setup(
      await made.scan(1, made.sizes.poster, 72),
    );
    const { job, outputs, steps } = await extract(
      input,
      save,
      log,
      {},
      {
        FAKE_HELPER_FIRST_MARK: `${log}.first`,
        // Well past GETTING_READY_MS, with room for a busy machine.
        FAKE_HELPER_FIRST_SLOW_MS: String(GETTING_READY_MS + 2500),
      },
      { helper: { timeoutMs: 300, coldTimeoutMs: 20_000 } },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(readFileSync(outputs[0], 'utf8'), 'Offlane\non this Mac\n');
    // Its card said what it waited for, and that the wait is the first
    // run's, so it didn't look stuck, and the words went as the job ended.
    assert.deepEqual(steps, [GETTING_READY_FIRST]);
    assert.equal(
      GETTING_READY_FIRST,
      'Getting text recognition ready… This takes longer the first time.',
    );
    assert.equal(job.step, undefined);
  });

  test('a later recognition that waits isn’t said to be the first', async () => {
    // The engine has recognized text since the core started: a wait now
    // (macOS has let its models go) is said, but not as the first time.
    const { input, save, log } = setup(
      await made.scan(1, made.sizes.poster, 72),
    );
    const { job, steps } = await extract(
      input,
      save,
      log,
      {},
      {
        FAKE_HELPER_FIRST_MARK: `${log}.first`,
        FAKE_HELPER_FIRST_SLOW_MS: String(GETTING_READY_AGAIN_MS + 2500),
      },
      {
        helper: { timeoutMs: 20_000 },
        recognizedBefore: true,
      },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(steps, [GETTING_READY]);
    assert.equal(job.step, undefined);
  });

  test('a first recognition that has only said it is starting is getting ready', async () => {
    // macOS's helper tells 0 before it reads its first picture, then loads
    // its models: 0 isn't progress moving, so the card still says why it
    // waits.
    const { input, save, log } = setup(
      await made.scan(1, made.sizes.poster, 72),
    );
    const { job, steps } = await extract(
      input,
      save,
      log,
      {},
      {
        FAKE_HELPER_FIRST_MARK: `${log}.first`,
        FAKE_HELPER_FIRST_FRACTION: '0',
        FAKE_HELPER_FIRST_SLOW_MS: String(GETTING_READY_MS + 2500),
      },
      { helper: { timeoutMs: 300, coldTimeoutMs: 20_000 } },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(steps, [GETTING_READY_FIRST]);
    assert.equal(job.step, undefined);
  });

  test('why recognition failed is logged, and never shown', async (t) => {
    const warned = t.mock.method(console, 'warn', () => {});
    const { input, save, log } = setup(
      await made.scan(1, made.sizes.poster, 72),
    );
    const { job, sent } = await extract(
      input,
      save,
      log,
      {},
      { FAKE_HELPER: 'crash' },
    );
    assert.equal(job.status, 'failed');
    // Nothing said the recognizer wasn't ready: it isn't tried again.
    assert.equal(sent.length, 1);
    assert.equal(
      job.error,
      'The text in Scan.pdf couldn’t be read. Try again.',
    );
    const lines = warned.mock.calls.map((call) => call.arguments.join(' '));
    const said = lines.find((line) => line.startsWith('[extract-text]'));
    assert.ok(said, lines.join('\n'));
    // Why, what the helper wrote, and the size of the picture it was given.
    assert.match(said, /\(failed\): The Mac helper stopped unexpectedly\./);
    assert.match(said, /fake helper: something broke/);
    assert.match(said, /Pictures: \d{4}×\d{4}\./);
    // Nothing of it reaches the person.
    assert.doesNotMatch(job.error ?? '', /helper|broke/);
  });

  /** The lines Extract Text logged. */
  const logged = (calls: readonly { arguments: unknown[] }[]) =>
    calls
      .map((call) => call.arguments.join(' '))
      .filter((line) => line.startsWith('[extract-text]'));

  /** Whether each of `told` is at least the one before it. */
  const onlyForward = (told: readonly number[]) =>
    told.every((one, at) => at === 0 || one >= told[at - 1]);

  test('a recognizer that wasn’t ready is tried once more by itself', async (t) => {
    const warned = t.mock.method(console, 'warn', () => {});
    const { input, save, log } = setup(await made.scan(2));
    const { job, outputs, sent, steps, progress } = await extract(
      input,
      save,
      log,
      {},
      {
        FAKE_HELPER_NOT_READY: '[1]',
        // It fails having told of a page read, which the second try starts
        // over from.
        FAKE_HELPER_NOT_READY_FRACTION: '0.5',
      },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(
      readFileSync(outputs[0], 'utf8'),
      'Offlane\non this Mac\n\nOfflane\non this Mac\n',
    );
    // The same pictures, still there for the second try and gone after it.
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual(leftBehind(sent), []);
    assert.deepEqual(steps, [GETTING_READY_FIRST]);
    assert.equal(job.step, undefined);
    assert.ok(onlyForward(progress), progress.join(', '));
    const lines = logged(warned.mock.calls);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /e5rtError/);
    assert.match(lines[0], /It is tried once more\.$/);
  });

  test('one that fails twice fails the run, in the same words as ever', async (t) => {
    const warned = t.mock.method(console, 'warn', () => {});
    const { input, save, log } = setup(await made.scan(1));
    const { job, outputs, sent } = await extract(
      input,
      save,
      log,
      {},
      { FAKE_HELPER_NOT_READY: '[1, 2]' },
    );
    assert.equal(job.status, 'failed');
    assert.equal(
      job.error,
      'The text in Scan.pdf couldn’t be read. Try again.',
    );
    assert.deepEqual(outputs, []);
    assert.equal(sent.length, 2);
    assert.deepEqual(leftBehind(sent), []);
    const lines = logged(warned.mock.calls);
    assert.equal(lines.length, 2);
    assert.match(lines[0], /tried once more/);
    assert.doesNotMatch(lines[1], /tried once more/);
  });

  test('one that fails on later pages reads only those again', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { input, save, log } = setup(await made.scan(10));
    const { job, jobs, sent, steps, progress } = await extract(
      input,
      save,
      log,
      {},
      { FAKE_HELPER_NOT_READY: '[2]' },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, 'Recognized the text on 10 pages.');
    assert.equal(jobs.length, 2);
    assert.deepEqual(
      sent.map((images) => images.length),
      [8, 2, 2],
    );
    assert.deepEqual(sent[2], sent[1]);
    // The engine has read pages already, so this isn't its first wait.
    assert.equal(steps.at(-1), GETTING_READY);
    assert.ok(onlyForward(progress), progress.join(', '));
    assert.deepEqual(leftBehind(sent), []);
  });

  test('cancelled before the second try, it leaves nothing', async (t) => {
    t.mock.method(console, 'warn', () => {});
    const { input, save, log } = setup(await made.scan(1));
    const { job, outputs, sent } = await extract(
      input,
      save,
      log,
      {},
      { FAKE_HELPER_NOT_READY: '[1]' },
      { cancelOnStep: true },
    );
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(outputs, []);
    assert.equal(sent.length, 1);
    assert.deepEqual(readdirSync(save), []);
  });

  test('a locked PDF needs its password, given by a ticket', async () => {
    const password = 'Grüße, “friend”';
    const { input, save, log } = setup(await made.locked(password));
    const without = await extract(input, save, log);
    assert.equal(without.job.status, 'failed');
    assert.equal(without.job.error, PAGES_LOCKED);

    const ticket = (word: string) => {
      const made = pdfSecrets().ticket(localOwner(1), word);
      assert.ok(pdfSecrets().claim(localOwner(1), made));
      return made;
    };
    const wrong = await extract(input, save, log, {
      password: ticket('nope'),
    });
    assert.equal(wrong.job.error, PAGES_WRONG_PASSWORD);

    const right = await extract(input, save, log, {
      password: ticket(password),
    });
    assert.equal(right.job.status, 'done', right.job.error ?? '');
    assert.equal(readFileSync(right.outputs[0], 'utf8'), 'Page 1\n\nPage 2\n');
    // The password is never in what is kept of the run.
    assert.ok(!JSON.stringify(right.job).includes('friend'));
  });

  test('a locked scan passes its password to the pages drawn', async () => {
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
    const { job, sent } = await extract(input, save, log, {
      password: ticket,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(sent.length, 1);
  });

  test('a PDF that forbids copying its text is refused', async () => {
    const { input, save, log } = setup(await made.limited('owner'));
    const { job, outputs } = await extract(input, save, log);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, PAGES_COPY_LIMITED);
    assert.deepEqual(outputs, []);
  });

  test('a file that isn’t a PDF is said so', async () => {
    const { input, save, log } = setup(made.notPdf());
    const { job } = await extract(input, save, log);
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /couldn’t read this PDF/);
  });

  test('cancelled while pages are drawn, it leaves nothing', async () => {
    const { input, save, log } = setup(await made.scan(2));
    const { job, outputs } = await extract(
      input,
      save,
      log,
      {},
      {},
      { cancelOnJob: true },
    );
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(outputs, []);
    assert.deepEqual(readdirSync(save), []);
  });
});
