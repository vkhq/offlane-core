// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { HelperError } from '../../../src/helper/run';
import { LauncherDatabase } from '../../../src/launcher/database';
import {
  DB_FILE,
  type KeySealer,
  type LauncherDb,
  openLauncherDb,
} from '../../../src/launcher/db';
import type { Clock } from '../../../src/launcher/scheduler';
import {
  LOOK_AFTER_MS,
  LOOK_EVERY_MS,
  ScreenshotIndexer,
} from '../../../src/launcher/screenshots/indexer';
import {
  type QueueItem,
  type QueueSource,
  type ReadOutcome,
  type ReadPicture,
  ReadQueue,
} from '../../../src/launcher/screenshots/queue';
import { pictureReader } from '../../../src/launcher/screenshots/read';
import { ScreenshotIndex } from '../../../src/launcher/screenshots/store';
import {
  ENGINE_WAIT_MS,
  type FoundCapture,
  RETRY_AFTER_MS,
  type TextEngine,
  captureKind,
  scanChanges,
} from '../../../shared/launcher/screenshots';

const root = mkdtempSync(path.join(tmpdir(), 'screenshots-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

/** Stands in for safeStorage: reversible, and its output isn't the input. */
const sealer: KeySealer = {
  encrypt: async (text) =>
    Buffer.from(`sealed:${Buffer.from(text).toString('base64')}`),
  decrypt: async (data) => {
    const text = data.toString();
    if (!text.startsWith('sealed:')) throw new Error('not ours');
    return Buffer.from(text.slice(7), 'base64').toString();
  },
};

async function openDb(dir: string): Promise<LauncherDb> {
  const opened = await openLauncherDb(dir, sealer);
  assert.ok(opened.ok, opened.ok ? '' : opened.message);
  return opened.db;
}

/** Every byte of the database's files, the log too. */
const onDisk = (dir: string) =>
  Buffer.concat(
    readdirSync(dir)
      .filter((name) => name.startsWith(DB_FILE))
      .map((name) => readFileSync(path.join(dir, name))),
  );

const t0 = Date.UTC(2026, 11, 7, 12);
const MINUTE = 60_000;

const capture = (
  file: string,
  over: Partial<FoundCapture> = {},
): FoundCapture => ({
  path: file,
  kind: captureKind(file) ?? 'picture',
  created: t0,
  modified: t0,
  size: 100,
  ...over,
});

const add = (index: ScreenshotIndex, ...found: FoundCapture[]) =>
  index.apply({ added: found, moved: [], changed: [], removed: [] });

const names = (index: ScreenshotIndex, request: unknown = {}) =>
  index.page(request).items.map((item) => item.name);

/** Lets promises that are ready run. */
const settle = async () => {
  for (let turn = 0; turn < 5; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

/** A clock that moves only when told, running what comes due in order. */
class FakeClock implements Clock {
  time = t0;
  private waits: { at: number; run: () => void }[] = [];

  now = () => this.time;

  wait = (ms: number, then: () => void) => {
    const one = { at: this.time + ms, run: then };
    this.waits.push(one);
    return () => {
      this.waits = this.waits.filter((other) => other !== one);
    };
  };

  get waiting(): number {
    return this.waits.length;
  }

  async advance(ms: number): Promise<void> {
    const end = this.time + ms;
    for (;;) {
      const due = this.waits
        .filter((one) => one.at <= end)
        .sort((a, b) => a.at - b.at)[0];
      if (!due) break;
      this.waits = this.waits.filter((one) => one !== due);
      this.time = Math.max(this.time, due.at);
      due.run();
      await settle();
    }
    this.time = end;
    await settle();
  }
}

/** A source of pictures kept in memory, which notes what it was told. */
class ListSource implements QueueSource {
  readonly doneWith: { id: number; text: string; engine: TextEngine }[] = [];
  readonly failedIds: number[] = [];
  private held = new Map<number, number>();

  constructor(private items: QueueItem[]) {}

  next(now: number): QueueItem | null {
    return (
      this.items.find((item) => (this.held.get(item.id) ?? 0) <= now) ?? null
    );
  }

  nextDue(): number | null {
    const dues = this.items.map((item) => this.held.get(item.id) ?? 0);
    return dues.length > 0 ? Math.min(...dues) : null;
  }

  done(item: QueueItem, text: string, engine: TextEngine): void {
    this.items = this.items.filter((one) => one.id !== item.id);
    this.doneWith.push({ id: item.id, text, engine });
  }

  failed(item: QueueItem, now: number): void {
    this.failedIds.push(item.id);
    this.held.set(item.id, now + MINUTE);
  }
}

const item = (id: number): QueueItem => ({
  id,
  file: `/d/${id}.png`,
  stamp: 1,
});

const readAs =
  (text: (file: string) => string): ReadPicture =>
  async (file) => ({ ok: true, text: text(file), engine: 'macos' });

describe('the index of screenshots', () => {
  test('a picture waits to be read, and a recording is found by its name at once', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(
      index,
      capture('/d/Screenshot One.png'),
      capture('/d/Screen Recording Demo.mov', { created: t0 + 1 }),
    );
    assert.deepEqual(index.counts(), {
      pictures: 1,
      recordings: 1,
      waiting: 1,
      failed: 0,
    });
    assert.deepEqual(names(index, { query: 'demo' }), [
      'Screen Recording Demo.mov',
    ]);
    const [recording, picture] = index.page({}).items;
    assert.equal(recording.state, 'read');
    assert.equal(recording.kind, 'recording');
    assert.equal(picture.state, 'waiting');
    assert.equal(picture.path, '/d/Screenshot One.png');
    assert.equal(picture.created, t0);
    assert.equal(picture.size, 100);
    // Only a picture is ever handed to the queue.
    assert.equal(index.next(t0)?.file, '/d/Screenshot One.png');
    index.close();
    db.close();
  });

  test('what was read is found by its words, and by the picture’s name', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(
      index,
      capture('/d/receipt.png', { created: t0 + 2 }),
      capture('/d/chat.png', { created: t0 + 1 }),
    );
    const first = index.next(t0);
    assert.equal(first?.file, '/d/receipt.png');
    index.done(first!, 'Café Crème\nTotal due 42.00', 'macos');
    const second = index.next(t0);
    assert.equal(second?.file, '/d/chat.png');
    index.done(second!, 'See you at the café tomorrow', 'tesseract');

    // The start of a word, every word typed, and accents don't matter.
    assert.deepEqual(names(index, { query: 'tot' }), ['receipt.png']);
    assert.deepEqual(names(index, { query: 'cafe' }), [
      'receipt.png',
      'chat.png',
    ]);
    assert.deepEqual(names(index, { query: 'cafe tomorrow' }), ['chat.png']);
    assert.deepEqual(names(index, { query: 'cafe nowhere' }), []);
    assert.deepEqual(names(index, { query: 'receipt' }), ['receipt.png']);
    // Nothing typed is taken for the search's own syntax.
    assert.deepEqual(names(index, { query: '"cafe" OR *' }), []);
    assert.deepEqual(names(index, { query: '***' }), [
      'receipt.png',
      'chat.png',
    ]);
    assert.equal(index.text(first!.id), 'Café Crème\nTotal due 42.00');
    assert.equal(index.text(9999), null);
    assert.equal(index.text(Number.NaN), null);
    assert.deepEqual(index.counts(), {
      pictures: 2,
      recordings: 0,
      waiting: 0,
      failed: 0,
    });
    assert.equal(index.next(t0), null);
    index.close();
    db.close();
  });

  test('neither a path nor a picture’s text is plain on disk', async () => {
    const dir = newDir();
    const db = await openDb(dir);
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/PrivateFolderName/statement.png'));
    index.done(index.next(t0)!, 'AccountNumber 12345678', 'macos');
    index.close();
    db.close();
    const bytes = onDisk(dir);
    assert.equal(bytes.includes('PrivateFolderName'), false);
    assert.equal(bytes.includes('statement'), false);
    assert.equal(bytes.includes('AccountNumber'), false);
  });

  test('opened again, it finds what was read before', async () => {
    const dir = newDir();
    const db = await openDb(dir);
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/a.png'));
    index.done(index.next(t0)!, 'quarterly figures', 'macos');
    index.close();
    db.close();
    const again = await openDb(dir);
    const reopened = new ScreenshotIndex(again);
    assert.deepEqual(names(reopened, { query: 'quarterly' }), ['a.png']);
    assert.deepEqual(names(reopened, { query: 'a' }), ['a.png']);
    reopened.close();
    again.close();
  });

  test('a deleted file leaves the index, with its text', async () => {
    const dir = newDir();
    const db = await openDb(dir);
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/keep.png'), capture('/d/gone.png'));
    for (let picked = index.next(t0); picked; picked = index.next(t0)) {
      index.done(picked, 'shared words here', 'macos');
    }
    const gone = index.known().find((one) => one.path === '/d/gone.png')!;
    index.apply(
      scanChanges(index.known(), [capture('/d/keep.png')], new Set()),
    );
    assert.deepEqual(names(index), ['keep.png']);
    assert.deepEqual(names(index, { query: 'shared' }), ['keep.png']);
    assert.deepEqual(names(index, { query: 'gone' }), []);
    assert.equal(index.text(gone.id), null);
    assert.equal(index.counts().pictures, 1);
    index.close();
    db.close();
  });

  test('a renamed file keeps its text, and is found by its new name only', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/Screenshot.png', { size: 77 }));
    index.done(index.next(t0)!, 'boarding pass', 'macos');
    index.apply(
      scanChanges(
        index.known(),
        [capture('/e/flight.png', { size: 77, modified: t0 + 5 })],
        new Set(),
      ),
    );
    assert.deepEqual(names(index, { query: 'boarding' }), ['flight.png']);
    assert.deepEqual(names(index, { query: 'flight' }), ['flight.png']);
    assert.deepEqual(names(index, { query: 'screenshot' }), []);
    assert.equal(index.page({}).items[0].path, '/e/flight.png');
    // It isn't read again.
    assert.equal(index.next(t0), null);
    index.close();
    db.close();
  });

  test('a file written again loses its text and waits to be read', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/a.png'));
    index.done(index.next(t0)!, 'old words', 'macos');
    index.apply(
      scanChanges(
        index.known(),
        [capture('/d/a.png', { modified: t0 + 9, size: 5 })],
        new Set(),
      ),
    );
    assert.deepEqual(names(index, { query: 'old' }), []);
    assert.deepEqual(names(index, { query: 'a' }), ['a.png']);
    assert.equal(index.page({}).items[0].state, 'waiting');
    assert.equal(index.next(t0)?.stamp, t0 + 9);
    index.close();
    db.close();
  });

  test('text read from a picture since replaced or deleted isn’t kept', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/a.png'), capture('/d/b.png', { created: t0 - 1 }));
    const a = index.next(t0)!;
    index.apply(
      scanChanges(
        index.known(),
        [capture('/d/a.png', { modified: t0 + 9 })],
        new Set(),
      ),
    );
    index.done(a, 'stale words', 'macos');
    index.failed(a, t0);
    assert.deepEqual(names(index, { query: 'stale' }), []);
    assert.equal(index.page({}).items[0].state, 'waiting');
    assert.equal(index.next(t0)?.stamp, t0 + 9);
    index.close();
    db.close();
  });

  test('the same path found twice is kept once', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/a.png'));
    add(index, capture('/d/a.png'));
    assert.equal(index.counts().pictures, 1);
    index.close();
    db.close();
  });

  test('pictures are read newest first', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(
      index,
      capture('/d/old.png', { created: t0 - 10 }),
      capture('/d/new.png', { created: t0 + 10 }),
      capture('/d/mid.png', { created: t0 }),
      capture('/d/film.mov', { created: t0 + 20 }),
    );
    const order: string[] = [];
    for (let picked = index.next(t0); picked; picked = index.next(t0)) {
      order.push(picked.file);
      index.done(picked, '', 'macos');
    }
    assert.deepEqual(order, ['/d/new.png', '/d/mid.png', '/d/old.png']);
    index.close();
    db.close();
  });

  test('one that can’t be read waits longer each time, then is given up on', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/bad.png'));
    let now = t0;
    for (const wait of RETRY_AFTER_MS) {
      const picked = index.next(now)!;
      assert.ok(picked, `tried again after ${wait} ms`);
      index.failed(picked, now);
      // Not before its time, and it is what the queue would wake for.
      assert.equal(index.next(now + wait - 1), null);
      assert.equal(index.nextDue(), now + wait);
      now += wait;
    }
    index.failed(index.next(now)!, now);
    assert.equal(index.next(now + 365 * 24 * 60 * MINUTE), null);
    assert.equal(index.nextDue(), null);
    assert.deepEqual(index.counts(), {
      pictures: 1,
      recordings: 0,
      waiting: 0,
      failed: 1,
    });
    assert.equal(index.page({}).items[0].state, 'failed');
    // Its file written again, it is tried afresh.
    index.apply(
      scanChanges(
        index.known(),
        [capture('/d/bad.png', { modified: t0 + 1 })],
        new Set(),
      ),
    );
    assert.equal(index.next(now)?.file, '/d/bad.png');
    index.close();
    db.close();
  });

  test('one held back doesn’t hold the others back', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(
      index,
      capture('/d/bad.png', { created: t0 + 5 }),
      capture('/d/good.png'),
    );
    index.failed(index.next(t0)!, t0);
    assert.equal(index.next(t0)?.file, '/d/good.png');
    index.close();
    db.close();
  });

  test('pages run newest first, without a capture twice or missed', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    // Several taken in the same millisecond, as a burst is.
    add(
      index,
      ...Array.from({ length: 7 }, (_, n) =>
        capture(`/d/shot ${n}.png`, { created: t0 + Math.floor(n / 3) }),
      ),
    );
    const seen: string[] = [];
    let cursor: string | undefined;
    let pages = 0;
    do {
      const page = index.page({ limit: 3, cursor });
      pages += 1;
      assert.ok(page.items.length <= 3);
      seen.push(...page.items.map((one) => one.name));
      cursor = page.next ?? undefined;
    } while (cursor);
    assert.equal(pages, 3);
    assert.deepEqual(seen, [
      'shot 6.png',
      'shot 5.png',
      'shot 4.png',
      'shot 3.png',
      'shot 2.png',
      'shot 1.png',
      'shot 0.png',
    ]);
    // A page that ends exactly at the last one says there is no more.
    assert.equal(index.page({ limit: 7 }).next, null);
    index.close();
    db.close();
  });

  test('a search and a kind are paged the same way', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(
      index,
      ...Array.from({ length: 6 }, (_, n) =>
        capture(n % 2 ? `/d/meeting ${n}.mov` : `/d/meeting ${n}.png`, {
          created: t0 + n,
        }),
      ),
      capture('/d/other.png', { created: t0 + 99 }),
    );
    const first = index.page({ query: 'meeting', kind: 'picture', limit: 2 });
    assert.deepEqual(
      first.items.map((one) => one.name),
      ['meeting 4.png', 'meeting 2.png'],
    );
    const second = index.page({
      query: 'meeting',
      kind: 'picture',
      limit: 2,
      cursor: first.next!,
    });
    assert.deepEqual(
      second.items.map((one) => one.name),
      ['meeting 0.png'],
    );
    assert.equal(second.next, null);
    assert.deepEqual(names(index, { kind: 'recording' }), [
      'meeting 5.mov',
      'meeting 3.mov',
      'meeting 1.mov',
    ]);
  });

  test('a page request that isn’t one is refused', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    assert.throws(() => index.page({ cursor: 'nonsense' }));
    assert.throws(() => index.page({ limit: 0 }));
    assert.throws(() => index.page({ kind: 'everything' }));
    index.close();
    db.close();
  });

  test('cleared, nothing of any capture is left', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/a.png'), capture('/d/b.mov'));
    index.done(index.next(t0)!, 'some words', 'macos');
    index.clear();
    assert.deepEqual(index.page({}), { items: [], next: null });
    assert.deepEqual(names(index, { query: 'some' }), []);
    assert.deepEqual(index.known(), []);
    const { n } = db.sql
      .prepare('SELECT count(*) AS n FROM screenshot')
      .get() as { n: number };
    assert.equal(n, 0);
    index.close();
    db.close();
  });

  test('closed, it has nothing for the queue and takes nothing from it', async () => {
    const db = await openDb(newDir());
    const index = new ScreenshotIndex(db);
    add(index, capture('/d/a.png'));
    const picked = index.next(t0)!;
    index.close();
    db.close();
    assert.equal(index.next(t0), null);
    assert.equal(index.nextDue(), null);
    index.done(picked, 'late', 'macos');
    index.failed(picked, t0);
  });
});

