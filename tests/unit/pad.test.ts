// SPDX-License-Identifier: GPL-3.0-or-later
// Pad's pages in the launcher's database: making, reading, changing and
// deleting them, the bin and how long it keeps them, search, pictures, and
// that nothing of what a page holds is plain on disk.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../src/launcher/database';
import {
  BLOBS_DIR,
  DB_FILE,
  type KeySealer,
  PAD_DIR,
} from '../../src/launcher/db';
import { ClipHistory } from '../../src/launcher/features/clipboard/history';
import { Pad } from '../../src/pad/pages';
import {
  MAX_PAD_PICTURE_BYTES,
  MAX_PAD_PICTURE_PART,
  MAX_PAD_TEXT_BYTES,
  PAD_BIN_MS,
  padPictureRef,
} from '../../shared/launcher/pad';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pad-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const DAY = 24 * 60 * 60 * 1000;

/** A PNG's first bytes, then `size` more of something to find on disk. */
const png = (marker = 'PICTURE-SECRET', size = 64) =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from(marker),
    Buffer.alloc(size, 7),
  ]);

/** Every byte the launcher's folder holds, the log and pictures too. */
function onDisk(dir: string): Buffer {
  const read = (folder: string): Buffer[] =>
    readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? read(path.join(folder, entry.name))
        : [readFileSync(path.join(folder, entry.name))],
    );
  return Buffer.concat(read(dir));
}

function setUp({ dir = newDir(), using = sealer } = {}) {
  const clock = { now: 1_000_000 };
  const database = new LauncherDatabase({ dir, sealer: using });
  const forgotten: string[] = [];
  const pad = new Pad({
    database,
    dir,
    forget: (id) => forgotten.push(id),
    now: () => clock.now,
  });
  return { dir, clock, database, pad, forgotten };
}

/** Sends a picture in parts, as the window does. */
async function sendPicture(
  pad: Pad,
  page: string,
  bytes: Buffer,
  { owner = 'c1:1', type = 'image/png' } = {},
) {
  const upload = await pad.startPicture(owner, {
    page,
    type,
    size: bytes.length,
  });
  for (let at = 0; at < bytes.length; at += MAX_PAD_PICTURE_PART) {
    pad.addPicturePart(
      owner,
      upload,
      bytes.subarray(at, at + MAX_PAD_PICTURE_PART),
    );
  }
  return pad.finishPicture(owner, upload);
}

