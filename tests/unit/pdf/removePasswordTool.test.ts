// Remove Password from end to end: what the screen sends, through the queue
// and its handler, to the job that unlocks each file and the check before
// it is kept. The job worker is the real one, its code run in this process
// over the real engine; passwords are made up, and reach the handler only
// as tickets.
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
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { localOwner } from '../../../shared/core/owner';
import type { PdfJob } from '../../../shared/pdf/jobs';
import {
  CHECKED_NO_LIMITS,
  CHECKED_OPENS,
  NEEDS_OWNER,
  NOT_OWNER,
} from '../../../shared/pdf/unlock';
import {
  type ToolJob,
  defaultValues,
  withoutSecrets,
} from '../../../shared/tools';
import handler from '../../../tools/pdf/remove-password/handler';
import { options } from '../../../tools/pdf/remove-password/options';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'remove-password-')));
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
 *  secrets beside each. */
function useWorker() {
  const runner = new PdfJobs({ fork: inProcess });
  const ran: { job: PdfJob; set?: string; open?: string[] }[] = [];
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

/** A ticket for `password`, claimed for a run as main claims it. */
function ticketFor(password: string) {
  const ticket = pdfSecrets().ticket(page, password);
  assert.ok(pdfSecrets().claim(page, ticket));
  return ticket;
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
  values: Record<string, unknown>,
) {
  const queue = new ToolQueue({
    handlers: new Map([['remove-password', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const jobs = queue.run('remove-password', {
    files: inputs,
    links: [],
    values: { ...defaultValues(options), ...values },
  });
  // Taken together: one run is one job.
  assert.equal(jobs.length, 1);
  return ended(queue, jobs[0].id);
}

/** What `file` is, opened with no password. */
async function opensFreely(file: string) {
  const document = await openPdf(readFileSync(file));
  try {
    return {
      asks: document.needsPassword(),
      pages: document.countPages(),
      print: document.hasPermission('print'),
    };
  } finally {
    document.destroy();
  }
}

describe('Remove Password', () => {
  test('saves a copy beside the original that opens without a password', async () => {
    const ran = useWorker();
    const { save, inputs } = setup({
      'Lease.pdf': await made.locked('maple-river'),
    });
    const before = readFileSync(inputs[0]);
    const job = await runTool(inputs, save, {
      open: filesTicket([{ path: inputs[0], password: 'maple-river' }]),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, CHECKED_OPENS);
    assert.deepEqual(readdirSync(save), ['Lease-unlocked.pdf']);
    assert.deepEqual(await opensFreely(path.join(save, 'Lease-unlocked.pdf')), {
      asks: false,
      pages: 2,
      print: true,
    });
    assert.deepEqual(readFileSync(inputs[0]), before);
    // The job went with its password beside it, never in it.
    assert.equal(ran.length, 1);
    assert.deepEqual(ran[0].open, ['maple-river']);
    assert.ok(!JSON.stringify(ran[0].job).includes('maple'));
    assert.ok(!JSON.stringify(job).includes('maple'));
  });

  test('takes the name typed for one file', async () => {
    useWorker();
    const { save, inputs } = setup({ 'Lease.pdf': await made.locked('pw') });
    const job = await runTool(inputs, save, {
      open: filesTicket([{ path: inputs[0], password: 'pw' }]),
      name: 'For Sam',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(save), ['For Sam.pdf']);
  });

  test('lifts limits with the owner password typed, or with a yes', async () => {
    useWorker();
    const owner = setup({ 'Rules.pdf': await made.limited('the owner') });
    const byOwner = await runTool(owner.inputs, owner.save, {
      owner: ticketFor('the owner'),
    });
    assert.equal(byOwner.status, 'done', byOwner.error ?? '');
    assert.equal(byOwner.note, CHECKED_NO_LIMITS);
    const got = await opensFreely(path.join(owner.save, 'Rules-unlocked.pdf'));
    assert.equal(got.print, true);

    const yes = setup({ 'Rules.pdf': await made.limited('the owner') });
    const byYes = await runTool(yes.inputs, yes.save, { mine: true });
    assert.equal(byYes.status, 'done', byYes.error ?? '');

    const neither = setup({ 'Rules.pdf': await made.limited('the owner') });
    const none = await runTool(neither.inputs, neither.save, {});
    assert.equal(none.status, 'failed');
    assert.equal(none.error, NEEDS_OWNER);
    assert.deepEqual(readdirSync(neither.save), []);
  });

  test('several files with one password: those it opens are done, the rest are named', async () => {
    const ran = useWorker();
    const { save, inputs } = setup({
      'One.pdf': await made.locked('shared'),
      'Two.pdf': await made.limited('someone else'),
      'Three.pdf': await made.locked('shared'),
    });
    const job = await runTool(inputs, save, {
      open: filesTicket([
        { path: inputs[0], password: 'shared' },
        { path: inputs[1], password: '' },
        { path: inputs[2], password: 'shared' },
      ]),
      // Tried as the owner password of the one that only has limits.
      owner: ticketFor('shared'),
      name: 'Ignored',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(save).sort(), [
      'One-unlocked.pdf',
      'Three-unlocked.pdf',
    ]);
    assert.equal(
      job.note,
      `${CHECKED_OPENS} Two.pdf wasn’t unlocked. ${NOT_OWNER}`,
    );
    assert.deepEqual(
      ran.map(({ open }) => open),
      [['shared'], ['shared'], ['shared']],
    );
    assert.deepEqual(pdfSecrets().counts().tickets, 0);
  });

  test('fails, leaving nothing, when no file could be done', async () => {
    useWorker();
    const { save, inputs } = setup({
      'One.pdf': await made.text(1),
      'Two.pdf': await made.locked('own'),
    });
    const job = await runTool(inputs, save, {});
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /no password or limits/);
    assert.deepEqual(readdirSync(save), []);
  });

  test('a password sent in a ticket’s place is never used', async () => {
    const ran = useWorker();
    const { save, inputs } = setup({ 'Lease.pdf': await made.locked('pw') });
    const job = await runTool(inputs, save, { open: 'pw', owner: 'pw' });
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /locked/);
    assert.equal(ran[0]?.open, undefined);
    assert.deepEqual(readdirSync(save), []);
  });

  test('no password is ever remembered', () => {
    const values = {
      open: 'typed',
      owner: 'typed too',
      mine: true,
      name: 'Lease for Sam',
    };
    assert.deepEqual(withoutSecrets(options, values), {
      mine: true,
      name: 'Lease for Sam',
    });
  });
});
