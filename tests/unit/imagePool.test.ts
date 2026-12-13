import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { describe, test } from 'node:test';

import {
  checkFromWorker,
  checkOp,
  checkToWorker,
  type ImageJob,
} from '../../src/images/messages';
import { ImagePool, type WorkerHandle } from '../../src/images/pool';

/** A worker that does what the test tells it, and remembers what it got. */
class FakeWorker extends EventEmitter {
  got: { type: string; id: string; job: ImageJob }[] = [];
  killed = false;
  postMessage(message: unknown) {
    this.got.push(message as FakeWorker['got'][number]);
  }
  kill() {
    this.killed = true;
    // Electron's process reports its end a moment later.
    queueMicrotask(() => this.emit('exit', 15));
    return true;
  }
  say(message: unknown) {
    this.emit('message', message);
  }
  crash() {
    this.emit('exit', 139);
  }
  get last() {
    return this.got.at(-1)!;
  }
}

/** A clock the test moves by hand. */
function fakeClock() {
  let now = 0;
  const timers = new Map<number, { at: number; run: () => void }>();
  let next = 1;
  return {
    setTimer: (run: () => void, ms: number) => {
      const id = next++;
      timers.set(id, { at: now + ms, run });
      return id;
    },
    clearTimer: (id: unknown) => void timers.delete(id as number),
    advance(ms: number) {
      now += ms;
      for (const [id, timer] of timers) {
        if (timer.at <= now) {
          timers.delete(id);
          timer.run();
        }
      }
    },
  };
}

const dir = '/tmp/images-job';
const job = (name = 'a.jpg'): ImageJob => ({
  input: `/photos/${name}`,
  dir,
  op: { kind: 'convert', format: 'png' },
});

