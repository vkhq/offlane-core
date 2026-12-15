import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  ASK_KINDS,
  type ReaderAsk,
  type ToJob,
} from '../../../src/pdf/messages';
import { PdfJobs, type WorkerHandle } from '../../../src/pdf/pool';
import { PdfReader } from '../../../src/pdf/reader';
import {
  FAILED,
  NOT_BUILT,
  WorkFailure,
  failureWords,
} from '../../../src/pdf/worker/context';
import { NOT_OPEN } from '../../../src/pdf/worker/open';
import { GONE } from '../../../src/pdf/worker/pages';
import { serveJob, serveReader } from '../../../src/pdf/worker/serve';
import { JOB_KINDS, type PdfJob } from '../../../shared/pdf/jobs';
import { tick } from './fakeWorker';

const doc = 'doc_aaaaaaaaaaaaaaaa';
const dir = '/tmp/pdf-job';

/** One job of each kind, in the order the kinds are listed. */
const jobs: PdfJob[] = [
  {
    kind: 'pages',
    inputs: ['/a.pdf'],
    plan: { v: 1, parts: [{ name: 'a', pages: [['p', 0, 0, 0]] }] },
    keep: { outline: true, perFile: false, fields: true },
  },
  { kind: 'compress', input: '/a.pdf', preset: { dpi: 150, quality: 80 } },
  {
    kind: 'pictures',
    input: '/a.pdf',
    pages: [0],
    format: 'png',
    dpi: 72,
    quality: 90,
  },
  {
    kind: 'from-pictures',
    inputs: ['/a.png'],
    sheets: { paper: 'fit', margin: 'none', turns: [0] },
  },
  {
    kind: 'lock',
    input: '/a.pdf',
    limits: { print: true, copy: true, edit: true },
  },
  { kind: 'unlock', input: '/a.pdf' },
  { kind: 'place', input: '/a.pdf', things: [], fields: [], flatten: false },
  { kind: 'crop', input: '/a.pdf', pages: [0], box: [0, 0, 100, 100] },
  {
    kind: 'stamp',
    input: '/a.pdf',
    stamp: {
      kind: 'numbers',
      spot: 'bottom',
      style: 'plain',
      start: 1,
      skipFirst: false,
      size: 11,
    },
  },
  {
    kind: 'compress-estimate',
    input: '/a.pdf',
    presets: [{ dpi: 96, quality: 60 }],
  },
  {
    kind: 'compress-compare',
    input: '/a.pdf',
    page: 0,
    preset: { dpi: 96, quality: 60 },
    width: 320,
  },
  { kind: 'redact', input: '/a.pdf', marks: [{ page: 0, box: [0, 0, 9, 9] }] },
  {
    kind: 'remove-metadata',
    input: '/a.pdf',
    choice: {
      author: true,
      title: true,
      software: true,
      dates: true,
      other: true,
      attachments: true,
      comments: true,
    },
  },
  { kind: 'render-for-text', input: '/a.pdf', pages: [0] },
  {
    kind: 'searchable',
    input: '/a.pdf',
    pages: [
      { page: 0, lines: [{ text: 'Offlane', box: [0.1, 0.1, 0.5, 0.1] }] },
    ],
  },
  { kind: 'from-book', input: '/a.epub', format: 'epub', paper: 'a4' },
  { kind: 'page-from-markdown', input: '/a.md' },
  { kind: 'page-from-html', input: '/a.html' },
];

/** One ask of each kind, in the order the kinds are listed. */
const asks: ReaderAsk[] = [
  { do: 'open', doc, path: '/a.pdf' },
  { do: 'unlock', doc, path: '/a.pdf', password: 'pw' },
  { do: 'close', doc },
  { do: 'outline', doc },
  { do: 'text', doc, page: 0 },
  { do: 'search', doc, query: 'lease', from: 0, skip: 0 },
  { do: 'fields', doc },
  { do: 'picture', doc, page: 0, width: 320 },
  { do: 'links', doc, page: 0 },
  { do: 'weights', doc, from: 0 },
  { do: 'metadata', doc },
  { do: 'ink', doc, page: 0 },
];

