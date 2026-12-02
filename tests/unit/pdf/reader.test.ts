import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type ReaderAsk,
  checkAnswer,
  checkAsk,
  checkFromReader,
  checkToReader,
} from '../../../main/pdf/messages';
import { PdfReader } from '../../../main/pdf/reader';
import type { PdfOpened } from '../../../shared/pdf/types';
import { type FakeWorker, fakeClock, fakeForks, tick } from './fakeWorker';

const doc = 'doc_aaaaaaaaaaaaaaaa';
const other = 'doc_bbbbbbbbbbbbbbbb';
const MB = 1024 * 1024;

const ready = (id = doc): PdfOpened => ({
  state: 'ready',
  info: {
    id,
    name: 'Lease.pdf',
    bytes: 1_000,
    version: 0,
    pages: [{ width: 595, height: 842, turn: 0, label: '1' }],
    outline: false,
    forms: false,
    signed: false,
    xfa: false,
    attachments: 0,
    repaired: false,
    limits: { print: true, copy: true, edit: true },
    encrypted: 'no',
  },
});

const open = (id = doc): Extract<ReaderAsk, { do: 'open' }> => ({
  do: 'open',
  doc: id,
  path: `/files/${id}.pdf`,
});
const picture = (page: number, id = doc): ReaderAsk => ({
  do: 'picture',
  doc: id,
  page,
  width: 160,
});
const drawn = { type: 'image/jpeg', width: 160, bytes: new Uint8Array([1, 2]) };

function setup() {
  const { workers, fork } = fakeForks();
  const clock = fakeClock();
  const reader = new PdfReader({ fork, askTimeoutMs: 60_000, ...clock });
  return { reader, workers, clock };
}

/** The worker answers what it was last asked. */
function answer(worker: FakeWorker, value: unknown, memory = 100 * MB) {
  worker.say({ type: 'answer', id: worker.last.id, value, memory });
}

/** What a worker was asked, in order, as `do:page` or `do`. */
const asked = (worker: FakeWorker) =>
  worker.got
    .filter((message) => message.type === 'ask')
    .map((message) => {
      const ask = message.ask as ReaderAsk;
      return 'page' in ask ? `${ask.do}:${ask.page}` : ask.do;
    });

/** Opens `doc` in a new reader's worker. */
async function opened() {
  const made = setup();
  const result = made.reader.ask(open());
  answer(made.workers[0], ready());
  assert.deepEqual(await result, ready());
  return made;
}

describe('messages to and from the reader', () => {
  test('asks are checked', () => {
    assert.deepEqual(checkAsk(picture(3)), picture(3));
    for (const bad of [
      { ...picture(3), width: 200 },
      { ...picture(3), page: -1 },
      { ...picture(3), doc: 'short' },
      { ...picture(3), doc: '../../etc/passwd' },
      { ...open(), path: 'relative.pdf' },
      { do: 'unlock', doc, path: '/a.pdf', password: 'x'.repeat(128) },
      { do: 'search', doc, query: '', from: 0, skip: 0 },
      { do: 'eval', doc },
      null,
    ]) {
      assert.equal(checkAsk(bad), null, JSON.stringify(bad));
    }
    assert.deepEqual(checkToReader({ type: 'cancel', id: 'ask-1' }), {
      type: 'cancel',
      id: 'ask-1',
    });
    assert.equal(
      checkToReader({ type: 'ask', id: 'ask 1', ask: open() }),
      null,
    );
  });

  test('an answer must be of the shape its ask is answered with', () => {
    assert.deepEqual(checkAnswer(open(), ready()), ready());
    // Opened as another document.
    assert.equal(checkAnswer(open(), ready(other)), undefined);
    // A name with a folder in it.
    const named = ready();
    if (named.state === 'ready') named.info.name = '/Users/someone/Lease.pdf';
    assert.equal(checkAnswer(open(), named), undefined);
    assert.equal(
      checkAnswer(open(), { state: 'failed', name: 'a.pdf', reason: 'boom' }),
      undefined,
    );
    assert.deepEqual(
      checkAnswer(open(), {
        state: 'locked',
        id: doc,
        name: 'a.pdf',
        path: '/x',
      }),
      { state: 'locked', id: doc, name: 'a.pdf' },
    );
    assert.deepEqual(checkAnswer(picture(0), drawn), drawn);
    assert.equal(checkAnswer(picture(0), { ...drawn, width: 320 }), undefined);
    assert.equal(
      checkAnswer(picture(0), { ...drawn, type: 'text/html' }),
      undefined,
    );
    assert.equal(
      checkAnswer(picture(0), { ...drawn, bytes: [1, 2] }),
      undefined,
    );
    assert.equal(checkAnswer({ do: 'close', doc }, null), null);
    assert.equal(checkAnswer({ do: 'close', doc }, {}), undefined);
    assert.equal(
      checkAnswer(
        { do: 'search', doc, query: 'a', from: 0, skip: 0 },
        Array(1_001),
      ),
      undefined,
    );
  });

  test('an answer must say how much memory is used', () => {
    assert.equal(
      checkFromReader(
        { type: 'answer', id: 'a', value: drawn },
        'a',
        picture(0),
      ),
      null,
    );
  });

  test('a password is never said back', () => {
    const ask: ReaderAsk = {
      do: 'unlock',
      doc,
      path: '/a.pdf',
      password: 'Zoë, 🔐',
    };
    const said = checkFromReader(
      { type: 'failed', id: 'a', message: 'Wrong: Zoë, 🔐', memory: 1 },
      'a',
      ask,
    );
    assert.ok(said?.type === 'failed');
    assert.ok(!said.message.includes('Zoë'));
  });
});

