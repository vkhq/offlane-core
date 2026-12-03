// Main serving pictures of pages over pdf://: what is refused, alike, as not
// found; what is kept and for how long; the same picture asked for twice;
// pictures no longer wanted; the order they are drawn in; and a reader that
// crashes part way.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { PdfDocs, type OpenDoc } from '../../../src/pdf/docs';
import {
  CANCELLED,
  PAGE_NOT_DRAWN,
  type PagePicture,
  PdfError,
  type ReaderAsk,
} from '../../../src/pdf/messages';
import {
  PdfPictures,
  PictureCache,
  type PicturesDeps,
} from '../../../src/pdf/pictures';
import type { WorkerHandle } from '../../../src/pdf/pool';
import { type AskOptions, PdfReader } from '../../../src/pdf/reader';
import { serveReader } from '../../../src/pdf/worker/serve';
import { localOwner, type OwnerKey } from '../../../shared/core/owner';
import {
  type PagePicture as AskedPicture,
  type PageWidth,
  pageUrl,
} from '../../../shared/pdf/pageUrl';
import type { PdfOpened } from '../../../shared/pdf/types';
import * as made from './documents';
import { type FakeWorker, fakeForks, tick } from './fakeWorker';

const doc = 'doc_aaaaaaaaaaaaaaaa';
const other = 'doc_bbbbbbbbbbbbbbbb';
const mine = localOwner(1);
const theirs = localOwner(2);

/** The URL of a picture, the app's way, with anything not given as the
 *  usual. */
const url = (picture: Partial<AskedPicture> = {}) =>
  pageUrl(
    {
      id: doc,
      page: 0,
      width: 160,
      version: 1,
      priority: 'visible',
      ...picture,
    },
    'pdf://doc/',
  );

const drawn = (size = 2, type: PagePicture['type'] = 'image/jpeg') =>
  ({
    type,
    width: 160,
    bytes: new Uint8Array(size).fill(7),
  }) satisfies PagePicture;

/** An ask the fake reader was given, and how to answer it. */
interface Asked {
  ask: ReaderAsk;
  options: AskOptions;
  resolve: (picture: PagePicture) => void;
  reject: (error: Error) => void;
}

/** Open documents, as main keeps them, and a reader that waits to be told
 *  what to answer. */
function setUp(deps: Partial<PicturesDeps> = {}) {
  const open = new Map<string, OpenDoc & { owner: OwnerKey }>([
    [
      doc,
      {
        owner: mine,
        path: '/x',
        version: 1,
        locked: false,
        token: 'token-a',
        pages: 3,
      },
    ],
    [
      other,
      {
        owner: theirs,
        path: '/y',
        version: 1,
        locked: false,
        token: 'token-a',
        pages: 3,
      },
    ],
  ]);
  const asks: Asked[] = [];
  const pictures = new PdfPictures({
    docs: () => ({
      find: (owner, id) => {
        const found = open.get(id as string);
        return found && found.owner === owner ? found : null;
      },
    }),
    reader: () => ({
      ask: ((ask: ReaderAsk, options: AskOptions = {}) =>
        new Promise<PagePicture>((resolve, reject) => {
          const asked = { ask, options, resolve, reject };
          asks.push(asked);
          options.signal?.addEventListener('abort', () =>
            reject(new PdfError(CANCELLED)),
          );
        })) as PdfReader['ask'],
    }),
    ...deps,
  });
  return { pictures, open, asks };
}

const get = (
  pictures: PdfPictures,
  address: string,
  owner: OwnerKey | null = mine,
  signal?: AbortSignal,
) => pictures.serve({ url: address, method: 'GET', signal }, owner);

describe('pictures that aren’t there', () => {
  test('anything that doesn’t name a picture of a page the window has is not found', async () => {
    const { pictures, open, asks } = setUp();
    open.set('doc_cccccccccccccccc', {
      owner: mine,
      path: '/z',
      version: 1,
      locked: true,
      token: 'token-a',
      pages: 0,
    });
    const refused = [
      'pdf://doc/nonsense',
      url().replace('pdf://', 'media://'),
      url().replace('w=160', 'w=161'),
      url().replace('w=160', 'w=0160'),
      url().replace('p=visible', 'p=0'),
      url() + '&x=1',
      url({ id: 'doc_zzzzzzzzzzzzzzzz' }),
      url({ page: 3 }),
      url({ version: 2 }),
      url({ version: 0 }),
      url({ id: other }),
      url({ id: 'doc_cccccccccccccccc' }),
    ];
    for (const address of refused) {
      const response = await get(pictures, address);
      assert.equal(response.status, 404, address);
      assert.equal(response.headers.get('Cache-Control'), 'no-store');
      assert.equal(await response.text(), '');
    }
    assert.equal((await get(pictures, url(), null)).status, 404);
    assert.equal(asks.length, 0, 'nothing was drawn');
  });

  test('only pictures are asked for', async () => {
    const { pictures, asks } = setUp();
    const response = await pictures.serve({ url: url(), method: 'POST' }, mine);
    assert.equal(response.status, 405);
    assert.equal(asks.length, 0);
  });
});