const run = (job: unknown, id = 'job-1'): ToJob =>
  ({ type: 'run', id, job, dir, secrets: {} }) as ToJob;

describe('failure words', () => {
  test('only failures meant for a person are told as they are', () => {
    assert.equal(
      failureWords(new WorkFailure('This PDF is damaged.')),
      'This PDF is damaged.',
    );
    assert.equal(
      failureWords(new Error('/Users/someone/secret.pdf: bad xref')),
      FAILED,
    );
    assert.equal(failureWords('a string'), FAILED);
    assert.equal(failureWords(new WorkFailure('   ')), FAILED);
    assert.equal(
      failureWords(new WorkFailure('Wrong: hunter2'), ['hunter2']),
      FAILED,
    );
    assert.equal(failureWords(new WorkFailure('x'.repeat(900))).length, 500);
  });
});

describe('the worker’s handlers', () => {
  test('every kind of job is listed, and those not built say so', async () => {
    assert.deepEqual(
      jobs.map((job) => job.kind),
      JOB_KINDS,
    );
    for (const job of jobs) {
      // Built, and tested with its own work.
      if (
        [
          'pages',
          'compress',
          'compress-estimate',
          'compress-compare',
          'pictures',
          'lock',
          'unlock',
          'from-pictures',
          'place',
          'redact',
          'remove-metadata',
          'stamp',
          'crop',
          'render-for-text',
          'searchable',
          'from-book',
          'page-from-markdown',
          'page-from-html',
        ].includes(job.kind)
      ) {
        continue;
      }
      const got: unknown[] = [];
      serveJob((message) => got.push(message))(run(job));
      await tick();
      assert.deepEqual(
        got,
        [{ type: 'failed', id: 'job-1', message: NOT_BUILT }],
        job.kind,
      );
    }
  });

  test('every kind of ask is listed, and those not built say so', async () => {
    assert.deepEqual(
      asks.map((ask) => ask.do),
      ASK_KINDS,
    );
    const got: Record<string, unknown>[] = [];
    const take = serveReader(
      (message) => got.push(message as never),
      () => 42,
    );
    asks.forEach((ask, at) => take({ type: 'ask', id: `ask-${at}`, ask }));
    await tick();
    // Those built answer with values of their own.
    const built: Partial<Record<ReaderAsk['do'], unknown>> = {
      open: { state: 'failed', name: 'a.pdf', reason: 'gone' },
      unlock: { state: 'failed', name: 'a.pdf', reason: 'gone' },
      close: null,
    };
    // Those built that need an open document say this one isn't.
    const needOpen: ReaderAsk['do'][] = [
      'outline',
      'text',
      'search',
      'fields',
      'picture',
      'links',
      'weights',
      'metadata',
      'ink',
    ];
    assert.deepEqual(
      got,
      asks.map((ask, at) =>
        ask.do in built
          ? {
              type: 'answer',
              id: `ask-${at}`,
              value: built[ask.do],
              memory: 42,
            }
          : {
              type: 'failed',
              id: `ask-${at}`,
              message: needOpen.includes(ask.do) ? NOT_OPEN : NOT_BUILT,
              memory: 42,
            },
      ),
    );
  });

  test('a job it can’t check is answered at once, and nothing runs', async () => {
    const got: unknown[] = [];
    const take = serveJob((message) => got.push(message));
    take(run({ kind: 'format-disk', input: '/a.pdf' }));
    take({ type: 'run', id: '../../x', job: jobs[5], dir, secrets: {} });
    take('junk');
    await tick();
    assert.deepEqual(got, [
      {
        type: 'failed',
        id: 'job-1',
        message: 'Offlane can’t work on this PDF.',
      },
    ]);
    // Still free for a job it can run.
    take(run(jobs[5], 'job-2'));
    await tick();
    assert.equal((got.at(-1) as { id: string }).id, 'job-2');
  });

  test('a job worker runs one job only', async () => {
    const got: unknown[] = [];
    const take = serveJob((message) => got.push(message));
    take(run(jobs[5], 'job-1'));
    take(run(jobs[5], 'job-2'));
    await tick();
    assert.deepEqual(
      got.map((message) => (message as { id: string }).id),
      ['job-1'],
    );
  });

  test('the reader answers a cancelled ask with "Cancelled"', async () => {
    const got: Record<string, unknown>[] = [];
    const take = serveReader(
      (message) => got.push(message as never),
      () => 1,
    );
    take({ type: 'ask', id: 'ask-1', ask: asks[3] });
    take({ type: 'ask', id: 'ask-2', ask: asks[7] });
    take({ type: 'cancel', id: 'ask-2' });
    // The same id again is not answered twice.
    take({ type: 'ask', id: 'ask-1', ask: asks[3] });
    take({ type: 'ask', id: 'ask-3', ask: { do: 'eval', doc } });
    await tick();
    assert.deepEqual(
      got.map(({ id, message }) => `${String(id)}: ${String(message)}`),
      [
        'ask-3: Offlane can’t read this PDF.',
        `ask-1: ${NOT_OPEN}`,
        'ask-2: Cancelled',
      ],
    );
  });
});

