// Remove PDF Metadata from end to end: what the screen sends, through the
// queue and its handler, to the job that cleans each file and the check
// before it is kept. The job worker is the real one, its code run in this
// process over the real engine; passwords are made up, and reach the
// handler only as tickets.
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
import { after, afterEach, describe, test } from 'node:test';

import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../../src/pdf/pool';
import { pdfSecrets } from '../../../src/pdf/secrets';
import { openPdf } from '../../../src/pdf/worker/engine';
import { foundIn } from '../../../src/pdf/worker/metadata';
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { localOwner } from '../../../shared/core/owner';
import type { PdfJob } from '../../../shared/pdf/jobs';
import {
  CHECKED_GONE,
  NOTHING_FOUND,
  NOTHING_TO_REMOVE,
} from '../../../shared/pdf/metadata';
import { type ToolJob, defaultValues } from '../../../shared/tools';
import handler from '../../../tools/pdf/remove-pdf-metadata/handler';
import { options } from '../../../tools/pdf/remove-pdf-metadata/options';
import * as made from './documents';

const root = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'remove-pdf-metadata-')),
);
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPdfJobs(null));

/** The window the screen is in, as main knows it. */
const page = localOwner(42);

/** A worker whose code runs in this process, with every message copied as
 *  it would be between processes. */
function inProcess(): WorkerHandle {
  const events = new EventEmitter();
  const take = serveJob((message) =>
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

/** The real job runner, in this process; the jobs run are kept, with the
 *  passwords beside each. */
function useWorker() {
  const runner = new PdfJobs({ fork: inProcess });
  const ran: { job: PdfJob; open?: string[] }[] = [];
  setPdfJobs({
    run: (job, jobOptions) => {
      ran.push({ job, ...jobOptions.secrets });
      return runner.run(job, jobOptions);
    },
  });
  return ran;
}

let places = 0;
/** Files saved under their names, and an empty folder to save in. */
function setup(files: Record<string, Uint8Array>) {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const inputs = Object.entries(files).map(([name, bytes]) => {
    const input = path.join(at, name);
    writeFileSync(input, bytes);
    return input;
  });
  return { save, inputs };
}

/** A ticket for the passwords that open `files`, claimed for a run. */
function filesTicket(files: { path: string; password: string }[]) {
  const ticket = pdfSecrets().ticketForFiles(page, files);
  assert.ok(pdfSecrets().claim(page, ticket));
  return ticket;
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
    handlers: new Map([['remove-pdf-metadata', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const jobs = queue.run('remove-pdf-metadata', {
    files: inputs,
    links: [],
    values: { ...defaultValues(options), ...values },
  });
  // Taken together: one run is one job.
  assert.equal(jobs.length, 1);
  return ended(queue, jobs[0].id);
}

/** What a saved file holds. */
async function holds(file: string, password = '') {
  const document = await openPdf(readFileSync(file));
  try {
    if (password) document.authenticatePassword(password);
    return await foundIn(document.asPDF()!);
  } finally {
    document.destroy();
  }
}

describe('Remove PDF Metadata', () => {
  test('saves a clean copy beside the original, named after it', async () => {
    useWorker();
    const { save, inputs } = setup({ 'Plan.pdf': await made.withMetadata() });
    const before = readFileSync(inputs[0]);
    const job = await runTool(inputs, save);
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, CHECKED_GONE);
    assert.deepEqual(readdirSync(save), ['Plan-clean.pdf']);
    assert.deepEqual(
      await holds(path.join(save, 'Plan-clean.pdf')),
      NOTHING_FOUND,
    );
    assert.deepEqual(readFileSync(inputs[0]), before);
  });

  test('keeps what isn’t ticked, and takes the name typed', async () => {
    const ran = useWorker();
    const { save, inputs } = setup({ 'Plan.pdf': await made.withMetadata() });
    const job = await runTool(inputs, save, {
      author: false,
      comments: false,
      name: '  For Sam ',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(save), ['For Sam.pdf']);
    const found = await holds(path.join(save, 'For Sam.pdf'));
    assert.deepEqual(found.author, [
      made.metadataPlaces.author,
      made.metadataPlaces.commentAuthor,
    ]);
    assert.equal(found.comments, 1);
    assert.deepEqual(found.title, []);
    assert.equal(ran[0].job.kind, 'remove-metadata');
  });

  test('a locked file is opened with its own password, given beside the job', async () => {
    const ran = useWorker();
    const { PDFDocument } = await (
      await import('../../../src/pdf/worker/engine')
    ).loadEngine();
    const locked = new PDFDocument(await made.withMetadata())
      .saveToBuffer({
        encrypt: 'aes-256',
        'user-password': 'river-stone',
        'owner-password': 'river-stone',
      })
      .asUint8Array()
      .slice();
    const { save, inputs } = setup({ 'Locked.pdf': locked });
    const job = await runTool(inputs, save, {
      password: filesTicket([{ path: inputs[0], password: 'river-stone' }]),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(ran[0].open, ['river-stone']);
    assert.ok(!JSON.stringify(ran[0].job).includes('river'));
    assert.ok(!JSON.stringify(job).includes('river'));
    assert.deepEqual(
      await holds(path.join(save, 'Locked-clean.pdf'), 'river-stone'),
      NOTHING_FOUND,
    );
  });

  test('several files: those it can do are done, the rest are named', async () => {
    useWorker();
    const { save, inputs } = setup({
      'One.pdf': await made.withMetadata(),
      'Plain.pdf': await made.text(1),
      'Two.pdf': await made.withMetadata(),
    });
    const job = await runTool(inputs, save, { name: 'Ignored' });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(save).sort(), [
      'One-clean.pdf',
      'Two-clean.pdf',
    ]);
    assert.equal(
      job.note,
      `${CHECKED_GONE} Plain.pdf wasn’t cleaned. ${NOTHING_TO_REMOVE}`,
    );
  });

  test('one file with nothing to remove fails, in plain words', async () => {
    useWorker();
    const { save, inputs } = setup({ 'Plain.pdf': await made.text(1) });
    const job = await runTool(inputs, save);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, NOTHING_TO_REMOVE);
    assert.deepEqual(readdirSync(save), []);
  });
});
