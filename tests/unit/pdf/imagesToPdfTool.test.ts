// Images to PDF from end to end: what is chosen on its page, through the
// queue, the image worker for kinds the PDF job doesn't take, and the job
// that lays the pictures on sheets. The workers are the real ones, their
// code run in this process over the real engine and sharp.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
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
import { after, afterEach, before, describe, test } from 'node:test';

import sharp from 'sharp';

import type { OsImage } from '../../../src/images/os-image';
import { setImageRunner } from '../../../src/images/pool';
import { processImage } from '../../../src/images/work';
import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../../src/pdf/pool';
import { loadEngine } from '../../../src/pdf/worker/engine';
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import type { PdfJob } from '../../../shared/pdf/jobs';
import {
  TURNS_UNREADABLE,
  facingOf,
  marginOf,
  paperOf,
  writeTurns,
} from '../../../shared/pdf/sheets';
import { type ToolJob, summarizeOptions } from '../../../shared/tools';
import handler from '../../../tools/pdf/images-to-pdf/handler';
import { options } from '../../../tools/pdf/images-to-pdf/options';
import { dngLike, tiff } from '../../fixtures/tiff';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'images-to-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  setPdfJobs(null);
  setImageRunner(null);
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

/** No HEIC here: the operating system's codecs are a Mac's. */
const noOs: OsImage = {
  available: () => false,
  decode: () => Promise.reject(new Error('No sips here.')),
  decodeRaw: () => Promise.reject(new Error('No sips here.')),
  encodeHeic: () => Promise.reject(new Error('No sips here.')),
};

/** sips for camera RAW files only: it decodes any to a 64 × 48 TIFF. */
const rawOs: OsImage = {
  ...noOs,
  available: () => true,
  decodeRaw: async (_input, output) =>
    writeFileSync(
      output,
      tiff({ picture: { width: 64, height: 48 }, fields: [] }),
    ),
};

/** The real job runner and image worker, in this process; the PDF jobs run
 *  and the pictures made over are kept. */
function useWorkers(os: OsImage = noOs, note?: string) {
  const jobs: PdfJob[] = [];
  const converted: string[] = [];
  const runner = new PdfJobs({ fork: () => inProcess(serveJob) });
  setPdfJobs({
    run: (job, jobOptions) => {
      jobs.push(structuredClone(job));
      return runner.run(job, jobOptions);
    },
  });
  setImageRunner({
    run: async (job, { signal }) => {
      converted.push(job.input);
      const result = await processImage(job, { os, signal });
      // The worker saying how it made the picture, as it does of a RAW
      // file LibRaw made.
      return note ? { ...result, note } : result;
    },
  });
  return { jobs, converted };
}

let places = 0;
/** Pictures saved in a folder of their own, and an empty folder to save
 *  in. */
function setup(files: [name: string, bytes: Uint8Array][]) {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const inputs = files.map(([name, bytes]) => {
    const input = path.join(at, name);
    writeFileSync(input, bytes);
    return input;
  });
  return { save, inputs };
}

/** The job's end, however it ends. */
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