describe('Pad’s pages', () => {
  test('are made, read, changed, pinned and listed', async () => {
    const { pad, clock } = setUp();
    const made = await pad.create({ text: '# Groceries\n- milk\n- bread' });
    assert.match(made.id, /^[0-9a-f]{32}$/);
    assert.equal(made.title, 'Groceries');
    assert.equal(made.preview, 'milk bread');
    assert.equal(made.created, clock.now);
    assert.equal(made.deleted, null);

    clock.now += 1000;
    const second = await pad.create({ text: 'Notes', title: '  My Notes ' });
    assert.equal(second.title, 'My Notes');

    clock.now += 1000;
    const changed = await pad.update(made.id, {
      text: '# Shopping\n- milk',
      updated: made.updated,
    });
    assert.equal(changed.title, 'Shopping');
    assert.equal(changed.updated, clock.now);
    assert.equal((await pad.get(made.id)).text, '# Shopping\n- milk');

    // The latest changed first; a pinned one before all.
    let list = await pad.list({ limit: 10 });
    assert.deepEqual(
      list.pages.map(({ title }) => title),
      ['Shopping', 'My Notes'],
    );
    await pad.pin(second.id, true);
    list = await pad.list({ limit: 10 });
    assert.deepEqual(
      list.pages.map(({ title, pinned }) => [title, pinned]),
      [
        ['My Notes', true],
        ['Shopping', false],
      ],
    );
    // Its whole text is never in a list.
    assert.equal('text' in list.pages[0], false);
  });

  test('outlive the database being closed and opened again', async () => {
    const { pad, dir } = setUp();
    const made = await pad.create({ text: 'Kept\nfor later' });
    pad.stop();
    assert.equal(pad.isOpen(), false);
    const again = setUp({ dir }).pad;
    await again.start();
    assert.equal(again.isOpen(), true);
    assert.equal((await again.get(made.id)).text, 'Kept\nfor later');
  });

  test('aren’t written over by a save from a page as it was before', async () => {
    const { pad, clock } = setUp();
    const made = await pad.create({ text: 'one' });
    clock.now += 1;
    await pad.update(made.id, { text: 'two', updated: made.updated });
    await assert.rejects(
      pad.update(made.id, { text: 'stale', updated: made.updated }),
      /changed elsewhere/,
    );
    assert.equal((await pad.get(made.id)).text, 'two');
  });

  test('refuse a text too long, and a page that isn’t there', async () => {
    const { pad } = setUp();
    await assert.rejects(
      pad.create({ text: 'a'.repeat(MAX_PAD_TEXT_BYTES) }),
      /too long/,
    );
    await assert.rejects(pad.get('0'.repeat(32)), /isn’t there/);
    await assert.rejects(
      pad.update('0'.repeat(32), { text: 'x' }),
      /isn’t there/,
    );
  });

  test('make no database to read or list', async () => {
    const { pad, dir } = setUp();
    assert.deepEqual(await pad.list({ limit: 5 }), { pages: [], next: null });
    assert.deepEqual(await pad.search('x', { limit: 5 }), {
      pages: [],
      next: null,
    });
    await pad.start();
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
  });

  test('come in parts, each page once', async () => {
    const { pad, clock } = setUp();
    for (let n = 0; n < 12; n += 1) {
      clock.now += 1;
      await pad.create({ text: `Page ${n}` });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const part = await pad.list({ cursor, limit: 5 });
      assert.ok(part.pages.length <= 5);
      seen.push(...part.pages.map(({ title }) => title));
      cursor = part.next;
    } while (cursor);
    assert.equal(seen.length, 12);
    assert.equal(seen[0], 'Page 11');
    await assert.rejects(pad.list({ cursor: 'nope', limit: 5 }));
  });
});

describe('the bin', () => {
  test('keeps a deleted page out of lists and search, until it is put back', async () => {
    const { pad, clock } = setUp();
    const made = await pad.create({ text: 'Holiday plans' });
    clock.now += 1;
    await pad.remove(made.id);
    assert.deepEqual((await pad.list({ limit: 5 })).pages, []);
    assert.deepEqual((await pad.search('holiday', { limit: 5 })).pages, []);
    assert.deepEqual(pad.live(), []);
    const bin = await pad.list({ bin: true, limit: 5 });
    assert.deepEqual(
      bin.pages.map(({ title, deleted }) => [title, deleted]),
      [['Holiday plans', clock.now]],
    );
    // Not changed, nor pinned, while it is there.
    await assert.rejects(pad.update(made.id, { text: 'x' }), /in the bin/);
    await assert.rejects(pad.pin(made.id, true), /in the bin/);
    await pad.restore(made.id);
    assert.equal((await pad.list({ limit: 5 })).pages.length, 1);
    assert.equal((await pad.search('holiday', { limit: 5 })).pages.length, 1);
  });

  test('deletes a page for good after thirty days, with its pictures', async () => {
    const { pad, clock, dir, forgotten } = setUp();
    const kept = await pad.create({ text: 'Kept' });
    const made = await pad.create({ text: 'Old' });
    const picture = await sendPicture(pad, made.id, png());
    await pad.update(made.id, { text: `Old ![](${picture.ref})` });
    await pad.remove(made.id);
    const file = path.join(dir, PAD_DIR, picture.id);
    assert.ok(existsSync(file));

    clock.now += PAD_BIN_MS - 1;
    assert.equal((await pad.list({ bin: true, limit: 5 })).pages.length, 1);
    clock.now += 2;
    // Looked at again an hour after the last time: not before.
    clock.now += 60 * 60 * 1000;
    assert.deepEqual((await pad.list({ bin: true, limit: 5 })).pages, []);
    assert.equal(existsSync(file), false);
    await assert.rejects(pad.get(made.id), /isn’t there/);
    await assert.rejects(pad.picture(picture.id), /isn’t there/);
    assert.deepEqual(forgotten, [made.id]);
    assert.equal((await pad.get(kept.id)).text, 'Kept');
  });

  test('a page put in the bin long ago goes as Pad opens', async () => {
    const { pad, clock, dir } = setUp();
    const made = await pad.create({ text: 'Old' });
    await pad.remove(made.id);
    pad.stop();
    const later = setUp({ dir });
    later.clock.now = clock.now + PAD_BIN_MS + 1;
    await later.pad.start();
    assert.deepEqual((await later.pad.list({ bin: true, limit: 5 })).pages, []);
  });

  test('deletes for good only what is in it, and can be emptied', async () => {
    const { pad } = setUp();
    const one = await pad.create({ text: 'one' });
    const two = await pad.create({ text: 'two' });
    const three = await pad.create({ text: 'three' });
    await assert.rejects(pad.purge(one.id), /Only a page in the bin/);
    await pad.remove(one.id);
    await pad.purge(one.id);
    await assert.rejects(pad.get(one.id), /isn’t there/);
    await pad.remove(two.id);
    await pad.remove(three.id);
    assert.deepEqual(await pad.emptyBin(), { deleted: 2, note: null });
    assert.deepEqual((await pad.list({ bin: true, limit: 5 })).pages, []);
  });
});