describe('serving a picture', () => {
  test('a picture is drawn by the reader and served as it is, never to be stored', async () => {
    const { pictures, asks } = setUp();
    const answer = get(
      pictures,
      url({ page: 2, width: 640, priority: 'near' }),
    );
    await tick();
    assert.equal(asks.length, 1);
    assert.deepEqual(asks[0].ask, { do: 'picture', doc, page: 2, width: 640 });
    assert.equal(asks[0].options.priority, 1);
    asks[0].resolve(drawn(5, 'image/png'));
    const response = await answer;
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Content-Type'), 'image/png');
    assert.equal(response.headers.get('Cache-Control'), 'no-store');
    assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
    assert.deepEqual(
      new Uint8Array(await response.arrayBuffer()),
      new Uint8Array(5).fill(7),
    );
  });

  test('each priority word is the reader’s number', async () => {
    const { pictures, asks } = setUp();
    for (const priority of ['visible', 'near', 'rest'] as const)
      void get(pictures, url({ priority, page: 1 }));
    await tick();
    assert.deepEqual(
      asks.map((asked) => asked.options.priority),
      [0, 1, 2],
    );
  });

  test('a picture drawn once is kept, and served again without drawing', async () => {
    const { pictures, asks } = setUp();
    const first = get(pictures, url());
    await tick();
    asks[0].resolve(drawn());
    assert.equal((await first).status, 200);
    // Asked for at another priority, it is still the same picture.
    const again = await get(pictures, url({ priority: 'rest' }));
    assert.equal(again.status, 200);
    assert.equal(asks.length, 1);
    assert.equal(pictures.counts.count, 1);
  });

  test('a picture kept is still only for the window that has its PDF', async () => {
    const { pictures, asks } = setUp();
    const first = get(pictures, url());
    await tick();
    asks[0].resolve(drawn());
    await first;
    assert.equal((await get(pictures, url(), theirs)).status, 404);
  });

  test('the same picture asked for twice at once is drawn once', async () => {
    const { pictures, asks } = setUp();
    const one = get(pictures, url());
    const two = get(pictures, url());
    await tick();
    assert.equal(asks.length, 1);
    asks[0].resolve(drawn());
    assert.equal((await one).status, 200);
    assert.equal((await two).status, 200);
  });

  test('a picture that can’t be drawn is a server error, and a reader that is down is unavailable', async () => {
    const { pictures, asks } = setUp();
    const broken = get(pictures, url({ page: 1 }));
    const busy = get(pictures, url({ page: 2 }));
    await tick();
    asks[0].reject(new PdfError(PAGE_NOT_DRAWN));
    asks[1].reject(new PdfError('Offlane’s PDF reader stopped working.'));
    assert.equal((await broken).status, 500);
    assert.equal((await busy).status, 503);
    assert.equal(pictures.counts.count, 0, 'failures aren’t kept');
  });

  test('a PDF closed or opened again while its picture is drawn is not found, and nothing is kept', async () => {
    const { pictures, open, asks } = setUp();
    const closed = get(pictures, url());
    await tick();
    open.delete(doc);
    asks[0].resolve(drawn());
    assert.equal((await closed).status, 404);

    open.set(doc, {
      owner: mine,
      path: '/x',
      version: 1,
      locked: false,
      token: 'token-a',
      pages: 3,
    });
    const reloaded = get(pictures, url({ page: 1 }));
    await tick();
    open.get(doc)!.version = 2;
    pictures.forget(doc);
    assert.equal(asks[1].options.signal?.aborted, true, 'the drawing stopped');
    assert.equal((await reloaded).status, 404);
    assert.equal(pictures.counts.count, 0);
    assert.equal(pictures.counts.drawing, 0);
  });

  test('closing a PDF lets go of its pictures, and no other’s', async () => {
    const { pictures, open, asks } = setUp();
    open.set(other, {
      owner: mine,
      path: '/y',
      version: 1,
      locked: false,
      token: 'token-a',
      pages: 3,
    });
    for (const id of [doc, other]) {
      const answer = get(pictures, url({ id }));
      await tick();
      asks.at(-1)!.resolve(drawn());
      await answer;
    }
    assert.equal(pictures.counts.count, 2);
    pictures.forget(doc);
    assert.equal(pictures.counts.count, 1);
    assert.equal((await get(pictures, url({ id: other }))).status, 200);
    assert.equal(asks.length, 2);
  });

  test('too many waiting at once are turned away until some are done', async () => {
    const { pictures, asks } = setUp({ maxWaiting: 2 });
    const waiting = [
      get(pictures, url({ page: 0 })),
      get(pictures, url({ page: 1 })),
    ];
    assert.equal((await get(pictures, url({ page: 2 }))).status, 503);
    await tick();
    for (const asked of asks) asked.resolve(drawn());
    await Promise.all(waiting);
    const later = get(pictures, url({ page: 2 }));
    await tick();
    asks.at(-1)!.resolve(drawn());
    assert.equal((await later).status, 200);
  });
});

