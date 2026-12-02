import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { PdfJob } from '../../../shared/pdf/jobs';
import { checkFromJob, checkToJob } from '../../../main/pdf/messages';
import { PdfJobs } from '../../../main/pdf/pool';
import { fakeClock, fakeForks, tick } from './fakeWorker';

const dir = '/tmp/pdf-job';
const job = (name = 'a.pdf'): PdfJob => ({
  kind: 'unlock',
  input: `/files/${name}`,
});
const done = (id: string, files = [`${dir}/a.pdf`]) => ({
  type: 'done',
  id,
  result: { files },
});

function setup(size = 2) {
  const { workers, fork } = fakeForks();
  const clock = fakeClock();
  const jobs = new PdfJobs({ fork, size, timeoutMs: 600_000, ...clock });
  const open = () => new AbortController().signal;
  return { jobs, workers, clock, open };
}

describe('messages to and from a job worker', () => {
  test('a run is checked, secrets and all', () => {
    const message = {
      type: 'run',
      id: 'job-1',
      job: job(),
      dir,
      secrets: { open: ['pässword, with “commas”'] },
    };
    assert.deepEqual(checkToJob(message), message);
    assert.equal(checkToJob({ ...message, id: '../x' }), null);
    assert.equal(checkToJob({ ...message, dir: 'tmp' }), null);
    assert.equal(checkToJob({ ...message, job: { kind: 'shell' } }), null);
    // Two passwords for one file.
    assert.equal(
      checkToJob({ ...message, secrets: { open: ['a', 'b'] } }),
      null,
    );
  });

  test('a job may name only its own new files', () => {
    const check = (files: unknown) =>
      checkFromJob({ type: 'done', id: 'j', result: { files } }, 'j', dir);
    assert.ok(check([`${dir}/a.pdf`, `${dir}/a-2.pdf`, `${dir}/p.webp`]));
    assert.ok(check([]));
    for (const files of [
      ['/etc/passwd.pdf'],
      [`${dir}/sub/a.pdf`],
      [`${dir}/../a.pdf`],
      [`${dir}/a.exe`],
      [`${dir}/a.pdf`, `${dir}/a.pdf`],
      'a.pdf',
      [7],
    ]) {
      assert.equal(check(files), null, JSON.stringify(files));
    }
  });

  test('what a look found is only taken from the look asked for', () => {
    const estimate = {
      kind: 'compress-estimate' as const,
      input: '/a.pdf',
      presets: [
        { dpi: 96, quality: 60 },
        { dpi: 150, quality: 75 },
      ],
    };
    const compare = {
      kind: 'compress-compare' as const,
      input: '/a.pdf',
      page: 0,
      preset: { dpi: 96, quality: 60 },
      width: 320 as const,
    };
    const weight = { total: 100, pictures: 80, fonts: 10, other: 10 };
    const done = (look: unknown, job: Parameters<typeof checkFromJob>[4]) =>
      checkFromJob(
        { type: 'done', id: 'j', result: { files: [], look } },
        'j',
        dir,
        [],
        job,
      );
    const found = done(
      { kind: 'estimate', weight, sizes: [40, 60], extra: 1 },
      estimate,
    );
    assert.deepEqual(found?.type === 'done' && found.result.look, {
      kind: 'estimate',
      weight,
      sizes: [40, 60],
    });
    const png = new Uint8Array([137, 80, 78, 71]);
    assert.ok(done({ kind: 'compare', before: png, after: png }, compare));
    for (const [look, job] of [
      // A look nobody asked for.
      [{ kind: 'estimate', weight, sizes: [40, 60] }, undefined],
      [{ kind: 'compare', before: png, after: png }, estimate],
      // Sizes that don't match the presets asked for.
      [{ kind: 'estimate', weight, sizes: [40] }, estimate],
      [{ kind: 'estimate', weight, sizes: [40, -1] }, estimate],
      [{ kind: 'estimate', weight, sizes: [40, 1.5] }, estimate],
      [{ kind: 'estimate', weight: { total: 1 }, sizes: [1, 1] }, estimate],
      // Pictures that aren't.
      [{ kind: 'compare', before: 'x', after: png }, compare],
      [{ kind: 'compare', before: new Uint8Array(), after: png }, compare],
      // Nothing, where a look was asked for.
      [undefined, compare],
    ] as const) {
      assert.equal(done(look, job), null, JSON.stringify(look));
    }
  });

  test('progress, failures and notes are checked', () => {
    const from = (raw: unknown) => checkFromJob(raw, 'j', dir, ['s3cret']);
    assert.ok(from({ type: 'progress', id: 'j', percent: 50 }));
    assert.equal(from({ type: 'progress', id: 'j', percent: 101 }), null);
    assert.equal(from({ type: 'progress', id: 'k', percent: 5 }), null);
    assert.equal(from({ type: 'failed', id: 'j', message: '' }), null);
    assert.equal(
      from({ type: 'failed', id: 'j', message: 'x'.repeat(501) }),
      null,
    );
    assert.equal(from({ type: 'shell', id: 'j' }), null);
    assert.equal(from(null), null);
  });

  test('a password is never said back', () => {
    const from = (raw: unknown) => checkFromJob(raw, 'j', dir, ['', 's3cret']);
    const failed = from({
      type: 'failed',
      id: 'j',
      message: 'The password s3cret is wrong.',
    });
    assert.ok(failed?.type === 'failed');
    assert.ok(!failed.message.includes('s3cret'));
    const noted = from({
      type: 'done',
      id: 'j',
      result: { files: [], note: 'Used s3cret.' },
    });
    assert.ok(noted?.type === 'done');
    assert.ok(!noted.result.note?.includes('s3cret'));
    // An empty password matches nothing, so plain words get through.
    const plain = from({ type: 'failed', id: 'j', message: 'It is damaged.' });
    assert.deepEqual(plain, {
      type: 'failed',
      id: 'j',
      message: 'It is damaged.',
    });
  });
});