describe('the queue pictures are read on', () => {
  test('reads one picture at a time, in the source’s order', async () => {
    const source = new ListSource([item(1), item(2), item(3)]);
    let atOnce = 0;
    let most = 0;
    const queue = new ReadQueue({
      pauseMs: 0,
      read: async (file) => {
        atOnce += 1;
        most = Math.max(most, atOnce);
        await settle();
        atOnce -= 1;
        return { ok: true, text: `text of ${file}`, engine: 'macos' };
      },
    });
    queue.addSource(source);
    queue.start();
    await queue.idle();
    assert.equal(most, 1);
    assert.deepEqual(source.doneWith, [
      { id: 1, text: 'text of /d/1.png', engine: 'macos' },
      { id: 2, text: 'text of /d/2.png', engine: 'macos' },
      { id: 3, text: 'text of /d/3.png', engine: 'macos' },
    ]);
    queue.stop();
  });

  test('reads nothing until it is started', async () => {
    const source = new ListSource([item(1)]);
    const queue = new ReadQueue({ pauseMs: 0, read: readAs(() => 'x') });
    queue.addSource(source);
    queue.poke();
    await queue.idle();
    assert.deepEqual(source.doneWith, []);
  });

  test('pauses after each picture', async () => {
    const clock = new FakeClock();
    const source = new ListSource([item(1), item(2)]);
    const queue = new ReadQueue({
      clock,
      pauseMs: 500,
      read: readAs(() => 'x'),
    });
    queue.addSource(source);
    queue.start();
    await settle();
    assert.equal(source.doneWith.length, 1);
    await clock.advance(499);
    assert.equal(source.doneWith.length, 1);
    await clock.advance(1);
    assert.equal(source.doneWith.length, 2);
    queue.stop();
    await queue.idle();
  });

  test('a picture that can’t be read is tried again when its source says', async () => {
    const clock = new FakeClock();
    const source = new ListSource([item(1), item(2)]);
    let bad = true;
    const queue = new ReadQueue({
      clock,
      pauseMs: 0,
      read: async (file) =>
        bad && file === '/d/1.png'
          ? { ok: false, blame: 'picture' }
          : { ok: true, text: 'x', engine: 'macos' },
    });
    queue.addSource(source);
    queue.start();
    await queue.idle();
    // The other one was read meanwhile, and the bad one only once.
    assert.deepEqual(source.failedIds, [1]);
    assert.deepEqual(
      source.doneWith.map((one) => one.id),
      [2],
    );
    bad = false;
    await clock.advance(MINUTE - 1);
    assert.equal(source.doneWith.length, 1);
    await clock.advance(1);
    await queue.idle();
    assert.deepEqual(
      source.doneWith.map((one) => one.id),
      [2, 1],
    );
    queue.stop();
  });

  test('a read that throws counts against the picture', async () => {
    const source = new ListSource([item(1)]);
    const queue = new ReadQueue({
      clock: new FakeClock(),
      pauseMs: 0,
      read: async () => {
        throw new Error('broken');
      },
    });
    queue.addSource(source);
    queue.start();
    await queue.idle();
    assert.deepEqual(source.failedIds, [1]);
    queue.stop();
  });

  test('with no engine, nothing is read for a while, and no picture is blamed', async () => {
    const clock = new FakeClock();
    const source = new ListSource([item(1), item(2)]);
    let engine = false;
    let reads = 0;
    const queue = new ReadQueue({
      clock,
      pauseMs: 0,
      read: async (): Promise<ReadOutcome> => {
        reads += 1;
        return engine
          ? { ok: true, text: 'x', engine: 'tesseract' }
          : { ok: false, blame: 'engine' };
      },
    });
    queue.addSource(source);
    queue.start();
    await queue.idle();
    assert.equal(reads, 1);
    // Something new to read doesn't cut the wait short.
    queue.poke();
    await queue.idle();
    assert.equal(reads, 1);
    // Each wait is longer than the last, until the longest.
    await clock.advance(ENGINE_WAIT_MS[0] - 1);
    assert.equal(reads, 1);
    await clock.advance(1);
    assert.equal(reads, 2);
    await clock.advance(ENGINE_WAIT_MS[1] - 1);
    assert.equal(reads, 2);
    await clock.advance(1);
    assert.equal(reads, 3);
    await clock.advance(ENGINE_WAIT_MS[2]);
    assert.equal(reads, 4);
    await clock.advance(ENGINE_WAIT_MS[2]);
    assert.equal(reads, 5);
    assert.equal(source.failedIds.length, 0);
    assert.equal(source.doneWith.length, 0);
    // An engine is there now: both are read without waiting.
    engine = true;
    queue.retryEngines();
    await queue.idle();
    assert.deepEqual(
      source.doneWith.map((one) => one.id),
      [1, 2],
    );
    queue.stop();
  });

  test('stopped, the picture being read is left waiting, and read once started again', async () => {
    const source = new ListSource([item(1)]);
    const signals: AbortSignal[] = [];
    let hang = true;
    const queue = new ReadQueue({
      pauseMs: 0,
      read: (_file, signal) => {
        signals.push(signal);
        if (!hang) {
          return Promise.resolve({ ok: true, text: 'x', engine: 'macos' });
        }
        return new Promise((resolve) => {
          signal.addEventListener('abort', () =>
            resolve({ ok: false, blame: 'picture' }),
          );
        });
      },
    });
    queue.addSource(source);
    queue.start();
    await settle();
    assert.equal(signals.length, 1);
    queue.stop();
    assert.equal(signals[0].aborted, true);
    hang = false;
    // Started again before the stopped read has ended.
    queue.start();
    await queue.idle();
    assert.deepEqual(source.failedIds, []);
    assert.deepEqual(
      source.doneWith.map((one) => one.id),
      [1],
    );
    queue.stop();
  });

  test('stopped during a pause, it reads no more', async () => {
    const clock = new FakeClock();
    const source = new ListSource([item(1), item(2)]);
    const queue = new ReadQueue({
      clock,
      pauseMs: 500,
      read: readAs(() => 'x'),
    });
    queue.addSource(source);
    queue.start();
    await settle();
    queue.stop();
    await queue.idle();
    await clock.advance(10_000);
    assert.equal(source.doneWith.length, 1);
    assert.equal(clock.waiting, 0);
  });

  test('sources are asked in the order they were added, and one taken away is left alone', async () => {
    const first = new ListSource([item(1)]);
    const second = new ListSource([item(2)]);
    const third = new ListSource([item(3)]);
    const order: string[] = [];
    const queue = new ReadQueue({
      pauseMs: 0,
      read: async (file) => {
        order.push(file);
        return { ok: true, text: 'x', engine: 'macos' };
      },
    });
    queue.addSource(first);
    queue.addSource(second);
    const remove = queue.addSource(third);
    remove();
    queue.start();
    await queue.idle();
    assert.deepEqual(order, ['/d/1.png', '/d/2.png']);
    assert.deepEqual(third.doneWith, []);
    queue.stop();
  });

  test('something new is read when the queue is told of it', async () => {
    const items = [item(1)];
    const source = new ListSource(items);
    const queue = new ReadQueue({ pauseMs: 0, read: readAs(() => 'x') });
    queue.addSource(source);
    queue.start();
    await queue.idle();
    const more = new ListSource([item(5)]);
    queue.addSource(more);
    await queue.idle();
    assert.deepEqual(
      more.doneWith.map((one) => one.id),
      [5],
    );
    queue.stop();
  });
});