describe('pictures no longer wanted', () => {
  test('one gone before it is asked for is never drawn', async () => {
    const { pictures, asks } = setUp();
    const stop = new AbortController();
    stop.abort();
    assert.equal((await get(pictures, url(), mine, stop.signal)).status, 503);
    await tick();
    assert.equal(asks.length, 0);
  });

  test('one gone while it is drawn tells the reader to stop', async () => {
    const { pictures, asks } = setUp();
    const stop = new AbortController();
    const answer = get(pictures, url(), mine, stop.signal);
    await tick();
    stop.abort();
    assert.notEqual((await answer).status, 200);
    assert.equal(asks[0].options.signal?.aborted, true);
    assert.equal(pictures.counts.drawing, 0);
  });

  test('one of two asking for the same picture going leaves it drawing for the other', async () => {
    const { pictures, asks } = setUp();
    const stop = new AbortController();
    const leaving = get(pictures, url(), mine, stop.signal);
    const staying = get(pictures, url());
    await tick();
    stop.abort();
    await leaving;
    assert.equal(asks[0].options.signal?.aborted, false);
    asks[0].resolve(drawn());
    assert.equal((await staying).status, 200);
  });
});

describe('the pictures kept', () => {
  test('those used least lately go first, past the limit', () => {
    const cache = new PictureCache(10);
    cache.put('a', doc, drawn(4));
    cache.put('b', doc, drawn(4));
    assert.ok(cache.get('a'));
    cache.put('c', doc, drawn(4));
    assert.equal(cache.get('b'), null);
    assert.ok(cache.get('a'));
    assert.ok(cache.get('c'));
    assert.deepEqual(cache.size, { count: 2, bytes: 8 });
  });

  test('one bigger than the limit is never kept, and pushes nothing out', () => {
    const cache = new PictureCache(10);
    cache.put('a', doc, drawn(4));
    cache.put('big', doc, drawn(11));
    assert.equal(cache.get('big'), null);
    assert.ok(cache.get('a'));
  });

  test('the same key twice is counted once', () => {
    const cache = new PictureCache(10);
    cache.put('a', doc, drawn(4));
    cache.put('a', doc, drawn(6));
    assert.deepEqual(cache.size, { count: 1, bytes: 6 });
  });

  test('a PDF’s pictures are forgotten together', () => {
    const cache = new PictureCache(100);
    cache.put('a', doc, drawn(4));
    cache.put('b', other, drawn(4));
    cache.put('c', doc, drawn(4));
    cache.forget(doc);
    assert.deepEqual(cache.size, { count: 1, bytes: 4 });
    assert.ok(cache.get('b'));
  });
});

