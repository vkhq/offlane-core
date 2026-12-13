// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../src/launcher/database';
import { type KeySealer, DB_FILE, openLauncherDb } from '../../src/launcher/db';
import { ClipHistory } from '../../src/launcher/features/clipboard/history';
import { ClipPictures } from '../../src/launcher/features/clipboard/pictureText';
import {
  type ClipboardSource,
  ClipboardWatcher,
} from '../../src/launcher/features/clipboard/watcher';
import type { Clock } from '../../src/launcher/scheduler';
import {
  type ReadOutcome,
  ReadQueue,
} from '../../src/launcher/screenshots/queue';
import { openSqlite } from '../../src/storage/sqlite';
import {
  type ClipPersist,
  type ExcludedApp,
  readsPictureText,
} from '../../shared/launcher/clipboard';
import { RETRY_AFTER_MS } from '../../shared/launcher/screenshots';

const root = mkdtempSync(path.join(tmpdir(), 'clip-pictures-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

/** Stands in for safeStorage: reversible, and its output isn't the input. */
const sealer: KeySealer = {
  encrypt: async (text) =>
    Buffer.from(`sealed:${Buffer.from(text).toString('base64')}`),
  decrypt: async (data) =>
    Buffer.from(data.toString().slice(7), 'base64').toString(),
};

/** Time that passes only when told to. */
class FakeClock implements Clock {
  time = Date.UTC(2026, 11, 8, 12);
  private waits: { at: number; done: () => void }[] = [];
  now = () => this.time;
  wait = (ms: number, then: () => void) => {
    const wait = { at: this.time + ms, done: then };
    this.waits.push(wait);
    return () => {
      this.waits = this.waits.filter((one) => one !== wait);
    };
  };
  /** Moves on, calling each wait that ends on the way. */
  pass(ms: number) {
    const end = this.time + ms;
    for (;;) {
      const next = [...this.waits].sort((a, b) => a.at - b.at)[0];
      if (!next || next.at > end) break;
      this.time = next.at;
      this.waits = this.waits.filter((one) => one !== next);
      next.done();
    }
    this.time = end;
  }
}

/** A picture: any bytes do, as the engines are stood in for. */
const picture = (name: string) => Buffer.from(`\x89PNG picture of ${name}`);
const made = (png: Buffer) => ({
  png,
  width: 640,
  height: 480,
  thumbnail: png.subarray(0, 4),
});

/** Every byte of every file under `dir`. */
const onDisk = (dir: string) =>
  Buffer.concat(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => readFileSync(path.join(entry.parentPath, entry.name))),
  );

interface Made {
  persist?: ClipPersist;
  excluded?: ExcludedApp[];
  /** What each picture says, by its bytes; one not here can't be read. */
  says?: (png: Buffer) => ReadOutcome | Promise<ReadOutcome>;
}

/** Clipboard history with its pictures on a queue, read by a stand-in. */
async function setUp({ persist = 'disk', excluded = [], says }: Made = {}) {
  const dir = newDir();
  const reading = path.join(newDir(), 'reading');
  const clock = new FakeClock();
  const settings = { persist, excluded };
  /** Each file read, with what could be seen of it meanwhile. */
  const reads: { file: string; mode: number; dirMode: number }[] = [];
  const queue = new ReadQueue({
    read: async (file) => {
      const png = readFileSync(file);
      reads.push({
        file,
        mode: statSync(file).mode & 0o777,
        dirMode: statSync(path.dirname(file)).mode & 0o777,
      });
      return (
        (await says?.(png)) ?? {
          ok: true,
          text: `Invoice 4471\n${png.toString().slice(16)}`,
          engine: 'macos',
        }
      );
    },
    clock,
    pauseMs: 0,
  });
  const history = new ClipHistory({
    database: new LauncherDatabase({ dir, sealer }),
    persist: () => settings.persist,
    now: clock.now,
    readable: (app) =>
      readsPictureText(settings.persist, app, settings.excluded),
    unread: () => queue.poke(),
  });
  const pictures = new ClipPictures({ history, dir: reading });
  queue.addSource(pictures);
  queue.start();
  assert.equal(await history.open(), true);
  const found = (text: string) =>
    history.list({ pinned: false, text, limit: 10 }).map((row) => row.id);
  return {
    dir,
    reading,
    clock,
    settings,
    reads,
    queue,
    history,
    pictures,
    found,
  };
}

describe('whether a copied picture’s text may be read', () => {
  const vault = [{ bundleId: 'com.example.vault', name: 'Vault' }];

  test('any on disk, wherever it was copied, if no app is left alone', () => {
    assert.equal(readsPictureText('disk', 'Preview', []), true);
    assert.equal(readsPictureText('disk', null, vault), true);
  });

  test('never one copied in an app that is left alone, by its name', () => {
    assert.equal(readsPictureText('disk', 'Vault', vault), false);
    assert.equal(readsPictureText('disk', ' vault ', vault), false);
    assert.equal(readsPictureText('disk', 'Vaults', vault), true);
  });

  test('never while copies are kept in memory only', () => {
    assert.equal(readsPictureText('memory', 'Preview', []), false);
    assert.equal(readsPictureText('memory', null, []), false);
  });
});

describe('copied pictures found by their text', () => {
  test('a copied picture with text is found by it', async () => {
    const { history, queue, found, reads } = await setUp();
    const text = history.addText('plain words', 'text', 'h-text');
    const id = await history.addImage(made(picture('a receipt')), 'h-image');
    await queue.idle();
    assert.equal(reads.length, 1);
    assert.deepEqual(found('invoice'), [id]);
    assert.deepEqual(found('receipt 4471'), [id]);
    assert.deepEqual(found('plain'), [text]);
    assert.deepEqual(found('nothing'), []);
    assert.equal(history.imageText(id!), 'Invoice 4471\na receipt');
    // What isn't a picture has no text read from it.
    assert.equal(history.imageText(text!), null);
    history.close();
  });

  test('copied through the watcher, it is queued and found', async () => {
    const { history, queue, found, clock } = await setUp();
    const source: ClipboardSource & { image: Buffer | null } = {
      image: null,
      has: async () => false,
      readText: async () => '',
      readImage: async () => source.image,
    };
    const watcher = new ClipboardWatcher({
      source,
      history,
      thumbnail: async (png) => made(png),
      frontApp: () => ({ bundleId: 'com.apple.Preview', name: 'Preview' }),
      clock,
    });
    watcher.start();
    await watcher.look();
    source.image = picture('a boarding pass');
    await watcher.look();
    await queue.idle();
    assert.equal(history.count(), 1);
    assert.deepEqual(found('boarding'), [1]);
    watcher.stop();
    history.close();
  });

  test('its text is sealed on disk, and still found after a restart', async () => {
    const { dir, history, queue, found } = await setUp();
    const id = await history.addImage(made(picture('a letter')), 'h');
    await queue.idle();
    history.close();
    assert.equal(onDisk(dir).includes('Invoice'), false);
    assert.equal(onDisk(dir).includes('letter'), false);
    assert.equal(await history.open(), true);
    assert.deepEqual(found('letter'), [id]);
    history.close();
  });

  test('it is written out only while it is read, for the person alone', async () => {
    const { reading, history, queue, reads } = await setUp();
    await history.addImage(made(picture('a map')), 'h');
    await queue.idle();
    assert.equal(reads.length, 1);
    assert.equal(reads[0].mode, 0o600);
    assert.equal(reads[0].dirMode, 0o700);
    assert.equal(path.dirname(reads[0].file), reading);
    // Its name says nothing of it.
    assert.match(path.basename(reads[0].file), /^[0-9a-f-]{36}\.png$/);
    assert.deepEqual(readdirSync(reading), []);
    history.close();
  });

  test('the same picture copied again isn’t read again', async () => {
    const { history, queue, reads } = await setUp();
    await history.addImage(made(picture('a chart')), 'h');
    await queue.idle();
    await history.addImage(made(picture('a chart')), 'h');
    queue.poke();
    await queue.idle();
    assert.equal(reads.length, 1);
    history.close();
  });

  test('deleted, it is no longer found by its text', async () => {
    const { history, queue, found } = await setUp();
    const id = await history.addImage(made(picture('a ticket')), 'h');
    await queue.idle();
    assert.deepEqual(found('ticket'), [id]);
    await history.remove(id!);
    assert.deepEqual(found('ticket'), []);
    history.close();
  });

  test('pictures that waited while it was off are read once it is on', async () => {
    const { history, queue, found } = await setUp();
    queue.stop();
    const id = await history.addImage(made(picture('a menu')), 'h');
    await queue.idle();
    assert.deepEqual(found('menu'), []);
    history.close();
    queue.start();
    assert.equal(await history.open(), true);
    await queue.idle();
    assert.deepEqual(found('menu'), [id]);
    history.close();
  });
});

describe('copies that are never read', () => {
  test('one from an ignored app isn’t kept, so isn’t queued', async () => {
    const { history, queue, reads, clock } = await setUp();
    const source: ClipboardSource = {
      has: async () => false,
      readText: async () => '',
      readImage: async () => picture('a password sheet'),
    };
    const front = { bundleId: 'com.apple.Preview', name: 'Preview' };
    const watcher = new ClipboardWatcher({
      source,
      history,
      thumbnail: async (png) => made(png),
      frontApp: () => front,
      excluded: (bundleId) => bundleId === 'com.example.vault',
      clock,
    });
    watcher.start();
    await watcher.look();
    front.bundleId = 'com.example.vault';
    front.name = 'Vault';
    // A new copy, in the app that is left alone.
    source.readImage = async () => picture('another sheet');
    await watcher.look();
    await queue.idle();
    assert.equal(history.count(), 0);
    assert.equal(reads.length, 0);
    assert.equal(history.nextUnread(clock.now()), null);
    watcher.stop();
    history.close();
  });

  test('one kept before its app was ignored isn’t queued either', async () => {
    const { history, queue, reads, found, settings, clock } = await setUp();
    queue.stop();
    const vault = await history.addImage(
      made(picture('a vault page')),
      'h-vault',
      'Vault',
    );
    const other = await history.addImage(
      made(picture('a web page')),
      'h-web',
      'Safari',
    );
    settings.excluded = [{ bundleId: 'com.example.vault', name: 'Vault' }];
    queue.start();
    await queue.idle();
    assert.equal(reads.length, 1);
    assert.deepEqual(found('page'), [other]);
    // Nothing waits on it, so the queue isn’t woken for it.
    assert.equal(history.nextUnread(clock.now()), null);
    assert.equal(history.unreadDue(), null);
    assert.equal(history.imageText(vault!), null);
    // No longer left alone, it is read like any other.
    settings.excluded = [];
    queue.poke();
    await queue.idle();
    assert.deepEqual(found('vault'), [vault]);
    history.close();
  });

  test('kept in memory only, a picture is neither queued nor written out', async () => {
    const { dir, reading, history, queue, reads, found, clock } = await setUp({
      persist: 'memory',
    });
    const id = await history.addImage(made(picture('a note')), 'h');
    queue.poke();
    await queue.idle();
    assert.notEqual(id, null);
    assert.equal(reads.length, 0);
    assert.equal(history.nextUnread(clock.now()), null);
    assert.equal(history.unreadDue(), null);
    assert.deepEqual(found('note'), []);
    assert.equal(existsSync(reading), false);
    assert.equal(existsSync(dir), false);
    history.close();
  });
});

describe('a copied picture that can’t be read', () => {
  test('is tried again later, longer each time, then given up on', async () => {
    let tries = 0;
    const { history, queue, clock, reading } = await setUp({
      says: () => {
        tries += 1;
        return { ok: false, blame: 'picture' };
      },
    });
    await history.addImage(made(picture('a blur')), 'h');
    await queue.idle();
    assert.equal(tries, 1);
    for (const [at, wait] of RETRY_AFTER_MS.entries()) {
      assert.equal(history.unreadDue(), clock.now() + wait);
      clock.pass(wait - 1);
      await queue.idle();
      assert.equal(tries, at + 1);
      clock.pass(1);
      await queue.idle();
      assert.equal(tries, at + 2);
    }
    // Given up on: nothing waits any more.
    assert.equal(history.unreadDue(), null);
    clock.pass(30 * 86_400_000);
    await queue.idle();
    assert.equal(tries, RETRY_AFTER_MS.length + 1);
    assert.deepEqual(readdirSync(reading), []);
    history.close();
  });

  test('no engine to read with costs the picture nothing', async () => {
    let engine = false;
    const { history, queue, clock, found } = await setUp({
      says: () =>
        engine
          ? { ok: true, text: 'Read at last', engine: 'tesseract' }
          : { ok: false, blame: 'engine' },
    });
    const id = await history.addImage(made(picture('a sign')), 'h');
    await queue.idle();
    assert.deepEqual(found('last'), []);
    assert.deepEqual(history.nextUnread(clock.now())?.id, id);
    engine = true;
    queue.retryEngines();
    await queue.idle();
    assert.deepEqual(found('last'), [id]);
    history.close();
  });

  test('deleted while it was read, its text is kept for no other copy', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reading = () => {};
    const began = new Promise<void>((resolve) => (reading = resolve));
    const { history, queue, found } = await setUp({
      says: async () => {
        reading();
        await held;
        return { ok: true, text: 'The first picture', engine: 'macos' };
      },
    });
    const first = await history.addImage(made(picture('one')), 'h-1');
    await began;
    await history.remove(first!);
    // Copied later, another takes the id that came free.
    queue.stop();
    release();
    await queue.idle();
    const second = await history.addImage(made(picture('two')), 'h-2');
    assert.equal(second, first);
    assert.deepEqual(found('first'), []);
    assert.equal(history.imageText(second!), null);
    history.close();
  });

  test('gone before its turn, nothing is written out', async () => {
    const { history, queue, pictures, reading, clock } = await setUp();
    queue.stop();
    const id = await history.addImage(made(picture('a draft')), 'h');
    const item = pictures.next(clock.now());
    assert.equal(item?.id, id);
    await history.remove(id!);
    assert.equal(await pictures.lend(item!), null);
    assert.equal(existsSync(reading), false);
    history.close();
  });

  test('stopped while it is read, its file goes and it waits on', async () => {
    let reading = () => {};
    const began = new Promise<void>((resolve) => (reading = resolve));
    const {
      history,
      queue,
      clock,
      reading: dir,
      found,
    } = await setUp({
      says: async () => {
        reading();
        await new Promise((resolve) => setTimeout(resolve, 20));
        return { ok: true, text: 'Too late', engine: 'macos' };
      },
    });
    const id = await history.addImage(made(picture('a slide')), 'h');
    await began;
    assert.equal(readdirSync(dir).length, 1);
    queue.stop();
    await queue.idle();
    assert.deepEqual(readdirSync(dir), []);
    assert.deepEqual(found('late'), []);
    assert.equal(history.nextUnread(clock.now())?.id, id);
    history.close();
  });

  test('clipboard history turned off while it is read keeps nothing', async () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    let reading = () => {};
    const began = new Promise<void>((resolve) => (reading = resolve));
    const {
      history,
      queue,
      reading: dir,
    } = await setUp({
      says: async () => {
        reading();
        await held;
        return { ok: true, text: 'Read while off', engine: 'macos' };
      },
    });
    await history.addImage(made(picture('a form')), 'h');
    await began;
    history.close();
    release();
    await queue.idle();
    assert.deepEqual(readdirSync(dir), []);
    queue.stop();
  });
});