/** Runs the tool on `inputs` with `values`, saving in `save`. */
async function runTool(
  inputs: string[],
  save: string,
  values: Record<string, unknown> = {},
) {
  const queue = new ToolQueue({
    handlers: new Map([['images-to-pdf', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const started = queue.run('images-to-pdf', {
    files: inputs,
    links: [],
    values,
  });
  // Its pictures go together in one job.
  assert.equal(started.length, 1);
  return ended(queue, started[0].id);
}

/** What is in a folder, sorted. */
const listed = (dir: string) => readdirSync(dir).sort();

/** How many pages a PDF has, and each one's size. */
async function sizes(file: string) {
  const engine = await loadEngine();
  const document = engine.Document.openDocument(
    readFileSync(file),
    'application/pdf',
  );
  const found = Array.from({ length: document.countPages() }, (_, index) => {
    const page = document.loadPage(index);
    const [x0, y0, x1, y1] = page.getBounds();
    page.destroy();
    return [Math.round(x1 - x0), Math.round(y1 - y0)];
  });
  document.destroy();
  return found;
}

const colour = (width: number, height: number, r: number) =>
  sharp({
    create: { width, height, channels: 3, background: { r, g: 80, b: 80 } },
  });

let jpeg = Buffer.alloc(0);
let png = Buffer.alloc(0);
let webp = Buffer.alloc(0);
before(async () => {
  jpeg = await colour(200, 100, 200).jpeg().toBuffer();
  png = await colour(100, 300, 40).png().toBuffer();
  webp = await colour(120, 60, 120).webp().toBuffer();
});

describe('choices on the page', () => {
  test('every value offered is one a job takes', () => {
    const { pageSize, margins, orientation } = options;
    assert.equal(pageSize.kind, 'select');
    assert.equal(margins.kind, 'select');
    assert.equal(orientation.kind, 'select');
    assert.ok(
      pageSize.kind === 'select' &&
        margins.kind === 'select' &&
        orientation.kind === 'select',
    );
    for (const name of pageSize.options) assert.ok(paperOf(name), name);
    for (const name of margins.options) assert.ok(marginOf(name), name);
    for (const name of orientation.options) assert.ok(facingOf(name), name);
  });

  test('the turns are never summed up', () => {
    const summary = summarizeOptions(options, {
      pageSize: 'A4',
      orientation: 'Automatic',
      margins: 'Small',
      each: false,
      name: '',
      turns: writeTurns([90]),
    });
    assert.ok(!summary.join(' ').includes('90'), summary.join(', '));
  });
});

describe('a run', () => {
  test('makes one PDF of them all, in order, turned, named after the first', async () => {
    const { jobs, converted } = useWorkers();
    const { save, inputs } = setup([
      ['Receipt.jpg', jpeg],
      ['Chart.png', png],
      ['Sticker.webp', webp],
    ]);
    const job = await runTool(inputs, save, {
      pageSize: 'Fit Picture',
      margins: 'None',
      orientation: 'Automatic',
      turns: writeTurns([90, 0, 0]),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Receipt.pdf']);
    assert.deepEqual(await sizes(path.join(save, 'Receipt.pdf')), [
      [100, 200],
      [100, 300],
      [120, 60],
    ]);
    // Only the WebP went through the image worker first; the JPEG and the
    // PNG went to the PDF job as they were.
    assert.deepEqual(converted, [inputs[2]]);
    assert.equal(jobs.length, 1);
    const [made] = jobs;
    assert.ok(made.kind === 'from-pictures');
    assert.deepEqual(made.inputs.slice(0, 2), inputs.slice(0, 2));
    assert.notEqual(made.inputs[2], inputs[2]);
    assert.equal(path.extname(made.inputs[2]), '.png');
    assert.deepEqual(made.sheets, {
      paper: 'fit',
      margin: 'none',
      orientation: 'auto',
      turns: [90, 0, 0],
    });
    // The picture made over is gone with its folder.
    assert.deepEqual(readdirSync(path.dirname(inputs[0])).sort(), [
      'Chart.png',
      'Receipt.jpg',
      'Sticker.webp',
      'save',
    ]);
  });

  test('puts a camera RAW file in as a JPEG at its full size, never its preview', async () => {
    const { jobs, converted } = useWorkers(rawOs);
    // A DNG named as a TIFF, whose first picture is an 8 × 6 preview.
    const { save, inputs } = setup([['Proof.tif', dngLike()]]);
    const job = await runTool(inputs, save, {
      pageSize: 'Fit Picture',
      margins: 'None',
      orientation: 'Automatic',
      turns: writeTurns([0]),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(converted, inputs);
    const [made] = jobs;
    assert.ok(made.kind === 'from-pictures');
    assert.equal(path.extname(made.inputs[0]), '.jpg');
    assert.deepEqual(await sizes(path.join(save, 'Proof.pdf')), [[64, 48]]);
  });

  test('how the worker made a picture is said once with the PDF', async () => {
    const said =
      'Made with LibRaw, as macOS can’t open this camera’s files yet.';
    useWorkers(rawOs, said);
    const { save, inputs } = setup([
      ['One.dng', dngLike()],
      ['Two.dng', dngLike()],
    ]);
    const job = await runTool(inputs, save, {
      pageSize: 'Fit Picture',
      margins: 'None',
      orientation: 'Automatic',
      turns: writeTurns([0, 0]),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.ok(job.note?.startsWith(said), String(job.note));
    assert.equal(job.note?.split(said).length, 2);
  });

  test('is named as the person typed, on the paper chosen', async () => {
    useWorkers();
    const { save, inputs } = setup([
      ['IMG_0001.jpg', jpeg],
      ['IMG_0002.png', png],
    ]);
    const job = await runTool(inputs, save, {
      pageSize: 'Letter',
      margins: 'Large',
      orientation: 'Portrait',
      name: 'Trip/Receipts.pdf',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['Trip-Receipts.pdf']);
    assert.deepEqual(await sizes(path.join(save, 'Trip-Receipts.pdf')), [
      [612, 792],
      [612, 792],
    ]);
  });

  test('with One PDF per Picture makes one each, named after it', async () => {
    const { jobs } = useWorkers();
    const { save, inputs } = setup([
      ['One.jpg', jpeg],
      ['Two.png', png],
      ['Three.webp', webp],
    ]);
    const told: (number | null)[] = [];
    const queue = new ToolQueue({
      handlers: new Map([['images-to-pdf', handler as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
    });
    queue.on('job-updated', (job: ToolJob) => told.push(job.progress));
    const [started] = queue.run('images-to-pdf', {
      files: inputs,
      links: [],
      values: {
        each: true,
        name: 'Ignored',
        turns: writeTurns([0, 180, 270]),
      },
    });
    const job = await ended(queue, started.id);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(listed(save), ['One.pdf', 'Three.pdf', 'Two.pdf']);
    assert.deepEqual(await sizes(path.join(save, 'Three.pdf')), [[60, 120]]);
    assert.equal(job.outputs.length, 3);
    assert.deepEqual(
      jobs.map((each) => each.kind === 'from-pictures' && each.sheets.turns),
      [[0], [180], [270]],
    );
    // Progress only goes up across them all, never back to the start for
    // the next picture's PDF.
    const numbers = told.filter((value): value is number => value !== null);
    assert.deepEqual(
      numbers,
      [...numbers].sort((a, b) => a - b),
    );
  });

  test('turns that don’t fit the pictures are refused', async () => {
    const { jobs } = useWorkers();
    const { save, inputs } = setup([
      ['One.jpg', jpeg],
      ['Two.jpg', jpeg],
    ]);
    for (const turns of [writeTurns([90]), '[0, 45]', 'nonsense']) {
      const job = await runTool(inputs, save, { turns });
      assert.equal(job.status, 'failed');
      assert.equal(job.error, TURNS_UNREADABLE);
    }
    assert.equal(jobs.length, 0);
    assert.deepEqual(listed(save), []);
  });

  test('a file that isn’t a picture is named, and nothing is made', async () => {
    const { jobs } = useWorkers();
    const { save, inputs } = setup([
      ['One.jpg', jpeg],
      ['Notes.png', new TextEncoder().encode('Only words.')],
    ]);
    const job = await runTool(inputs, save);
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /“Notes\.png” isn’t a picture/);
    assert.equal(jobs.length, 0);
    assert.deepEqual(listed(save), []);
  });

  test('a picture the image worker can’t read fails, leaving nothing', async () => {
    useWorkers();
    const heic = Buffer.concat([
      Buffer.from([0, 0, 0, 24]),
      Buffer.from('ftypheic\0\0\0\0mif1heic'),
    ]);
    const { save, inputs } = setup([
      ['One.jpg', jpeg],
      ['Photo.heic', heic],
    ]);
    const job = await runTool(inputs, save);
    assert.equal(job.status, 'failed');
    assert.ok(job.error);
    assert.ok(!job.error.includes(root), job.error);
    assert.deepEqual(listed(save), []);
    assert.deepEqual(readdirSync(path.dirname(inputs[0])).sort(), [
      'One.jpg',
      'Photo.heic',
      'save',
    ]);
  });
});
