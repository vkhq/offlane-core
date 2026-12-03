// PDF to Images from end to end: what is chosen on its page, through the
// queue, the reader that counts the pages and the job that draws them. The
// reader and the job worker are the real ones, their code run in this
// process over the real engine.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import {
  PAGES_LOCKED,
  PAGES_UNREADABLE,
  PAGES_WRONG_PASSWORD,
  pdfPages,
} from '../../../src/pdf/facts';
import type { ReaderAsk } from '../../../src/pdf/messages';
import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../../src/pdf/pool';
import { PdfReader, setPdfReader } from '../../../src/pdf/reader';
import { serveJob, serveReader } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import type { PdfJob } from '../../../shared/pdf/jobs';
import {
  type ToolJob,
  onlyTickets,
  summarizeOptions,
  withoutSecrets,
} from '../../../shared/tools';
import {
  NO_PAGES,
  choosePages,
  dpiOf,
  formatOf,
  oneSuffix,
} from '../../../tools/pdf/pdf-to-images/choices';
import handler from '../../../tools/pdf/pdf-to-images/handler';
import { options } from '../../../tools/pdf/pdf-to-images/options';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-to-images-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  setPdfJobs(null);
  setPdfReader(null);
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

/** The real reader and job runner, in this process; the jobs run are kept. */
function useWorkers() {
  const reader = new PdfReader({
    fork: () => inProcess((send) => serveReader(send, () => 1)),
  });
  setPdfReader(reader);
  const jobs: PdfJob[] = [];
  const runner = new PdfJobs({ fork: () => inProcess(serveJob) });
  setPdfJobs({
    run: (job, jobOptions) => {
      jobs.push(job);
      return runner.run(job, jobOptions);
    },
  });
  return { reader, jobs };
}

let places = 0;
/** `bytes` saved as Lease.pdf, and an empty folder to save in. */
function setup(bytes: Uint8Array, name = 'Lease.pdf') {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, name);
  writeFileSync(input, bytes);
  return { save, input };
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

