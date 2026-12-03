import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { LauncherDatabase } from '../../main/launcher/service/database';
import {
  BLOBS_DIR,
  DB_FILE,
  type KeySealer,
} from '../../main/launcher/service/db';
import { ClipHistory } from '../../main/launcher/service/features/clipboard/history';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-database-'));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, String((dirs += 1)));

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

/** Every byte of the database's files, the log too. */
const onDisk = (dir: string) =>
  Buffer.concat(
    readdirSync(dir)
      .filter((name) => name.startsWith(DB_FILE))
      .map((name) => readFileSync(path.join(dir, name))),
  );

const picture = {
  png: Buffer.from('a pretend picture, quite private'),
  width: 4,
  height: 3,
  thumbnail: Buffer.from('thumb'),
};

describe('the database’s one owner', () => {
  test('makes nothing on disk until something is to be kept', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    assert.equal(await database.open('reader', { create: false }), null);
    assert.equal(await database.exists(), false);
    // Clearing what isn't there makes nothing either.
    const history = new ClipHistory({ database });
    assert.equal(await history.clear(), 0);
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
    assert.equal(database.state().state, 'closed');
    // Made once asked to keep something.
    assert.ok(await database.open('writer', { create: true }));
    assert.equal(existsSync(path.join(dir, DB_FILE)), true);
    database.release('writer');
  });

  test('opens once for everyone, and closes when the last lets go', async () => {
    const database = new LauncherDatabase({ dir: newDir(), sealer });
    const [a, b] = await Promise.all([
      database.open('a', { create: true }),
      database.open('b', { create: true }),
    ]);
    assert.ok(a);
    assert.equal(a, b);
    database.release('a');
    assert.equal(database.state().state, 'open');
    // Still usable by the one that holds it.
    assert.ok(b?.sql.prepare('SELECT 1').get());
    database.release('b');
    assert.equal(database.state().state, 'closed');
  });

  test('clipboard history turned off leaves it open for another feature', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    const other = await database.open('other', { create: true });
    const history = new ClipHistory({ database });
    assert.equal(await history.open(), true);
    history.addText('copied', 'text', history.mac('text', 'copied') ?? '');
    history.close();
    assert.equal(history.state().state, 'closed');
    assert.equal(database.state().state, 'open');
    assert.ok(other?.sql.prepare('SELECT count(*) AS n FROM clip').get());
    // On again, what it kept is there.
    assert.equal(await history.open(), true);
    assert.equal(history.count(), 1);
    history.close();
    database.release('other');
  });

  test('clearing clipboard history deletes only copies, their pictures and index, and compacts', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    const history = new ClipHistory({ database });
    await history.open();
    history.addText(
      'first copy',
      'text',
      history.mac('text', 'first copy') ?? '',
    );
    await history.addImage(picture, history.mac('image', picture.png) ?? '');
    const db = await database.open('other', { create: true });
    assert.ok(db);
    const sealed = (
      db.sql.prepare('SELECT body FROM clip').all() as { body: Uint8Array }[]
    ).map(({ body }) => Buffer.from(body));
    const keyedBefore = history.mac('text', 'same text');
    const keysBefore = db.sql
      .prepare("SELECT value FROM meta WHERE key = 'keys'")
      .get();
    assert.equal(readdirSync(path.join(dir, BLOBS_DIR)).length, 1);

    assert.equal(await history.clear(), 2);
    assert.equal(history.count(), 0);
    assert.deepEqual(
      history.list({ pinned: false, text: 'first', limit: 9 }),
      [],
    );
    assert.deepEqual(readdirSync(path.join(dir, BLOBS_DIR)), []);
    // Its ciphertext is gone from the file and its log, not just let go of.
    const bytes = onDisk(dir);
    for (const body of sealed) assert.equal(bytes.includes(body), false);
    // The keys, and so whatever else they seal, stay.
    assert.deepEqual(
      db.sql.prepare("SELECT value FROM meta WHERE key = 'keys'").get(),
      keysBefore,
    );
    assert.equal(history.mac('text', 'same text'), keyedBefore);
    // And it carries on.
    history.addText('again', 'text', history.mac('text', 'again') ?? '');
    assert.equal(history.count(), 1);
    history.close();
    database.release('other');
  });

  test('clearing it while it is off opens the database only for that', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    const history = new ClipHistory({ database });
    await history.open();
    history.addText('kept', 'text', history.mac('text', 'kept') ?? '');
    history.close();
    assert.equal(database.state().state, 'closed');
    assert.equal(await history.clear(), 1);
    assert.equal(database.state().state, 'closed');
    assert.equal(existsSync(path.join(dir, DB_FILE)), true);
  });

  test('only erasing deletes everything, and whoever uses it is told', async () => {
    const dir = newDir();
    const database = new LauncherDatabase({ dir, sealer });
    let told = 0;
    database.onErase(() => void (told += 1));
    const history = new ClipHistory({ database });
    await history.open();
    history.addText('kept', 'text', history.mac('text', 'kept') ?? '');
    await history.addImage(picture, history.mac('image', picture.png) ?? '');
    await database.open('other', { create: true });
    await database.erase();
    assert.equal(told, 1);
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
    assert.equal(existsSync(path.join(dir, BLOBS_DIR)), false);
    assert.equal(history.state().state, 'closed');
    assert.equal(history.count(), 0);
    assert.equal(history.mac('text', 'kept'), null);
    // Started afresh, with new keys.
    assert.equal(await history.open(), true);
    assert.equal(history.count(), 0);
    history.close();
  });

  test('erased while it opens, nobody is handed what was deleted', async () => {
    const database = new LauncherDatabase({ dir: newDir(), sealer });
    const opening = database.open('a', { create: true });
    await database.erase();
    assert.equal(await opening, null);
    assert.equal(database.state().state, 'closed');
  });
});