describe('the PDF job runner', () => {
  test('each job gets a fresh worker, ended after it', async () => {
    const { jobs, workers, open } = setup();
    const first = jobs.run(job(), { dir, signal: open() });
    assert.equal(workers.length, 1);
    assert.equal(workers[0].last.type, 'run');
    assert.deepEqual(workers[0].last.job, job());
    assert.equal(workers[0].last.dir, dir);
    // The worker's own hello is not an answer.
    workers[0].say({ type: 'ready' });
    workers[0].say(done(workers[0].last.id));
    assert.deepEqual(await first, { files: [`${dir}/a.pdf`] });
    assert.ok(workers[0].killed);
    const second = jobs.run(job(), { dir, signal: open() });
    assert.equal(workers.length, 2);
    workers[1].say(done(workers[1].last.id, []));
    await second;
    assert.ok(workers[1].killed);
    assert.equal(jobs.workers, 0);
  });

  test('two run at once; a third waits for one to end', async () => {
    const { jobs, workers, open } = setup();
    const seen: number[] = [];
    const one = jobs.run(job('1.pdf'), {
      dir,
      signal: open(),
      onProgress: (percent) => seen.push(percent),
    });
    const two = jobs.run(job('2.pdf'), { dir, signal: open() });
    const three = jobs.run(job('3.pdf'), { dir, signal: open() });
    assert.equal(workers.length, 2);
    assert.equal(jobs.workers, 2);
    workers[0].say({ type: 'progress', id: workers[0].last.id, percent: 30 });
    workers[1].say(done(workers[1].last.id));
    await two;
    assert.equal(workers.length, 3);
    assert.deepEqual(workers[2].last.job, job('3.pdf'));
    workers[0].say(done(workers[0].last.id));
    workers[2].say({
      type: 'failed',
      id: workers[2].last.id,
      message: 'This PDF is damaged.',
    });
    await one;
    await assert.rejects(three, /^PdfError: This PDF is damaged\.$/);
    assert.deepEqual(seen, [30]);
  });

  test('a crash fails that job alone', async () => {
    const { jobs, workers, open } = setup();
    const bad = jobs.run(job('bad.pdf'), { dir, signal: open() });
    const good = jobs.run(job('good.pdf'), { dir, signal: open() });
    workers[0].crash();
    await assert.rejects(bad, /couldn’t be worked on/);
    workers[1].say(done(workers[1].last.id));
    await good;
  });

  test('a worker whose engine won’t load says so', async () => {
    const { jobs, workers, open } = setup();
    const run = jobs.run(job(), { dir, signal: open() });
    workers[0].say({
      type: 'unavailable',
      message: 'Offlane’s PDF engine couldn’t start.',
    });
    await assert.rejects(run, /engine couldn’t start/);
    assert.ok(workers[0].killed);
  });

  test('a hang is stopped after ten minutes', async () => {
    const { jobs, workers, clock, open } = setup();
    const run = jobs.run(job(), { dir, signal: open() });
    clock.advance(599_999);
    assert.ok(!workers[0].killed);
    clock.advance(1);
    await assert.rejects(run, /took too long/);
    assert.ok(workers[0].killed);
  });

  test('cancel kills what is running, and only that', async () => {
    const { jobs, workers, open } = setup();
    const cancel = new AbortController();
    const one = jobs.run(job('one.pdf'), { dir, signal: cancel.signal });
    const two = jobs.run(job('two.pdf'), { dir, signal: open() });
    const waiting = new AbortController();
    const three = jobs.run(job('three.pdf'), { dir, signal: waiting.signal });
    // Cancelled while it waits: it never reaches a worker.
    waiting.abort();
    await assert.rejects(three, /Cancelled/);
    cancel.abort();
    await assert.rejects(one, /Cancelled/);
    assert.ok(workers[0].killed);
    assert.ok(!workers[1].killed);
    await tick();
    // What the killed one says after is not heard.
    workers[0].say(done(workers[0].last.id));
    workers[1].say(done(workers[1].last.id));
    await two;
    assert.equal(workers.length, 2);
    // Only two workers were started, for the first two jobs.
    assert.deepEqual(
      workers.map((worker) => worker.last.job),
      [job('one.pdf'), job('two.pdf')],
    );
    const early = new AbortController();
    early.abort();
    await assert.rejects(
      jobs.run(job(), { dir, signal: early.signal }),
      /Cancelled/,
    );
  });

  test('a forged or wrong answer does nothing but fail its job', async () => {
    const { jobs, workers, open } = setup(1);
    // Each made for the job the worker was given, by `id`.
    const answers: ((id: string) => unknown)[] = [
      // Another job's id.
      () => done('job-999'),
      // A file outside the job's folder.
      (id) => done(id, ['/Users/someone/Lease.pdf']),
      (id) => ({ type: 'done', id, result: { files: [`${dir}/a.sh`] } }),
      (id) => ({ type: 'progress', id, percent: -1 }),
      () => 'junk',
      () => null,
    ];
    for (const answer of answers) {
      const run = jobs.run(job(), { dir, signal: open() });
      const worker = workers.at(-1)!;
      worker.say(answer(worker.last.id));
      await assert.rejects(run, /Something went wrong/);
      assert.ok(worker.killed);
      await tick();
    }
  });

  test('only what is known of an answer goes further', async () => {
    const { jobs, workers, open } = setup();
    const run = jobs.run(job(), { dir, signal: open() });
    workers[0].say({
      type: 'done',
      id: workers[0].last.id,
      result: { files: [`${dir}/a.pdf`], run: 'rm -rf' },
      extra: 1,
    });
    assert.deepEqual(await run, { files: [`${dir}/a.pdf`] });
  });

  test('an unknown job or bad secrets never start a worker', async () => {
    const { jobs, workers, open } = setup();
    for (const [raw, options] of [
      [
        { kind: 'format-disk', input: '/a.pdf' },
        { dir, signal: open() },
      ],
      [job(), { dir: 'relative', signal: open() }],
      [job(), { dir, signal: open(), secrets: { open: ['a', 'b'] } }],
      [job(), { dir, signal: open(), secrets: { set: 'x'.repeat(200) } }],
    ] as const) {
      await assert.rejects(
        jobs.run(raw as PdfJob, options as never),
        /can’t work on this PDF/,
      );
    }
    assert.equal(workers.length, 0);
  });

  test('passwords go beside the job, and are never said back', async () => {
    const { jobs, workers, open } = setup();
    const run = jobs.run(
      {
        kind: 'lock',
        input: '/a.pdf',
        limits: { print: true, copy: true, edit: true },
      },
      { dir, signal: open(), secrets: { set: 'correct horse' } },
    );
    const sent = workers[0].last;
    assert.ok(!JSON.stringify(sent.job).includes('correct horse'));
    assert.deepEqual(sent.secrets, { set: 'correct horse' });
    workers[0].say({
      type: 'failed',
      id: sent.id,
      message: 'Couldn’t set correct horse.',
    });
    const error = await run.catch((failure: Error) => failure);
    assert.ok(error instanceof Error);
    assert.ok(!error.message.includes('correct horse'));
  });

  test('every job ends on quit', async () => {
    const { jobs, workers, open } = setup(1);
    const one = jobs.run(job('1.pdf'), { dir, signal: open() });
    const two = jobs.run(job('2.pdf'), { dir, signal: open() });
    jobs.stop();
    await assert.rejects(one, /Cancelled/);
    await assert.rejects(two, /Cancelled/);
    assert.ok(workers[0].killed);
    assert.equal(workers.length, 1);
    assert.equal(jobs.workers, 0);
  });

  test('a worker that can’t be started fails its job', async () => {
    const jobs = new PdfJobs({
      fork: () => {
        throw new Error('no such file');
      },
    });
    await assert.rejects(
      jobs.run(job(), { dir, signal: new AbortController().signal }),
      /Something went wrong/,
    );
  });
});