describe('reading a picture’s text', () => {
  const lines = (...texts: string[]) => ({
    pages: [
      {
        lines: texts.map((text) => ({
          text,
          box: [0, 0, 1, 1] as [number, number, number, number],
          confidence: 0.9,
        })),
        language: 'en',
      },
    ],
  });
  const signal = () => new AbortController().signal;

  test('macOS’s engine is asked first, and its text kept', async () => {
    const asked: string[] = [];
    const read = pictureReader(async (engine, file) => {
      asked.push(`${engine} ${file}`);
      return lines('Hello', 'there');
    });
    assert.deepEqual(await read('/d/a.png', signal()), {
      ok: true,
      text: 'Hello\nthere',
      engine: 'macos',
    });
    assert.deepEqual(asked, ['macos /d/a.png']);
  });

  test('Tesseract reads where macOS’s engine can’t be used', async () => {
    const asked: TextEngine[] = [];
    const read = pictureReader(async (engine) => {
      asked.push(engine);
      if (engine === 'macos') {
        throw new HelperError('unsupported-os', 'Not here.');
      }
      return lines('From Tesseract');
    });
    assert.deepEqual(await read('/d/a.png', signal()), {
      ok: true,
      text: 'From Tesseract',
      engine: 'tesseract',
    });
    assert.deepEqual(asked, ['macos', 'tesseract']);
  });

  test('Tesseract reads where macOS’s engine failed on the picture', async () => {
    const read = pictureReader(async (engine) => {
      if (engine === 'macos') throw new HelperError('failed', 'It broke.');
      return lines('Second try');
    });
    const outcome = await read('/d/a.png', signal());
    assert.deepEqual(outcome, {
      ok: true,
      text: 'Second try',
      engine: 'tesseract',
    });
  });

  test('a picture with no text is read all the same', async () => {
    const read = pictureReader(async () => lines());
    assert.deepEqual(await read('/d/a.png', signal()), {
      ok: true,
      text: '',
      engine: 'macos',
    });
  });

  test('with neither engine usable, no picture is at fault', async () => {
    const read = pictureReader(async (engine) => {
      if (engine === 'macos') {
        throw new HelperError('unsupported-os', 'Not here.');
      }
      throw new Error('Tesseract isn’t downloaded yet.');
    });
    assert.deepEqual(await read('/d/a.png', signal()), {
      ok: false,
      blame: 'engine',
    });
  });

  test('a picture one engine couldn’t open is at fault, with no other engine there', async () => {
    const read = pictureReader(async (engine) => {
      if (engine === 'macos') throw new HelperError('unreadable', 'No.');
      throw new Error('Tesseract isn’t downloaded yet.');
    });
    assert.deepEqual(await read('/d/a.png', signal()), {
      ok: false,
      blame: 'picture',
    });
  });

  test('once stopped, no other engine is tried', async () => {
    const stop = new AbortController();
    const asked: TextEngine[] = [];
    const read = pictureReader(async (engine) => {
      asked.push(engine);
      stop.abort();
      throw new HelperError('cancelled', 'Cancelled.');
    });
    const outcome = await read('/d/a.png', stop.signal);
    assert.equal(outcome.ok, false);
    assert.deepEqual(asked, ['macos']);
  });
});

