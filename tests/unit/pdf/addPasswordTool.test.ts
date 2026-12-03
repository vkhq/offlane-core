// Add Password from end to end: what the screen sends, through the queue
// and its handler, to the job that locks each file and the check before it
// is kept. The job worker is the real one, its code run in this process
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
import { TICKET_GONE, pdfSecrets } from '../../../src/pdf/secrets';
import { openPdf } from '../../../src/pdf/worker/engine';
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { localOwner } from '../../../shared/core/owner';
import type { PdfJob } from '../../../shared/pdf/jobs';
import { CHECKED, NO_NEW_PASSWORD } from '../../../shared/pdf/lock';
import {
  type ToolJob,
  defaultValues,
  withoutSecrets,
} from '../../../shared/tools';
import handler from '../../../tools/pdf/add-password/handler';
import { options } from '../../../tools/pdf/add-password/options';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'add-password-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPdfJobs(null));

/** The window the screen is in, as main knows it. */
const page = localOwner(41);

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
    handlers: new Map([['add-password', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const jobs = queue.run('add-password', {
    files: inputs,
    links: [],
    values: { ...defaultValues(options), ...values },
  });
  // Taken together: one run is one job.
  assert.equal(jobs.length, 1);
  return ended(queue, jobs[0].id);
}

/** Whether `file` asks for a password, turns `x` + it away, and opens
 *  with it; and its pages' count. */
async function opensWith(file: string, password: string) {
  const document = await openPdf(readFileSync(file));
  try {
    return {
      asks: document.needsPassword(),
      wrong: document.authenticatePassword(`x${password}`) === 0,
      right: document.authenticatePassword(password) !== 0,
      pages: document.countPages(),
      print: document.hasPermission('print'),
    };
  } finally {
    document.destroy();
  }
}

describe('Add Password', () => {
  test('saves a copy beside the original that asks for the password', async () => {
    const ran = useWorker();
    const { save, inputs } = setup({ 'Lease.pdf': await made.text(3) });
    const before = readFileSync(inputs[0]);
    const job = await runTool(inputs, save, {
      password: ticketFor('maple-river-candle-stone'),
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(job.note, CHECKED);
    assert.deepEqual(readdirSync(save), ['Lease-locked.pdf']);
    assert.deepEqual(
      await opensWith(
        path.join(save, 'Lease-locked.pdf'),
        'maple-river-candle-stone',
      ),
      { asks: true, wrong: true, right: true, pages: 3, print: true },
    );
    assert.deepEqual(readFileSync(inputs[0]), before);
    // The job went with its secrets beside it, never in it.
    assert.equal(ran.length, 1);
    assert.equal(ran[0].set, 'maple-river-candle-stone');
    assert.ok(!JSON.stringify(ran[0].job).includes('maple'));
    assert.ok(!JSON.stringify(job).includes('maple'));
  });

  test('takes the name typed, and the limits chosen', async () => {
    useWorker();
    const { save, inputs } = setup({ 'Lease.pdf': await made.text(1) });
    const job = await runTool(inputs, save, {
      password: ticketFor('pw, with a comma'),
      name: 'For Sam',
      print: false,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(save), ['For Sam.pdf']);
    const got = await opensWith(
      path.join(save, 'For Sam.pdf'),
      'pw, with a comma',
    );
    assert.equal(got.right, true);
    assert.equal(got.print, false);
  });

  test('locks several files with one password, each opened with its own', async () => {
    const ran = useWorker();
    const { save, inputs } = setup({
      'One.pdf': await made.text(1),
      'Two.pdf': await made.locked('two’s own'),
    });
    const job = await runTool(inputs, save, {
      password: ticketFor('shared new'),
      open: filesTicket([
        { path: inputs[0], password: '' },
        { path: inputs[1], password: 'two’s own' },
      ]),
      // One name can't be two files'.
      name: 'Ignored',
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(save).sort(), [
      'One-locked.pdf',
      'Two-locked.pdf',
    ]);
    for (const file of ['One-locked.pdf', 'Two-locked.pdf']) {
      const got = await opensWith(path.join(save, file), 'shared new');
      assert.equal(got.right, true, file);
    }
    assert.deepEqual(
      ran.map(({ set, open }) => ({ set, open })),
      [
        { set: 'shared new', open: undefined },
        { set: 'shared new', open: ['two’s own'] },
      ],
    );
    assert.deepEqual(pdfSecrets().counts().tickets, 0);
  });

  test('needs a new password, and a ticket that is still good', async () => {
    useWorker();
    const { save, inputs } = setup({ 'Lease.pdf': await made.text(1) });
    const none = await runTool(inputs, save, {});
    assert.equal(none.status, 'failed');
    assert.equal(none.error, NO_NEW_PASSWORD);
    // A password sent in a ticket's place is emptied before the handler.
    const typed = await runTool(inputs, save, { password: 'typed itself' });
    assert.equal(typed.status, 'failed');
    assert.equal(typed.error, NO_NEW_PASSWORD);
    // A ticket already used is worth nothing.
    const ticket = ticketFor('once');
    assert.equal(pdfSecrets().take(ticket), 'once');
    const used = await runTool(inputs, save, { password: ticket });
    assert.equal(used.status, 'failed');
    assert.equal(used.error, TICKET_GONE);
    assert.deepEqual(readdirSync(save), []);
  });

  test('a locked file without its password leaves nothing', async () => {
    useWorker();
    const { save, inputs } = setup({ 'Lease.pdf': await made.locked('own') });
    const job = await runTool(inputs, save, {
      password: ticketFor('new'),
    });
    assert.equal(job.status, 'failed');
    assert.match(job.error ?? '', /locked/);
    assert.deepEqual(readdirSync(save), []);
  });

  test('neither password is ever remembered', () => {
    const values = {
      password: 'typed',
      open: 'typed too',
      print: true,
      copy: false,
      edit: true,
      name: 'Lease for Sam',
    };
    assert.deepEqual(withoutSecrets(options, values), {
      print: true,
      copy: false,
      edit: true,
      name: 'Lease for Sam',
    });
  });
});