describe('what is left behind', () => {
  test('pictures a crash left written out are deleted', async () => {
    const { pictures, reading, history } = await setUp();
    mkdirSync(reading, { recursive: true });
    writeFileSync(path.join(reading, 'left.png'), 'a picture');
    writeFileSync(path.join(reading, 'other.png'), 'another');
    await pictures.removeFiles();
    assert.deepEqual(readdirSync(reading), []);
    // With no folder there is nothing to delete, and nothing thrown.
    rmSync(reading, { recursive: true });
    await pictures.removeFiles();
    history.close();
  });

  test('clearing clipboard history deletes the text read too', async () => {
    const { dir, history, queue, found } = await setUp();
    await history.addImage(made(picture('a diagram')), 'h');
    await queue.idle();
    assert.equal(await history.clear(), 1);
    assert.deepEqual(found('diagram'), []);
    history.close();
    const sql = openSqlite(path.join(dir, DB_FILE));
    const { n } = sql
      .prepare('SELECT count(*) AS n FROM clip WHERE text IS NOT NULL')
      .get() as { n: number };
    sql.close();
    assert.equal(n, 0);
  });
});

describe('a database from before pictures’ text was read', () => {
  test('gains the columns, and its pictures wait to be read', async () => {
    const dir = newDir();
    const first = await openLauncherDb(dir, sealer);
    assert.ok(first.ok);
    const blob = await first.db.writeBlob(picture('an old one'));
    first.db.sql
      .prepare(
        `INSERT INTO clip (kind, created, last_used, size, hash, body, blob)
         VALUES ('image', 1, 1, 9, 'old', ?, ?), ('text', 2, 2, 5, 'words', ?, NULL)`,
      )
      .run(first.db.seal('thumb'), blob, first.db.seal('words'));
    first.db.close();
    // As the version before left it.
    const sql = openSqlite(path.join(dir, DB_FILE));
    sql.exec(`
      DROP TABLE pad_page;
      DROP TABLE pad_picture;
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      ALTER TABLE snippet DROP COLUMN tags;
      ALTER TABLE snippet DROP COLUMN format;
      ALTER TABLE clip DROP COLUMN text;
      ALTER TABLE clip DROP COLUMN text_state;
      ALTER TABLE clip DROP COLUMN text_tries;
      ALTER TABLE clip DROP COLUMN text_retry_at;
      ALTER TABLE clip DROP COLUMN text_engine;
      UPDATE meta SET value = '4' WHERE key = 'schema';
    `);
    sql.close();

    const clock = new FakeClock();
    const queue = new ReadQueue({
      read: async () => ({ ok: true, text: 'Old words', engine: 'macos' }),
      clock,
      pauseMs: 0,
    });
    const history = new ClipHistory({
      database: new LauncherDatabase({ dir, sealer }),
      now: clock.now,
      unread: () => queue.poke(),
    });
    queue.addSource(
      new ClipPictures({ history, dir: path.join(newDir(), 'reading') }),
    );
    queue.start();
    assert.equal(await history.open(), true);
    await queue.idle();
    assert.deepEqual(
      history
        .list({ pinned: false, text: 'old', limit: 10 })
        .map((row) => row.kind),
      ['image'],
    );
    assert.equal(history.count(), 2);
    history.close();
  });
});