describe('search', () => {
  test('finds pages by title first, then by every word of their text', async () => {
    const { pad, clock } = setUp();
    const titled = await pad.create({ text: '# Café recipes\nflour' });
    clock.now += 1;
    const inText = await pad.create({
      text: '# Monday\nTry the cafe on Main St',
    });
    clock.now += 1;
    await pad.create({ text: '# Tuesday\nnothing here' });
    const found = await pad.search('cafe', { limit: 10 });
    assert.deepEqual(
      found.pages.map(({ id }) => id),
      [titled.id, inText.id],
    );
    assert.deepEqual(
      (await pad.search('main cafe', { limit: 10 })).pages.map(({ id }) => id),
      [inText.id],
    );
    // A change is found at once.
    await pad.update(inText.id, { text: '# Monday\nTry the bakery' });
    assert.deepEqual(
      (await pad.search('bakery', { limit: 10 })).pages.map(({ id }) => id),
      [inText.id],
    );
  });

  test('comes in parts too, and refuses a cursor that isn’t one', async () => {
    const { pad } = setUp();
    for (let n = 0; n < 5; n += 1) await pad.create({ text: `note ${n}` });
    const first = await pad.search('note', { limit: 3 });
    assert.equal(first.pages.length, 3);
    assert.equal(first.next, '3');
    const rest = await pad.search('note', { cursor: first.next, limit: 3 });
    assert.equal(rest.pages.length, 2);
    assert.equal(rest.next, null);
    await assert.rejects(pad.search('note', { cursor: '-1', limit: 3 }));
  });
});