/** A Mac's disk and Spotlight, as far as the indexer sees them. */
class FakeMac {
  readonly files = new Map<string, FoundCapture>();
  /** Paths Spotlight doesn't list although they are there. */
  readonly unlisted = new Set<string>();
  /** Spotlight can't be asked. */
  spotlightOff = false;
  folder = '/Users/someone/Desktop';
  finds = 0;
  watching: string[] = [];
  private changed: (() => void) | null = null;

  put(file: string, over: Partial<FoundCapture> = {}): void {
    this.files.set(file, capture(file, over));
  }

  find = async () => {
    this.finds += 1;
    if (this.spotlightOff) return null;
    return [...this.files.keys()].filter((file) => !this.unlisted.has(file));
  };

  stat = async (file: string) => this.files.get(file) ?? null;

  watch = (folder: string, changed: () => void) => {
    this.watching.push(folder);
    this.changed = changed;
    return () => {
      this.watching = this.watching.filter((one) => one !== folder);
      this.changed = null;
    };
  };

  /** Something changed in the watched folder. */
  touch(): void {
    this.changed?.();
  }
}

function setUp(dir = newDir(), using: KeySealer = sealer) {
  const mac = new FakeMac();
  const clock = new FakeClock();
  const read: string[] = [];
  const queue = new ReadQueue({
    clock,
    pauseMs: 0,
    read: async (file) => {
      read.push(file);
      return {
        ok: true,
        text: `words in ${path.basename(file)}`,
        engine: 'macos',
      };
    },
  });
  queue.start();
  const database = new LauncherDatabase({ dir, sealer: using });
  const indexer = new ScreenshotIndexer({
    database,
    queue,
    clock,
    find: mac.find,
    stat: mac.stat,
    folder: async () => mac.folder,
    watch: mac.watch,
  });
  const pageNames = (request: unknown = {}) =>
    indexer.page(request).items.map((one) => one.name);
  return { dir, mac, clock, read, queue, database, indexer, pageNames };
}