/** The worker's own entry, as the app starts it, run under plain Node. */
const entry = path.resolve(__dirname, '../../../src/pdf/worker/index.ts');
const started: ChildProcess[] = [];

/** Starts a real worker process, as Electron's would be. */
function realWorker(role: 'job' | 'reader'): WorkerHandle {
  const child = fork(entry, [role], {
    execArgv: ['--import', 'tsx'],
    serialization: 'advanced',
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  started.push(child);
  return {
    postMessage: (message) => child.send(message as never),
    kill: () => child.kill(),
    on: child.on.bind(child) as WorkerHandle['on'],
  };
}

after(() => {
  for (const child of started) child.kill();
});

describe('real worker processes', () => {
  test('a job runs in a process of its own, ended after', async () => {
    const forks: WorkerHandle[] = [];
    const runner = new PdfJobs({
      fork: () => {
        const worker = realWorker('job');
        forks.push(worker);
        return worker;
      },
    });
    const signal = new AbortController().signal;
    // Its input isn't there.
    await assert.rejects(
      runner.run(jobs[0], { dir, signal }),
      new RegExp(GONE),
    );
    // Each job its own process: filling in a form's fields, on an input
    // that isn't there either.
    const place = jobs.find((job) => job.kind === 'place');
    assert.ok(place?.kind === 'place');
    const filling = { ...place, fields: [{ name: 'Name', value: 'Ada' }] };
    await assert.rejects(
      runner.run(filling, { dir, signal }),
      new RegExp(GONE),
    );
    assert.equal(forks.length, 2);
    assert.equal(runner.workers, 0);
    await tick();
    assert.ok(started.slice(-2).every((child) => child.killed));
  });

  test('the reader answers from a process of its own, kept until it is stopped', async () => {
    const reader = new PdfReader({ fork: () => realWorker('reader') });
    // A file that isn't there is answered plainly, not as a failure.
    assert.deepEqual(await reader.ask(asks[0]), {
      state: 'failed',
      name: 'a.pdf',
      reason: 'gone',
    });
    // A picture of a document it wasn't told of fails in plain words.
    await assert.rejects(reader.ask(asks[7]), new RegExp(NOT_OPEN));
    assert.ok(reader.running);
    reader.stop();
    assert.ok(!reader.running);
  });

  test('the engine loads in a worker, which says so', async () => {
    const child = fork(entry, ['job'], {
      execArgv: ['--import', 'tsx'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    started.push(child);
    const first = await new Promise((resolve) =>
      child.once('message', resolve),
    );
    assert.deepEqual(first, { type: 'ready' });
    child.kill();
  });
});