describe('pictures through the reader', () => {
  /** The real reader over a fake worker, with `doc` opened in it. */
  async function withReader() {
    const { workers, fork } = fakeForks();
    const reader = new PdfReader({ fork });
    const opening = reader.ask({ do: 'open', doc, path: '/files/a.pdf' });
    await tick();
    const worker = workers[0];
    const opened: PdfOpened = { state: 'locked', id: doc, name: 'a.pdf' };
    worker.say({
      type: 'answer',
      id: worker.last.id,
      value: opened,
      memory: 1,
    });
    await opening;
    const { pictures } = setUp({ reader: () => reader });
    return { reader, workers, pictures };
  }

  const answer = (worker: FakeWorker, width: PageWidth = 160) =>
    worker.say({
      type: 'answer',
      id: worker.last.id,
      value: { type: 'image/jpeg', width, bytes: new Uint8Array([1, 2, 3]) },
      memory: 1,
    });

  /** The pages of the pictures a worker was asked for, in order. */
  const pagesAsked = (worker: FakeWorker) =>
    worker.got
      .filter((message) => message.type === 'ask')
      .map((message) => message.ask as ReaderAsk)
      .filter((ask) => ask.do === 'picture')
      .map((ask) => (ask as { page: number }).page);

  test('pictures on screen are drawn first, then those near, then the rest', async () => {
    const { workers, pictures } = await withReader();
    const worker = workers[0];
    const first = get(pictures, url({ page: 0, priority: 'rest' }));
    await tick();
    const rest = get(pictures, url({ page: 1, priority: 'rest' }));
    const near = get(pictures, url({ page: 2, priority: 'near' }));
    const visible = get(pictures, url({ page: 1, priority: 'visible' }));
    await tick();
    for (let i = 0; i < 4; i++) {
      answer(worker);
      await tick();
    }
    assert.deepEqual(pagesAsked(worker), [0, 1, 2, 1]);
    for (const response of await Promise.all([first, rest, near, visible]))
      assert.equal(response.status, 200);
  });

  test('a picture gone while waiting is never sent, and one gone while drawing is stopped', async () => {
    const { workers, pictures } = await withReader();
    const worker = workers[0];
    const drawing = new AbortController();
    const waiting = new AbortController();
    const one = get(pictures, url({ page: 0 }), mine, drawing.signal);
    await tick();
    const two = get(pictures, url({ page: 1 }), mine, waiting.signal);
    await tick();
    waiting.abort();
    drawing.abort();
    await Promise.all([one, two]);
    assert.deepEqual(pagesAsked(worker), [0]);
    assert.equal(worker.last.type, 'cancel');
    // The worker says it stopped; the next is then drawn as usual.
    worker.say({
      type: 'failed',
      id: worker.last.id,
      message: CANCELLED,
      memory: 1,
    });
    const three = get(pictures, url({ page: 2 }));
    await tick();
    assert.deepEqual(pagesAsked(worker), [0, 2]);
    answer(worker);
    assert.equal((await three).status, 200);
  });

  test('a crash while drawing is unavailable, and the next picture is drawn by a new worker', async () => {
    const { workers, pictures } = await withReader();
    const crashing = get(pictures, url({ page: 0 }));
    await tick();
    workers[0].crash();
    assert.equal((await crashing).status, 503);
    const next = get(pictures, url({ page: 1 }));
    await tick();
    assert.equal(workers.length, 2);
    // The document is opened again in the new worker, then drawn.
    const [first] = workers[1].got as { ask: ReaderAsk }[];
    assert.equal(first.ask.do, 'open');
    workers[1].say({
      type: 'answer',
      id: workers[1].last.id,
      value: { state: 'locked', id: doc, name: 'a.pdf' } satisfies PdfOpened,
      memory: 1,
    });
    await tick();
    answer(workers[1]);
    assert.equal((await next).status, 200);
  });
});

describe('pictures of real PDFs', () => {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-pictures-')));
  after(() => rmSync(dir, { recursive: true, force: true }));

  /** A reader whose worker is the worker's own code, in this process. */
  function inProcessWorker(): WorkerHandle {
    const events = new EventEmitter();
    const take = serveReader(
      (message) =>
        setImmediate(() => events.emit('message', structuredClone(message))),
      () => 1,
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

  test('an opened PDF’s pages are drawn for its window alone, and go when it is reopened or closed', async () => {
    const file = path.join(dir, 'Lease.pdf');
    writeFileSync(file, await made.text(3));
    const reader = new PdfReader({ fork: inProcessWorker });
    // Built as the app builds them: each tells the other.
    const docs: PdfDocs = new PdfDocs({
      reader: () => reader,
      resolve: (token) => (token === 'lease' ? file : null),
      changed: (id) => pictures.forget(id),
    });
    const pictures = new PdfPictures({
      docs: () => docs,
      reader: () => reader,
    });
    try {
      const opened = await docs.open(mine, 'lease');
      assert.equal(opened.state, 'ready');
      if (opened.state !== 'ready') return;
      const { id, version } = opened.info;
      const address = url({ id, version, page: 2, width: 320 });

      const response = await get(pictures, address);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Type'), 'image/jpeg');
      const bytes = new Uint8Array(await response.arrayBuffer());
      assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xd8]);
      assert.equal(pictures.counts.count, 1);

      assert.equal((await get(pictures, address, theirs)).status, 404);
      assert.equal(
        (await get(pictures, url({ id, version, page: 3 }))).status,
        404,
      );

      // Changed on disk and opened again: the old version's pictures go.
      writeFileSync(file, await made.text(4));
      const again = await docs.reload(mine, id);
      assert.equal(again.state, 'ready');
      assert.equal(pictures.counts.count, 0);
      assert.equal((await get(pictures, address)).status, 404);
      const newer = url({ id, version: version + 1, page: 3 });
      assert.equal((await get(pictures, newer)).status, 200);

      docs.close(mine, id);
      assert.equal(pictures.counts.count, 0);
      assert.equal((await get(pictures, newer)).status, 404);
    } finally {
      reader.stop();
    }
  });
});