function setup(size = 2) {
  const workers: FakeWorker[] = [];
  const clock = fakeClock();
  const pool = new ImagePool({
    fork: () => {
      const worker = new FakeWorker();
      workers.push(worker);
      return worker as unknown as WorkerHandle;
    },
    size,
    idleMs: 60_000,
    timeoutMs: 600_000,
    ...clock,
  });
  return { pool, workers, clock };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

describe('the image worker pool', () => {
  test('starts a worker on first use, and keeps it while in use', async () => {
    const { pool, workers } = setup();
    assert.equal(workers.length, 0);
    const done = pool.run(job(), { signal: new AbortController().signal });
    assert.equal(workers.length, 1);
    const [worker] = workers;
    assert.equal(worker.last.type, 'run');
    // With LibRaw as main says it, which is nothing without a Media toolkit.
    assert.deepEqual(worker.last.job, { ...job(), raw: null });
    const seen: number[] = [];
    const second = pool.run(job('b.jpg'), {
      signal: new AbortController().signal,
      onProgress: (percent) => seen.push(percent),
    });
    // Two at once, each its own worker.
    assert.equal(workers.length, 2);
    workers[1].say({ type: 'progress', id: workers[1].last.id, percent: 40 });
    workers[1].say({
      type: 'done',
      id: workers[1].last.id,
      result: { file: `${dir}/image-0.png`, ext: 'png' },
    });
    assert.deepEqual(await second, { file: `${dir}/image-0.png`, ext: 'png' });
    assert.deepEqual(seen, [40]);
    worker.say({
      type: 'failed',
      id: worker.last.id,
      message: 'This file is empty.',
    });
    await assert.rejects(done, /^Error: This file is empty\.$/);
  });

  test('a third job waits for a free worker, which it reuses', async () => {
    const { pool, workers } = setup(1);
    const signal = new AbortController().signal;
    const first = pool.run(job('1.jpg'), { signal });
    const second = pool.run(job('2.jpg'), { signal });
    assert.equal(workers[0].got.length, 1);
    workers[0].say({
      type: 'done',
      id: workers[0].last.id,
      result: { file: null, ext: 'png', note: 'Already as small as it gets.' },
    });
    assert.equal((await first).file, null);
    assert.equal(workers.length, 1);
    assert.equal(workers[0].got.length, 2);
    assert.equal(workers[0].last.job.input, '/photos/2.jpg');
    workers[0].say({
      type: 'done',
      id: workers[0].last.id,
      result: { file: null, ext: 'png' },
    });
    await second;
  });

  test('a crash fails that job alone, and the next starts a new worker', async () => {
    const { pool, workers } = setup(2);
    const signal = new AbortController().signal;
    const bad = pool.run(job('bad.jpg'), { signal });
    const good = pool.run(job('good.jpg'), { signal });
    workers[0].crash();
    await assert.rejects(bad, /couldn’t be worked on/);
    workers[1].say({
      type: 'done',
      id: workers[1].last.id,
      result: { file: null, ext: 'png' },
    });
    await good;
    const again = pool.run(job('again.jpg'), { signal });
    // The crashed one's place is taken by a new worker.
    assert.equal(workers.length, 3);
    assert.equal(workers[2].last.job.input, '/photos/again.jpg');
    workers[2].say({
      type: 'done',
      id: workers[2].last.id,
      result: { file: null, ext: 'png' },
    });
    await again;
  });

  test('cancel kills what is running, and only that', async () => {
    const { pool, workers } = setup(2);
    const cancel = new AbortController();
    const one = pool.run(job('one.jpg'), { signal: cancel.signal });
    const two = pool.run(job('two.jpg'), {
      signal: new AbortController().signal,
    });
    cancel.abort();
    await assert.rejects(one, /Cancelled/);
    assert.ok(workers[0].killed);
    assert.ok(!workers[1].killed);
    await tick();
    workers[1].say({
      type: 'done',
      id: workers[1].last.id,
      result: { file: null, ext: 'png' },
    });
    await two;
    // A job cancelled while it waits never reaches a worker.
    const busy = pool.run(job('x.jpg'), {
      signal: new AbortController().signal,
    });
    const busy2 = pool.run(job('y.jpg'), {
      signal: new AbortController().signal,
    });
    const waiting = new AbortController();
    const queued = pool.run(job('z.jpg'), { signal: waiting.signal });
    waiting.abort();
    await assert.rejects(queued, /Cancelled/);
    assert.ok(
      workers.every((worker) =>
        worker.got.every((message) => message.job.input !== '/photos/z.jpg'),
      ),
    );
    pool.stop();
    await assert.rejects(busy, /Cancelled/);
    await assert.rejects(busy2, /Cancelled/);
    // Already cancelled: never started.
    const early = new AbortController();
    early.abort();
    await assert.rejects(
      pool.run(job(), { signal: early.signal }),
      /Cancelled/,
    );
  });

  test('an idle worker ends after a minute, not before', async () => {
    const { pool, workers, clock } = setup(1);
    const run = pool.run(job(), { signal: new AbortController().signal });
    workers[0].say({
      type: 'done',
      id: workers[0].last.id,
      result: { file: null, ext: 'png' },
    });
    await run;
    clock.advance(59_000);
    assert.ok(!workers[0].killed);
    assert.equal(pool.workers, 1);
    clock.advance(1_000);
    assert.ok(workers[0].killed);
    assert.equal(pool.workers, 0);
  });

  test('a job that runs too long is stopped', async () => {
    const { pool, workers, clock } = setup(1);
    const run = pool.run(job(), { signal: new AbortController().signal });
    clock.advance(600_000);
    await assert.rejects(run, /took too long/);
    assert.ok(workers[0].killed);
  });

  test('what a worker says is checked', async () => {
    const { pool, workers } = setup(1);
    const signal = new AbortController().signal;
    // A file outside the job's own folder.
    const outside = pool.run(job(), { signal });
    workers[0].say({
      type: 'done',
      id: workers[0].last.id,
      result: { file: '/etc/passwd', ext: 'png' },
    });
    await assert.rejects(outside, /Something went wrong/);
    assert.ok(workers[0].killed);
    await tick();
    // Another job's id.
    const other = pool.run(job(), { signal });
    workers[1].say({
      type: 'done',
      id: 'job-999',
      result: { file: null, ext: 'png' },
    });
    await assert.rejects(other, /Something went wrong/);
    await tick();
    // Junk.
    const junk = pool.run(job(), { signal });
    workers[2].say('hello');
    await assert.rejects(junk, /Something went wrong/);
    // A worker that won't start fails the job, not the app.
    const broken = new ImagePool({
      fork: () => {
        throw new Error('no worker');
      },
    });
    await assert.rejects(broken.run(job(), { signal }), /Something went wrong/);
  });
});

describe('messages to and from the image worker', () => {
  test('a job is checked before the worker runs it', () => {
    const ok = { type: 'run', id: 'job-1', job: job() };
    // LibRaw, unsaid, is none.
    assert.deepEqual(checkToWorker(ok), {
      ...ok,
      job: { ...ok.job, raw: null },
    });
    for (const bad of [
      null,
      'run',
      { ...ok, type: 'exec' },
      { ...ok, id: '../x' },
      { ...ok, job: { ...job(), input: 'relative.jpg' } },
      { ...ok, job: { ...job(), input: '-rf.jpg' } },
      { ...ok, job: { ...job(), input: '/a/../etc/passwd' } },
      { ...ok, job: { ...job(), input: '/a\0b' } },
      { ...ok, job: { ...job(), dir: '' } },
      { ...ok, job: { ...job(), op: { kind: 'convert', format: 'bmp' } } },
    ]) {
      assert.equal(checkToWorker(bad), null, JSON.stringify(bad));
    }
  });

  test('each operation, and what it takes', () => {
    assert.deepEqual(checkOp({ kind: 'resize', width: 1920 }), {
      kind: 'resize',
      width: 1920,
    });
    assert.equal(checkOp({ kind: 'resize', width: 1920.5 }), null);
    assert.equal(checkOp({ kind: 'resize', width: 1e9 }), null);
    assert.deepEqual(checkOp({ kind: 'compress', quality: 80 }), {
      kind: 'compress',
      quality: 80,
    });
    assert.equal(checkOp({ kind: 'compress', quality: 101 }), null);
    assert.equal(checkOp({ kind: 'compress', quality: '80' }), null);
    // Fitting under a size: a share of the width, more than nothing and
    // never wider.
    assert.deepEqual(checkOp({ kind: 'compress', quality: 60, scale: 0.5 }), {
      kind: 'compress',
      quality: 60,
      scale: 0.5,
    });
    for (const scale of [0, -1, 1.5, Number.NaN, '0.5', null]) {
      assert.equal(checkOp({ kind: 'compress', quality: 60, scale }), null);
    }
    assert.deepEqual(checkOp({ kind: 'rotate', turn: 270, flip: true }), {
      kind: 'rotate',
      turn: 270,
      flip: true,
    });
    assert.equal(checkOp({ kind: 'rotate', turn: 45, flip: false }), null);
    assert.deepEqual(
      checkOp({
        kind: 'strip',
        drop: { location: true, camera: false, dateTime: true },
        extra: 1,
      }),
      {
        kind: 'strip',
        drop: { location: true, camera: false, dateTime: true },
      },
    );
    assert.equal(checkOp({ kind: 'strip', drop: { location: 1 } }), null);
    assert.equal(checkOp({ kind: 'shell' }), null);
  });

  test('an answer is checked against the job it is for', () => {
    const done = (result: unknown) => ({ type: 'done', id: 'job-1', result });
    assert.ok(
      checkFromWorker(
        done({ file: `${dir}/image-0.png`, ext: 'png' }),
        'job-1',
        dir,
      ),
    );
    assert.ok(
      checkFromWorker(
        done({ file: null, ext: 'png', note: 'Already as small as it gets.' }),
        'job-1',
        dir,
      ),
    );
    for (const bad of [
      done({ file: `${dir}/../x.png`, ext: 'png' }),
      done({ file: `${dir}/sub/x.png`, ext: 'png' }),
      done({ file: `${dir}/image-0.png`, ext: 'jpg' }),
      done({ file: `${dir}/image-0.png`, ext: '../png' }),
      done({ file: null, ext: 'png', note: 'x'.repeat(2000) }),
      { type: 'progress', id: 'job-1', percent: 200 },
      { type: 'failed', id: 'job-1', message: '' },
      { type: 'failed', id: 'job-2', message: 'x' },
    ]) {
      assert.equal(
        checkFromWorker(bad, 'job-1', dir),
        null,
        JSON.stringify(bad),
      );
    }
  });
});