describe('the PDF reader', () => {
  test('answers in order of priority, then of asking', async () => {
    const { reader, workers } = await opened();
    const [worker] = workers;
    const answers: string[] = [];
    const ask = (page: number, priority: 0 | 1 | 2) =>
      reader
        .ask(picture(page), { priority })
        .then(() => answers.push(`${page}`));
    const all = [
      ask(10, 2),
      ask(11, 2),
      ask(5, 1),
      ask(0, 0),
      ask(1, 0),
      ask(6, 1),
    ];
    // One at a time: the first asked is already on its way.
    assert.deepEqual(asked(worker), ['open', 'picture:10']);
    for (let i = 0; i < 6; i++) {
      answer(worker, drawn);
      await tick();
    }
    await Promise.all(all);
    assert.deepEqual(asked(worker), [
      'open',
      'picture:10',
      'picture:0',
      'picture:1',
      'picture:5',
      'picture:6',
      'picture:11',
    ]);
    assert.deepEqual(answers, ['10', '0', '1', '5', '6', '11']);
  });

  test('cancel drops what waits, and stops what is under way', async () => {
    const { reader, workers } = await opened();
    const [worker] = workers;
    const first = reader.request(picture(1));
    const second = reader.request(picture(2));
    const signalled = new AbortController();
    const third = reader.ask(picture(3), { signal: signalled.signal });
    reader.cancel(second.id);
    await assert.rejects(second.answer, /Cancelled/);
    signalled.abort();
    await assert.rejects(third, /Cancelled/);
    reader.cancel(first.id);
    await assert.rejects(first.answer, /Cancelled/);
    assert.deepEqual(worker.last, { type: 'cancel', id: first.id });
    // The next waits for the worker to finish with the cancelled one.
    const fourth = reader.ask(picture(4));
    assert.deepEqual(asked(worker), ['open', 'picture:1']);
    worker.say({
      type: 'failed',
      id: first.id,
      message: 'Cancelled',
      memory: 1,
    });
    assert.deepEqual(asked(worker), ['open', 'picture:1', 'picture:4']);
    answer(worker, drawn);
    assert.deepEqual(await fourth, drawn);
    assert.ok(!worker.killed);
  });

  test('after a crash, the ask it was on fails, and documents reopen in a new worker', async () => {
    const { reader, workers } = await opened();
    const bad = reader.ask(picture(1));
    const next = reader.ask(picture(2));
    workers[0].crash();
    await assert.rejects(bad, /couldn’t be read/);
    assert.equal(workers.length, 2);
    // Opened again before anything is asked of it, quietly.
    assert.deepEqual(asked(workers[1]), ['open']);
    assert.deepEqual(workers[1].last.ask, open());
    answer(workers[1], ready());
    assert.deepEqual(asked(workers[1]), ['open', 'picture:2']);
    answer(workers[1], drawn);
    assert.deepEqual(await next, drawn);
  });

  test('crashing more than three times in a minute stops it, and says so', async () => {
    const { reader, workers, clock } = await opened();
    for (let i = 0; i < 3; i++) {
      const ask = reader.ask(picture(i));
      workers.at(-1)!.crash();
      await assert.rejects(ask, /couldn’t be read/);
      clock.advance(1_000);
    }
    const waiting = reader.ask(picture(8));
    const fourth = reader.ask(picture(9));
    // The new worker is opening the document again when it crashes: the
    // ask that needed it fails as before, and the rest are told it stopped.
    workers.at(-1)!.crash();
    await assert.rejects(waiting, /couldn’t be read/);
    await assert.rejects(fourth, /stopped working/);
    const count = workers.length;
    await assert.rejects(reader.ask(picture(0)), /stopped working/);
    assert.equal(workers.length, count);
    assert.ok(reader.down);
    // A minute later, it may start again.
    clock.advance(60_000);
    assert.ok(!reader.down);
    const later = reader.ask(picture(0));
    assert.equal(workers.length, count + 1);
    answer(workers.at(-1)!, ready());
    answer(workers.at(-1)!, drawn);
    assert.deepEqual(await later, drawn);
  });

  test('a hang is stopped, and the next ask works', async () => {
    const { reader, workers, clock } = await opened();
    const stuck = reader.ask(picture(1));
    const next = reader.ask(picture(2));
    clock.advance(60_000);
    await assert.rejects(stuck, /took too long/);
    assert.ok(workers[0].killed);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    assert.deepEqual(await next, drawn);
  });

  test('a wrong or forged answer stops the worker and fails only its ask', async () => {
    const { reader, workers, clock } = await opened();
    const forgeries: ((id: string) => unknown)[] = [
      (id) => ({
        type: 'answer',
        id,
        value: { ...drawn, width: 2400 },
        memory: 1,
      }),
      () => ({ type: 'answer', id: 'ask-999', value: drawn, memory: 1 }),
      (id) => ({ type: 'answer', id, value: ready(other), memory: 1 }),
      (id) => ({ type: 'failed', id, message: '', memory: 1 }),
      () => 'junk',
    ];
    for (const forge of forgeries) {
      const ask = reader.ask(picture(1));
      const worker = workers.at(-1)!;
      // A new worker reopens the document first.
      if (asked(worker).length === 0) answer(worker, ready());
      worker.say(forge(worker.last.id));
      await assert.rejects(ask, /Something went wrong/);
      assert.ok(worker.killed);
      await tick();
      // Spaced out, so they don't count as crashing too often.
      clock.advance(30_000);
    }
  });

  test('a message while idle stops the worker', async () => {
    const { reader, workers } = await opened();
    workers[0].say({ type: 'answer', id: 'ask-1', value: ready(), memory: 1 });
    assert.ok(workers[0].killed);
    assert.ok(!reader.running);
  });

  test('when grown, a successor starts beside it and takes over between asks once ready', async () => {
    const { reader, workers } = await opened();
    const [worker] = workers;
    const scroll = [1, 2, 3, 4].map((page) =>
      reader.ask(picture(page), { priority: 1 }),
    );
    answer(worker, drawn, 950 * MB);
    await tick();
    // Over the limit: the next worker starts at once, and the scroll goes
    // on in this one while it loads.
    assert.equal(workers.length, 2);
    assert.ok(reader.waitingSuccessor);
    assert.ok(!worker.killed);
    assert.deepEqual(asked(worker), ['open', 'picture:1', 'picture:2']);
    // Ready while a page is being drawn: that page is finished first.
    workers[1].say({ type: 'ready' });
    assert.ok(!worker.killed);
    answer(worker, drawn, 960 * MB);
    await tick();
    assert.ok(worker.killed);
    // The successor opens the document, then carries on with the scroll.
    assert.deepEqual(asked(workers[1]), ['open']);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    answer(workers[1], drawn);
    await Promise.all(scroll);
    assert.deepEqual(asked(workers[1]), ['open', 'picture:3', 'picture:4']);
    assert.ok(!reader.waitingSuccessor);
    assert.equal(workers.length, 2);
  });

  test('a grown worker goes on answering until its successor is ready', async () => {
    const { reader, workers } = await opened();
    const one = reader.ask(picture(1));
    answer(workers[0], drawn, 950 * MB);
    await one;
    // Nothing waits, but the successor is still loading: the grown worker
    // answers what comes meanwhile.
    assert.ok(!workers[0].killed);
    const two = reader.ask(picture(2));
    assert.deepEqual(asked(workers[0]).at(-1), 'picture:2');
    answer(workers[0], drawn, 960 * MB);
    await two;
    assert.equal(workers.length, 2);
    // Ready while idle: it takes over at once, and the grown one goes.
    workers[1].say({ type: 'ready' });
    assert.ok(workers[0].killed);
    assert.ok(!reader.running);
    const three = reader.ask(picture(3));
    assert.deepEqual(asked(workers[1]), ['open']);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    assert.deepEqual(await three, drawn);
  });

  test('a successor that can’t start leaves it to be replaced once nothing waits', async () => {
    const { workers, fork } = fakeForks();
    let starts = 0;
    const reader = new PdfReader({
      fork: () => {
        // The second start, the successor's, fails.
        if (starts++ === 1) throw new Error('no room');
        return fork();
      },
    });
    const first = reader.ask(open());
    answer(workers[0], ready());
    await first;
    const scroll = [1, 2].map((page) => reader.ask(picture(page)));
    answer(workers[0], drawn, 950 * MB);
    await tick();
    assert.ok(!reader.waitingSuccessor);
    assert.ok(!workers[0].killed);
    // Tried once only, not after every answer.
    answer(workers[0], drawn, 960 * MB);
    await Promise.all(scroll);
    assert.equal(starts, 2);
    assert.ok(workers[0].killed);
    const next = reader.ask(picture(3));
    assert.equal(workers.length, 2);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    assert.deepEqual(await next, drawn);
  });

  test('a successor that ends or says anything but ready is let go', async () => {
    for (const end of [
      (worker: FakeWorker) => worker.crash(),
      (worker: FakeWorker) =>
        worker.say({ type: 'unavailable', message: 'No engine.' }),
      (worker: FakeWorker) => worker.say({ type: 'answer', id: 'ask-1' }),
    ]) {
      const { reader, workers } = await opened();
      const scroll = [1, 2].map((page) => reader.ask(picture(page)));
      answer(workers[0], drawn, 950 * MB);
      await tick();
      end(workers[1]);
      assert.ok(!reader.waitingSuccessor);
      // The grown worker finishes what waits, and is replaced after.
      answer(workers[0], drawn, 960 * MB);
      await Promise.all(scroll);
      assert.ok(workers[0].killed);
      assert.equal(workers.length, 2);
      reader.stop();
    }
  });

  test('a successor that never gets ready is let go', async () => {
    const { reader, workers, clock } = await opened();
    const one = reader.ask(picture(1));
    answer(workers[0], drawn, 950 * MB);
    await one;
    assert.ok(reader.waitingSuccessor);
    assert.ok(!workers[0].killed);
    clock.advance(60_000);
    assert.ok(!reader.waitingSuccessor);
    assert.ok(workers[1].killed);
    // The grown worker is replaced, as nothing waits.
    assert.ok(workers[0].killed);
  });

  test('a crash while the successor loads goes on in the successor', async () => {
    const { reader, workers } = await opened();
    const one = reader.ask(picture(1));
    const two = reader.ask(picture(2));
    answer(workers[0], drawn, 950 * MB);
    await one;
    workers[0].crash();
    await assert.rejects(two, /couldn’t be read/);
    const three = reader.ask(picture(3));
    // No third worker: the successor takes the work.
    assert.equal(workers.length, 2);
    assert.deepEqual(asked(workers[1]), ['open']);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    assert.deepEqual(await three, drawn);
  });

  test('successors are started at most once in ten seconds', async () => {
    const { reader, workers, clock } = await opened();
    const grow = async (page: number) => {
      const asked = reader.ask(picture(page));
      answer(workers.at(-1)!, drawn, 950 * MB);
      await asked;
    };
    // The first grows, and its successor takes over.
    await grow(1);
    assert.equal(workers.length, 2);
    workers[1].say({ type: 'ready' });
    assert.ok(workers[0].killed);
    const opening = reader.ask(picture(2));
    answer(workers[1], ready());
    answer(workers[1], drawn, 950 * MB);
    await opening;
    // Grown again at once: no successor yet. Replaced once nothing waits,
    // as it would be with none.
    assert.equal(workers.length, 2);
    assert.ok(workers[1].killed);
    clock.advance(10_000);
    const later = reader.ask(picture(3));
    answer(workers[2], ready());
    answer(workers[2], drawn, 950 * MB);
    await later;
    // Ten seconds on, a successor starts again.
    assert.equal(workers.length, 4);
    assert.ok(reader.waitingSuccessor);
    reader.stop();
  });

  test('quitting ends a successor too', async () => {
    const { reader, workers } = await opened();
    const one = reader.ask(picture(1));
    const two = reader.ask(picture(2));
    answer(workers[0], drawn, 950 * MB);
    await one;
    reader.stop();
    await assert.rejects(two, /Cancelled/);
    assert.ok(workers.every((worker) => worker.killed));
  });

  test('replaced at once when grown far past its limit', async () => {
    const { reader, workers } = await opened();
    const one = reader.ask(picture(1));
    const two = reader.ask(picture(2));
    answer(workers[0], drawn, 1_600 * MB);
    await one;
    assert.ok(workers[0].killed);
    assert.equal(workers.length, 2);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    await two;
  });

  test('closing forgets a document and drops its asks', async () => {
    const { reader, workers } = await opened();
    const [worker] = workers;
    const busy = reader.ask(picture(1));
    const dropped = reader.ask(picture(2));
    const kept = reader.ask(picture(0, other));
    const closed = reader.ask({ do: 'close', doc });
    await assert.rejects(dropped, /Cancelled/);
    answer(worker, drawn);
    await busy;
    // The close goes first; the other document's ask waits behind it.
    assert.deepEqual(asked(worker).slice(-1), ['close']);
    answer(worker, null);
    assert.equal(await closed, null);
    answer(worker, drawn);
    await kept;
    // Closed: after a crash it isn't opened again.
    worker.crash();
    const after = reader.ask(picture(1));
    assert.deepEqual(asked(workers[1]), ['picture:1']);
    workers[1].say({
      type: 'failed',
      id: workers[1].last.id,
      message: 'This PDF isn’t open.',
      memory: 1,
    });
    await assert.rejects(after, /isn’t open/);
    // Closing one the worker never saw needs no worker.
    assert.equal(await reader.ask({ do: 'close', doc: other }), null);
  });

  test('a locked document reopens with the password that opened it', async () => {
    const { reader, workers } = setup();
    const locked = reader.ask(open());
    answer(workers[0], { state: 'locked', id: doc, name: 'Lease.pdf' });
    assert.equal((await locked).state, 'locked');
    const unlock: Extract<ReaderAsk, { do: 'unlock' }> = {
      do: 'unlock',
      doc,
      path: `/files/${doc}.pdf`,
      password: 'right',
    };
    const wrong = reader.ask({ ...unlock, password: 'wrong' });
    answer(workers[0], { state: 'locked', id: doc, name: 'Lease.pdf' });
    assert.equal((await wrong).state, 'locked');
    const right = reader.ask(unlock);
    answer(workers[0], ready());
    assert.equal((await right).state, 'ready');
    workers[0].crash();
    const page = reader.ask(picture(0));
    assert.deepEqual(workers[1].last.ask, unlock);
    answer(workers[1], ready());
    answer(workers[1], drawn);
    await page;
  });

  test('a worker whose engine won’t load fails what waits', async () => {
    const { reader, workers } = setup();
    const one = reader.ask(open());
    const two = reader.ask(open(other));
    workers[0].say({
      type: 'unavailable',
      message: 'Offlane’s PDF engine couldn’t start.',
    });
    await assert.rejects(one, /engine couldn’t start/);
    await assert.rejects(two, /engine couldn’t start/);
  });

  test('an ask it can’t check never reaches a worker', async () => {
    const { reader, workers } = setup();
    for (const bad of [
      { do: 'eval', doc },
      { ...picture(0), doc: 'x' },
      { ...picture(0), width: 1000 },
    ]) {
      await assert.rejects(reader.ask(bad as ReaderAsk), /can’t read this PDF/);
    }
    await assert.rejects(
      reader.ask(picture(0), { priority: 7 as 0 }),
      /can’t read/,
    );
    assert.equal(workers.length, 0);
  });

  test('a worker that can’t be started fails the ask that needed it', async () => {
    const { workers, fork } = fakeForks();
    let starts = 0;
    const reader = new PdfReader({
      fork: () => {
        if (starts++ > 0) throw new Error('no such file');
        return fork();
      },
    });
    const first = reader.ask(open());
    answer(workers[0], ready());
    await first;
    workers[0].crash();
    // The document must be opened again first, in a worker that won't start.
    await assert.rejects(reader.ask(picture(0)), /Something went wrong/);
    await assert.rejects(reader.ask(picture(1)), /Something went wrong/);
    assert.equal(starts, 3);
  });

  test('everything ends on quit', async () => {
    const { reader, workers } = await opened();
    const one = reader.ask(picture(1));
    const two = reader.ask(picture(2));
    reader.stop();
    await assert.rejects(one, /Cancelled/);
    await assert.rejects(two, /Cancelled/);
    assert.ok(workers[0].killed);
    await assert.rejects(reader.ask(picture(3)), /Cancelled/);
    assert.equal(workers.length, 1);
  });
});