describe('encryption at rest', () => {
  test('nothing of a page’s title, text or pictures is plain on disk', async () => {
    const { pad, dir } = setUp();
    const made = await pad.create({
      title: 'TITLE-SECRET',
      text: 'my locker code is TEXT-SECRET 4921',
    });
    await sendPicture(pad, made.id, png('PICTURE-SECRET'));
    pad.stop();
    const bytes = onDisk(dir);
    for (const secret of [
      'TITLE-SECRET',
      'TEXT-SECRET',
      '4921',
      'PICTURE-SECRET',
    ]) {
      assert.equal(bytes.includes(Buffer.from(secret)), false, secret);
    }
  });

  test('a page that can’t be decrypted says so, and nothing is changed', async () => {
    const { pad, dir, database } = setUp();
    const made = await pad.create({ text: 'secret' });
    const db = await database.open('test', { create: false });
    assert.ok(db);
    db.sql
      .prepare('UPDATE pad_page SET body = ? WHERE id = ?')
      .run(Buffer.from('not sealed'), made.id);
    database.release('test');
    pad.stop();
    const again = setUp({ dir }).pad;
    await assert.rejects(again.list({ limit: 5 }), /couldn’t be decrypted/);
    await assert.rejects(
      again.create({ text: 'new' }),
      /couldn’t be decrypted/,
    );
  });

  test('without the Keychain’s key, Pad says so and makes nothing', async () => {
    const { pad, dir } = setUp();
    await pad.create({ text: 'secret' });
    pad.stop();
    const lost: KeySealer = {
      encrypt: sealer.encrypt,
      decrypt: async () => {
        throw new Error('The key is gone');
      },
    };
    const again = setUp({ dir, using: lost }).pad;
    await assert.rejects(again.create({ text: 'new' }), /Keychain/);
    await assert.rejects(again.list({ limit: 5 }), /Keychain/);
  });

  test('erasing the database forgets every page, and its pictures go', async () => {
    const { pad, dir, database } = setUp();
    const made = await pad.create({ text: 'secret' });
    const picture = await sendPicture(pad, made.id, png());
    await database.erase();
    assert.equal(pad.isOpen(), false);
    assert.deepEqual(pad.live(), []);
    assert.equal(existsSync(path.join(dir, PAD_DIR, picture.id)), false);
    assert.deepEqual((await pad.list({ limit: 5 })).pages, []);
  });
});