/** Runs the tool on `input` with `values`, saving in `save`. */
async function runTool(
  input: string,
  save: string,
  values: Record<string, unknown> = {},
) {
  const queue = new ToolQueue({
    handlers: new Map([['pdf-to-images', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const [job] = queue.run('pdf-to-images', {
    files: [input],
    links: [],
    values,
  });
  return ended(queue, job.id);
}

/** What is in a folder, sorted. */
const listed = (dir: string) => readdirSync(dir).sort();

describe('choices on the page', () => {
  test('are the format and resolution a job is given', () => {
    assert.equal(formatOf('PNG'), 'png');
    assert.equal(formatOf('JPEG'), 'jpeg');
    assert.equal(formatOf('WebP'), 'webp');
    assert.equal(formatOf('GIF'), null);
    assert.equal(formatOf('toString'), null);
    assert.equal(dpiOf('72 dpi'), 72);
    assert.equal(dpiOf('300 dpi'), 300);
    assert.equal(dpiOf('9000 dpi'), null);
    assert.equal(dpiOf('constructor'), null);
  });

  test('every value offered is one a job takes', () => {
    const format = options.format;
    const resolution = options.resolution;
    assert.equal(format.kind, 'select');
    assert.equal(resolution.kind, 'select');
    for (const name of format.options) assert.ok(formatOf(name), name);
    for (const name of resolution.options) assert.ok(dpiOf(name), name);
  });

  test('no pages typed means every page', () => {
    assert.deepEqual(choosePages('', 3), { ok: true, pages: [0, 1, 2] });
    assert.deepEqual(choosePages('  ', 2), { ok: true, pages: [0, 1] });
    assert.deepEqual(choosePages('', 0), { ok: false, message: NO_PAGES });
  });

  test('pages typed are read by their labels first, in order', () => {
    assert.deepEqual(choosePages('8, 2-3', 12), { ok: true, pages: [1, 2, 7] });
    assert.deepEqual(choosePages('last', 12), { ok: true, pages: [11] });
    assert.deepEqual(choosePages('ii, 1', 4, made.labels), {
      ok: true,
      pages: [1, 2],
    });
    assert.deepEqual(choosePages('#1', 4, made.labels), {
      ok: true,
      pages: [0],
    });
  });

  test('pages that can’t be read are said in words', () => {
    const wrong = choosePages('seven', 12);
    assert.equal(wrong.ok, false);
    assert.match(!wrong.ok ? wrong.message : '', /seven/);
    assert.equal(choosePages('20', 12).ok, false);
  });

  test('one picture is named with its page, padded as several would be', () => {
    assert.equal(oneSuffix(2, 12), '-03');
    assert.equal(oneSuffix(2, 9), '-3');
    assert.equal(oneSuffix(0, 1), '');
  });

  test('a password typed is never remembered or summed up', () => {
    const values = {
      format: 'PNG',
      resolution: '150 dpi',
      pages: '2-4',
      password: 'Zanzibar',
    };
    assert.deepEqual(withoutSecrets(options, values), {
      format: 'PNG',
      resolution: '150 dpi',
      pages: '2-4',
    });
    // A run holds a ticket for it, never the password itself.
    assert.equal(onlyTickets(options, values).password, '');
    assert.ok(!summarizeOptions(options, values).includes('Zanzibar'));
  });
});

describe('a PDF’s pages, read before a job', () => {
  test('are counted with their labels, and the file let go of', async () => {
    const { reader } = useWorkers();
    const asked: ReaderAsk[] = [];
    const ask = reader.ask.bind(reader);
    reader.ask = ((one: ReaderAsk, askOptions) => {
      asked.push(one);
      return ask(one, askOptions);
    }) as typeof reader.ask;
    const { input } = setup(await made.labelled());
    assert.deepEqual(await pdfPages(input, ''), {
      count: 4,
      labels: made.labels,
    });
    // It was closed again, under the id it was opened with.
    assert.deepEqual(
      asked.map((one) => one.do),
      ['open', 'close'],
    );
    assert.equal(asked[0].doc, asked[1].doc);
  });

  test('of a locked PDF need its password', async () => {
    useWorkers();
    const password = 'Grüße, “friend”';
    const { input } = setup(await made.locked(password));
    await assert.rejects(pdfPages(input, ''), { message: PAGES_LOCKED });
    await assert.rejects(pdfPages(input, 'nope'), {
      message: PAGES_WRONG_PASSWORD,
    });
    assert.equal((await pdfPages(input, password)).count, 2);
  });

  test('of a file that isn’t a PDF are refused in plain words', async () => {
    useWorkers();
    const { input } = setup(made.notPdf());
    await assert.rejects(pdfPages(input, ''), { message: PAGES_UNREADABLE });
  });
});

describe('PDF to Images', () => {
  test('saves every page in a folder named after the PDF', async () => {
    const { jobs } = useWorkers();
    const { input, save } = setup(await made.text(12));
    const done = await runTool(input, save, {
      format: 'JPEG',
      resolution: '72 dpi',
    });
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Lease']);
    assert.deepEqual(
      listed(path.join(save, 'Lease')),
      Array.from(
        { length: 12 },
        (_, i) => `Lease-${String(i + 1).padStart(2, '0')}.jpg`,
      ),
    );
    assert.equal(jobs.length, 1);
    const [job] = jobs;
    assert.equal(job.kind, 'pictures');
    if (job.kind === 'pictures') {
      assert.equal(job.format, 'jpeg');
      assert.equal(job.dpi, 72);
      assert.equal(job.pages.length, 12);
    }
  });

  test('saves one page beside the others, named with its page', async () => {
    useWorkers();
    const { input, save } = setup(await made.text(12));
    const done = await runTool(input, save, {
      format: 'WebP',
      resolution: '72 dpi',
      pages: '3',
    });
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Lease-03.webp']);
  });

  test('saves the picture of a one-page PDF under the PDF’s name', async () => {
    useWorkers();
    const { input, save } = setup(await made.text(1));
    const done = await runTool(input, save, { resolution: '72 dpi' });
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Lease.png']);
  });

  test('says what is wrong with pages typed, and saves nothing', async () => {
    const { jobs } = useWorkers();
    const { input, save } = setup(await made.text(3));
    const done = await runTool(input, save, { pages: '2, nine' });
    assert.equal(done.status, 'failed');
    assert.match(done.error ?? '', /nine/);
    assert.deepEqual(jobs, []);
    assert.deepEqual(listed(save), []);
  });

  test('says a locked PDF needs its password', async () => {
    const { jobs } = useWorkers();
    const { input, save } = setup(await made.locked('Zanzibar'));
    const done = await runTool(input, save);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, PAGES_LOCKED);
    assert.deepEqual(jobs, []);
  });
});