describe('keeping the index the same as the disk', () => {
  test('turned on, it finds every capture and reads the pictures', async () => {
    const { mac, read, queue, indexer, pageNames } = setUp();
    mac.put('/Users/someone/Desktop/Screenshot 1.png', { created: t0 + 1 });
    mac.put('/Volumes/Work/renamed-notes.png', { created: t0 + 2 });
    mac.put('/Users/someone/Desktop/Screen Recording.mov', { created: t0 });
    assert.equal(await indexer.start(), true);
    await queue.idle();
    assert.equal(indexer.isOn(), true);
    assert.deepEqual(read, [
      '/Volumes/Work/renamed-notes.png',
      '/Users/someone/Desktop/Screenshot 1.png',
    ]);
    assert.deepEqual(pageNames(), [
      'renamed-notes.png',
      'Screenshot 1.png',
      'Screen Recording.mov',
    ]);
    assert.deepEqual(pageNames({ query: 'words renamed' }), [
      'renamed-notes.png',
    ]);
    assert.deepEqual(pageNames({ query: 'recording' }), [
      'Screen Recording.mov',
    ]);
    assert.deepEqual(indexer.counts(), {
      pictures: 2,
      recordings: 1,
      waiting: 0,
      failed: 0,
    });
    const [first] = indexer.page({}).items;
    assert.equal(indexer.text(first.id), 'words in renamed-notes.png');
    assert.deepEqual(mac.watching, ['/Users/someone/Desktop']);
    await indexer.stop();
  });

  test('a new screenshot is found soon after the folder changes', async () => {
    const { mac, clock, queue, indexer, pageNames } = setUp();
    await indexer.start();
    assert.deepEqual(pageNames(), []);
    const finds = mac.finds;
    mac.put('/Users/someone/Desktop/New.png');
    mac.unlisted.add('/Users/someone/Desktop/New.png');
    mac.touch();
    mac.touch();
    await clock.advance(LOOK_AFTER_MS[0] - 1);
    assert.equal(mac.finds, finds);
    await clock.advance(1);
    // Spotlight hasn't listed it yet at the first look: it does later.
    assert.equal(mac.finds, finds + 1);
    assert.deepEqual(pageNames(), []);
    mac.unlisted.clear();
    await clock.advance(LOOK_AFTER_MS[1] - LOOK_AFTER_MS[0]);
    await queue.idle();
    assert.equal(mac.finds, finds + 2);
    assert.deepEqual(pageNames({ query: 'words' }), ['New.png']);
    await indexer.stop();
  });

  test('a deleted file leaves the index', async () => {
    const { mac, clock, queue, indexer, pageNames } = setUp();
    mac.put('/Users/someone/Desktop/a.png');
    mac.put('/Users/someone/Desktop/b.png', { created: t0 - 1 });
    await indexer.start();
    await queue.idle();
    mac.files.delete('/Users/someone/Desktop/a.png');
    mac.touch();
    await clock.advance(LOOK_AFTER_MS[0]);
    assert.deepEqual(pageNames(), ['b.png']);
    assert.deepEqual(pageNames({ query: 'a' }), []);
    await indexer.stop();
  });

  test('one Spotlight stops listing stays while its file is there', async () => {
    const { mac, clock, queue, indexer, pageNames } = setUp();
    mac.put('/d/a.png');
    await indexer.start();
    await queue.idle();
    mac.unlisted.add('/d/a.png');
    await indexer.look();
    assert.deepEqual(pageNames({ query: 'words' }), ['a.png']);
    // With Spotlight off altogether, too; and what is gone still leaves.
    mac.spotlightOff = true;
    mac.put('/d/unseen.png');
    await indexer.look();
    assert.deepEqual(pageNames(), ['a.png']);
    mac.files.delete('/d/a.png');
    await indexer.look();
    assert.deepEqual(pageNames(), []);
    assert.equal(clock.waiting > 0, true);
    await indexer.stop();
  });

  test('a renamed screenshot isn’t read again', async () => {
    const { mac, read, queue, indexer, pageNames } = setUp();
    mac.put('/d/Screenshot.png', { size: 321 });
    await indexer.start();
    await queue.idle();
    mac.files.delete('/d/Screenshot.png');
    mac.put('/d/Plan.png', { size: 321, modified: t0 + 50 });
    await indexer.look();
    await queue.idle();
    assert.deepEqual(read, ['/d/Screenshot.png']);
    assert.deepEqual(pageNames({ query: 'words screenshot' }), ['Plan.png']);
    await indexer.stop();
  });

  test('it looks again every hour, and watches afresh', async () => {
    const { mac, clock, queue, indexer, pageNames } = setUp();
    await indexer.start();
    const finds = mac.finds;
    // Saved somewhere that isn't watched, and the setting changed.
    mac.put('/Volumes/Other/elsewhere.png');
    mac.folder = '/Users/someone/Pictures/Screenshots';
    await clock.advance(LOOK_EVERY_MS);
    await queue.idle();
    assert.equal(mac.finds, finds + 1);
    assert.deepEqual(pageNames(), ['elsewhere.png']);
    assert.deepEqual(mac.watching, ['/Users/someone/Pictures/Screenshots']);
    await clock.advance(LOOK_EVERY_MS);
    assert.equal(mac.finds, finds + 2);
    await indexer.stop();
  });

  test('looks asked for at once are one look, and one more after it', async () => {
    const { mac, indexer } = setUp();
    await indexer.start();
    const finds = mac.finds;
    await Promise.all([indexer.look(), indexer.look(), indexer.look()]);
    await settle();
    assert.equal(mac.finds, finds + 2);
    await indexer.stop();
  });

  test('turned off, it stops watching and lets go of the database, and keeps what it read', async () => {
    const { mac, clock, read, queue, database, indexer, pageNames } = setUp();
    mac.put('/d/a.png');
    await indexer.start();
    await queue.idle();
    mac.touch();
    await indexer.stop();
    assert.equal(indexer.isOn(), false);
    assert.deepEqual(mac.watching, []);
    assert.equal(database.state().state, 'closed');
    assert.deepEqual(indexer.page({ query: 'words' }), {
      items: [],
      next: null,
    });
    assert.equal(indexer.text(1), null);
    assert.equal(indexer.counts().pictures, 0);
    // Nothing is left waiting to look, and a change is no longer heard.
    const finds = mac.finds;
    await clock.advance(2 * LOOK_EVERY_MS);
    assert.equal(mac.finds, finds);
    // On again, what was read is there without being read again.
    await indexer.start();
    await queue.idle();
    assert.deepEqual(pageNames({ query: 'words' }), ['a.png']);
    assert.deepEqual(read, ['/d/a.png']);
    await indexer.stop();
  });

  test('turned off while a picture is read, its text is dropped and nothing breaks', async () => {
    const mac = new FakeMac();
    mac.put('/d/a.png');
    let finish: (outcome: ReadOutcome) => void = () => {};
    const queue = new ReadQueue({
      pauseMs: 0,
      read: () => new Promise((resolve) => (finish = resolve)),
    });
    queue.start();
    const database = new LauncherDatabase({ dir: newDir(), sealer });
    const indexer = new ScreenshotIndexer({
      database,
      queue,
      clock: new FakeClock(),
      find: mac.find,
      stat: mac.stat,
      folder: async () => mac.folder,
      watch: mac.watch,
    });
    await indexer.start();
    await settle();
    await indexer.stop();
    finish({ ok: true, text: 'late words', engine: 'macos' });
    await queue.idle();
    await indexer.start();
    assert.equal(indexer.page({}).items[0].state, 'waiting');
    await indexer.stop();
    queue.stop();
  });

  test('cleared, nothing of any capture is left in the database', async () => {
    const { dir, mac, read, queue, database, indexer, pageNames } = setUp();
    mac.put('/d/SecretFolder/a.png');
    await indexer.start();
    await queue.idle();
    await indexer.clear();
    assert.equal(indexer.isOn(), false);
    assert.equal(database.state().state, 'closed');
    const db = await openDb(dir);
    const { n } = db.sql
      .prepare('SELECT count(*) AS n FROM screenshot')
      .get() as { n: number };
    assert.equal(n, 0);
    db.close();
    // On again, it starts afresh: the picture is read once more.
    await indexer.start();
    await queue.idle();
    assert.deepEqual(pageNames(), ['a.png']);
    assert.equal(read.length, 2);
    await indexer.stop();
  });

  test('clearing with no database makes none', async () => {
    const { dir, database, indexer } = setUp();
    await indexer.clear();
    assert.equal(await database.exists(), false);
    assert.throws(() => readdirSync(dir));
  });

  test('a database that can’t be read is neither indexed into nor said to be cleared', async () => {
    const dir = newDir();
    const first = setUp(dir);
    first.mac.put('/d/a.png');
    await first.indexer.start();
    await first.queue.idle();
    await first.indexer.stop();
    // The Keychain item is gone: nothing it wrapped can be unwrapped.
    const lost: KeySealer = {
      encrypt: sealer.encrypt,
      decrypt: async () => {
        throw new Error('The key is gone');
      },
    };
    const second = setUp(dir, lost);
    assert.equal(await second.indexer.start(), false);
    assert.equal(second.indexer.isOn(), false);
    assert.equal(second.database.state().state, 'failed');
    assert.equal(second.mac.finds, 0);
    await assert.rejects(second.indexer.clear(), (error: Error) => {
      // What the person is told holds no path.
      assert.equal(error.message.includes(dir), false);
      return true;
    });
  });

  test('turned off while it starts, it stays off', async () => {
    const { mac, database, indexer } = setUp();
    const starting = indexer.start();
    await indexer.stop();
    assert.equal(await starting, false);
    assert.equal(indexer.isOn(), false);
    assert.equal(mac.finds, 0);
    assert.equal(database.state().state, 'closed');
  });

  test('the database erased under it, it stops without writing to the new one', async () => {
    const { mac, clock, queue, database, indexer } = setUp();
    mac.put('/d/a.png');
    await indexer.start();
    await queue.idle();
    await database.erase();
    assert.equal(indexer.isOn(), false);
    assert.deepEqual(mac.watching, []);
    assert.deepEqual(indexer.page({}), { items: [], next: null });
    const finds = mac.finds;
    await clock.advance(2 * LOOK_EVERY_MS);
    assert.equal(mac.finds, finds);
    assert.equal(await database.exists(), false);
  });
});