describe('pictures', () => {
  test('are sent in parts, kept sealed, and read back whole', async () => {
    const { pad, dir } = setUp();
    const made = await pad.create({ text: 'With a picture' });
    const big = png('marker', MAX_PAD_PICTURE_PART * 2 + 100);
    const picture = await sendPicture(pad, made.id, big);
    assert.equal(picture.ref, padPictureRef(picture.id));
    assert.deepEqual(readdirSync(path.join(dir, PAD_DIR)), [picture.id]);
    const read = await pad.picture(picture.id);
    assert.equal(read.type, 'image/png');
    assert.deepEqual(read.bytes, big);
  });

  test('are kept apart from clipboard history’s, which deletes what it doesn’t know', async () => {
    const { pad, dir, database } = setUp();
    const made = await pad.create({ text: 'x' });
    const picture = await sendPicture(pad, made.id, png());
    // A blob of clipboard history's own, which clearing deletes.
    const db = await database.open('test', { create: false });
    assert.ok(db);
    await db.writeBlob(Buffer.from('copied'));
    database.release('test');
    const history = new ClipHistory({ database, persist: () => 'disk' });
    await history.clearSaved();
    assert.deepEqual(readdirSync(path.join(dir, BLOBS_DIR)), []);
    assert.deepEqual((await pad.picture(picture.id)).bytes, png());
    assert.ok(existsSync(path.join(dir, PAD_DIR, picture.id)));
  });

  test('one its page stops showing goes thirty days later; one shown again stays', async () => {
    const { pad, clock } = setUp();
    const made = await pad.create({ text: 'x' });
    const gone = await sendPicture(pad, made.id, png('one'));
    const back = await sendPicture(pad, made.id, png('two'));
    await pad.update(made.id, {
      text: `![](${gone.ref}) ![](${back.ref})`,
    });
    clock.now += DAY;
    await pad.update(made.id, { text: 'none now' });
    clock.now += DAY;
    // Undone in the editor: shown again.
    await pad.update(made.id, { text: `![](${back.ref})` });
    clock.now += PAD_BIN_MS;
    await pad.list({ limit: 5 });
    await assert.rejects(pad.picture(gone.id), /isn’t there/);
    assert.ok(await pad.picture(back.id));
  });

  test('one never shown by its page goes thirty days later', async () => {
    const { pad, clock } = setUp();
    const made = await pad.create({ text: 'x' });
    const never = await sendPicture(pad, made.id, png());
    clock.now += PAD_BIN_MS + 1;
    await pad.list({ limit: 5 });
    await assert.rejects(pad.picture(never.id), /isn’t there/);
  });

  test('files no row knows, and half-written ones, are deleted as Pad opens', async () => {
    const { pad, dir } = setUp();
    const made = await pad.create({ text: 'x' });
    const kept = await sendPicture(pad, made.id, png());
    pad.stop();
    const stray = path.join(dir, PAD_DIR, 'c'.repeat(32));
    const half = path.join(dir, PAD_DIR, `${'d'.repeat(32)}.tmp`);
    const other = path.join(dir, PAD_DIR, 'notes.txt');
    for (const file of [stray, half, other]) writeFileSync(file, 'x');
    await setUp({ dir }).pad.start();
    assert.equal(existsSync(stray), false);
    assert.equal(existsSync(half), false);
    // What isn't a picture's file is left alone.
    assert.equal(existsSync(other), true);
    assert.ok(existsSync(path.join(dir, PAD_DIR, kept.id)));
  });

  test('refuse a kind Pad doesn’t keep, and bytes that aren’t what they were said to be', async () => {
    const { pad } = setUp();
    const made = await pad.create({ text: 'x' });
    await assert.rejects(
      pad.startPicture('c1:1', {
        page: made.id,
        type: 'image/svg+xml',
        size: 10,
      }),
      /PNG, JPEG/,
    );
    await assert.rejects(
      sendPicture(pad, made.id, Buffer.from('<svg></svg>')),
      /isn’t a picture/,
    );
    await assert.rejects(
      sendPicture(pad, made.id, png(), { type: 'image/jpeg' }),
      /isn’t a picture/,
    );
  });

  test('refuse one too big, or larger than it was said to be, or cut short', async () => {
    const { pad } = setUp();
    const made = await pad.create({ text: 'x' });
    await assert.rejects(
      pad.startPicture('c1:1', {
        page: made.id,
        type: 'image/png',
        size: MAX_PAD_PICTURE_BYTES + 1,
      }),
      /too big/,
    );
    let upload = await pad.startPicture('c1:1', {
      page: made.id,
      type: 'image/png',
      size: 10,
    });
    assert.throws(
      () => pad.addPicturePart('c1:1', upload, Buffer.alloc(11)),
      /larger than it was said/,
    );
    // And it is forgotten.
    assert.throws(() => pad.addPicturePart('c1:1', upload, Buffer.alloc(1)));
    upload = await pad.startPicture('c1:1', {
      page: made.id,
      type: 'image/png',
      size: 10,
    });
    pad.addPicturePart('c1:1', upload, Buffer.alloc(5));
    await assert.rejects(pad.finishPicture('c1:1', upload), /Not all/);
  });

  test('can be added to only by the caller that started one', async () => {
    const { pad } = setUp();
    const made = await pad.create({ text: 'x' });
    const upload = await pad.startPicture('c1:1', {
      page: made.id,
      type: 'image/png',
      size: png().length,
    });
    assert.throws(
      () => pad.addPicturePart('c2:1', upload, png()),
      /isn’t being added/,
    );
    await assert.rejects(pad.finishPicture('c2:1', upload));
    assert.throws(() => pad.cancelPicture('c2:1', upload));
    pad.addPicturePart('c1:1', upload, png());
    assert.ok(await pad.finishPicture('c1:1', upload));
  });

  test('refuse a page in the bin, and too many at once, and forget those that take too long', async () => {
    const { pad, clock } = setUp();
    const made = await pad.create({ text: 'x' });
    const binned = await pad.create({ text: 'y' });
    await pad.remove(binned.id);
    await assert.rejects(
      pad.startPicture('c1:1', { page: binned.id, type: 'image/png', size: 9 }),
      /in the bin/,
    );
    const start = () =>
      pad.startPicture('c1:1', { page: made.id, type: 'image/png', size: 9 });
    const first = await start();
    for (let n = 0; n < 3; n += 1) await start();
    await assert.rejects(start(), /Too many/);
    clock.now += 11 * 60 * 1000;
    assert.throws(() => pad.addPicturePart('c1:1', first, Buffer.alloc(1)));
    assert.ok(await start());
  });
});
