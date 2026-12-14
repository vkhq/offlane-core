import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  BLOBS_DIR,
  DB_FILE,
  eraseLauncherDb,
  type KeySealer,
  LauncherDb,
  matchQuery,
  openLauncherDb,
  openSearchIndex,
  PAD_DIR,
} from '../../src/launcher/db';

const root = mkdtempSync(path.join(tmpdir(), 'launcher-db-'));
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

/** The Keychain item is gone: nothing it wrapped can be unwrapped. */
const lostKeychain: KeySealer = {
  encrypt: sealer.encrypt,
  decrypt: async () => {
    throw new Error('The key is gone');
  },
};

async function open(dir: string, using = sealer): Promise<LauncherDb> {
  const opened = await openLauncherDb(dir, using);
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

const insertClip = (db: LauncherDb, text: string, at = 1) =>
  Number(
    db.sql
      .prepare(
        `INSERT INTO clip (kind, created, last_used, size, hash, body)
         VALUES ('text', ?, ?, ?, ?, ?)`,
      )
      .run(at, at, text.length, db.mac('text', text), db.seal(text))
      .lastInsertRowid,
  );

describe('the launcher database', () => {
  test('round-trips a row, and its content isn’t plain text on disk', async () => {
    const dir = newDir();
    const secret = 'my bank PIN is 4921, remember it';
    let db = await open(dir);
    const id = insertClip(db, secret);
    db.close();

    // Not in the file, nor its log; nor is its hash a bare SHA-256.
    const bytes = onDisk(dir);
    assert.equal(bytes.includes(Buffer.from(secret)), false);
    assert.equal(bytes.includes(Buffer.from('4921')), false);
    const bare = createHash('sha256').update(secret).digest('hex');
    assert.equal(bytes.includes(Buffer.from(bare)), false);

    db = await open(dir);
    const row = db.sql
      .prepare('SELECT body, hash FROM clip WHERE id = ?')
      .get(id) as { body: Uint8Array; hash: string };
    assert.equal(db.unseal(row.body).toString(), secret);
    assert.equal(row.hash, db.mac('text', secret));
    db.close();
  });

  test('keeps its schema version in meta', async () => {
    const db = await open(newDir());
    const row = db.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(row.value, '9');
    db.close();
  });

  test('one from the first version gains the app’s name and snippets, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql
      .prepare(
        "INSERT INTO clip (kind, created, last_used, size, hash, body) VALUES ('text', 1, 1, 1, 'h', ?)",
      )
      .run(db.seal('kept'));
    db.sql.exec(`
      DROP TABLE pad_page;
      DROP TABLE pad_picture;
      DROP TABLE snippet;
      DROP TABLE screenshot;
      ALTER TABLE clip DROP COLUMN source_app;
      ALTER TABLE clip DROP COLUMN text;
      ALTER TABLE clip DROP COLUMN text_state;
      ALTER TABLE clip DROP COLUMN text_tries;
      ALTER TABLE clip DROP COLUMN text_retry_at;
      ALTER TABLE clip DROP COLUMN text_engine;
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      UPDATE meta SET value = '1' WHERE key = 'schema';
    `);
    db.close();
    const again = await open(dir);
    const row = again.sql
      .prepare('SELECT body, source_app FROM clip')
      .get() as { body: Uint8Array; source_app: string | null };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    assert.equal(row.source_app, null);
    assert.ok(again.sql.prepare('SELECT count(*) AS n FROM snippet').get());
    const schema = again.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '9');
    again.close();
  });

  test('one from the second version gains snippets, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql
      .prepare(
        "INSERT INTO clip (kind, created, last_used, size, hash, body, source_app) VALUES ('text', 1, 1, 1, 'h', ?, 'Notes')",
      )
      .run(db.seal('kept'));
    db.sql.exec(`
      DROP TABLE pad_page;
      DROP TABLE pad_picture;
      DROP TABLE snippet;
      DROP TABLE screenshot;
      ALTER TABLE clip DROP COLUMN text;
      ALTER TABLE clip DROP COLUMN text_state;
      ALTER TABLE clip DROP COLUMN text_tries;
      ALTER TABLE clip DROP COLUMN text_retry_at;
      ALTER TABLE clip DROP COLUMN text_engine;
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      UPDATE meta SET value = '2' WHERE key = 'schema';
    `);
    db.close();
    const again = await open(dir);
    const row = again.sql
      .prepare('SELECT body, source_app FROM clip')
      .get() as { body: Uint8Array; source_app: string | null };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    assert.equal(row.source_app, 'Notes');
    again.sql
      .prepare(
        "INSERT INTO snippet (id, name, body, created, updated) VALUES ('a', ?, ?, 1, 1)",
      )
      .run(again.seal('n'), again.seal('t'));
    again.close();
  });

  test('one from the third version gains screenshots, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    db.sql.exec(`
      DROP TABLE pad_page;
      DROP TABLE pad_picture;
      DROP TABLE screenshot;
      ALTER TABLE snippet DROP COLUMN tags;
      ALTER TABLE snippet DROP COLUMN format;
      ALTER TABLE clip DROP COLUMN text;
      ALTER TABLE clip DROP COLUMN text_state;
      ALTER TABLE clip DROP COLUMN text_tries;
      ALTER TABLE clip DROP COLUMN text_retry_at;
      ALTER TABLE clip DROP COLUMN text_engine;
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      UPDATE meta SET value = '3' WHERE key = 'schema';
    `);
    db.close();
    const again = await open(dir);
    const row = again.sql.prepare('SELECT body FROM clip').get() as {
      body: Uint8Array;
    };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    again.sql
      .prepare(
        "INSERT INTO screenshot (path, path_mac, kind, created, modified, size, state) VALUES (?, 'm', 'picture', 1, 1, 1, 'waiting')",
      )
      .run(again.seal('/a.png'));
    const schema = again.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '9');
    again.close();
  });

  test('one from the fifth version gains Pad, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    db.sql.exec(`
      DROP TABLE pad_page;
      DROP TABLE pad_picture;
      ALTER TABLE snippet DROP COLUMN tags;
      ALTER TABLE snippet DROP COLUMN format;
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      UPDATE meta SET value = '5' WHERE key = 'schema';
    `);
    db.close();
    const again = await open(dir);
    const row = again.sql.prepare('SELECT body FROM clip').get() as {
      body: Uint8Array;
    };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    again.sql
      .prepare(
        "INSERT INTO pad_page (id, title, body, created, updated) VALUES ('a', ?, ?, 1, 1)",
      )
      .run(again.seal('t'), again.seal('b'));
    again.sql
      .prepare(
        "INSERT INTO pad_picture (id, page, type, size, created) VALUES ('p', 'a', 'image/png', 1, 1)",
      )
      .run();
    const schema = again.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '9');
    again.close();
  });

  test('one from the sixth version gains snippets’ tags and format, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql.exec(`
      ALTER TABLE snippet DROP COLUMN tags;
      ALTER TABLE snippet DROP COLUMN format;
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      UPDATE meta SET value = '6' WHERE key = 'schema';
    `);
    db.sql
      .prepare(
        "INSERT INTO snippet (id, name, body, created, updated) VALUES ('a', ?, ?, 1, 1)",
      )
      .run(db.seal('n'), db.seal('kept'));
    db.close();
    const again = await open(dir);
    const row = again.sql
      .prepare('SELECT body, tags, format FROM snippet')
      .get() as {
      body: Uint8Array;
      tags: Uint8Array | null;
      format: string | null;
    };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    assert.equal(row.tags, null);
    assert.equal(row.format, null);
    const schema = again.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '9');
    again.close();
  });

  test('one from the seventh version gains Speak to Type’s history, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    db.sql.exec(`
      DROP TABLE speech;
      DROP TABLE speech_day;
      DROP TABLE recipe;
      UPDATE meta SET value = '7' WHERE key = 'schema';
    `);
    db.close();
    const again = await open(dir);
    const row = again.sql.prepare('SELECT body FROM clip').get() as {
      body: Uint8Array;
    };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    again.sql
      .prepare('INSERT INTO speech (at, ms, words, body) VALUES (1, 1, 1, ?)')
      .run(again.seal('said'));
    again.sql
      .prepare(
        'INSERT INTO speech_day (day, words, goes, ms) VALUES (0, 1, 1, 1)',
      )
      .run();
    const schema = again.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '9');
    again.close();
  });

  test('one from the eighth version gains recipes, and keeps all', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    db.sql.exec(`
      DROP TABLE recipe;
      UPDATE meta SET value = '8' WHERE key = 'schema';
    `);
    db.close();
    const again = await open(dir);
    const row = again.sql.prepare('SELECT body FROM clip').get() as {
      body: Uint8Array;
    };
    assert.equal(again.unseal(row.body).toString(), 'kept');
    again.sql
      .prepare(
        "INSERT INTO recipe (id, body, created, updated) VALUES ('a', ?, 1, 1)",
      )
      .run(again.seal('{}'));
    const schema = again.sql
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '9');
    again.close();
  });

  test('lost keys aren’t made again over recipes', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql
      .prepare(
        "INSERT INTO recipe (id, body, created, updated) VALUES ('a', ?, 1, 1)",
      )
      .run(db.seal('{}'));
    db.sql.exec("DELETE FROM meta WHERE key = 'keys'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'keys');
  });

  test('lost keys aren’t made again over what was said', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql
      .prepare('INSERT INTO speech (at, ms, words, body) VALUES (1, 1, 1, ?)')
      .run(db.seal('said'));
    db.sql.exec("DELETE FROM meta WHERE key = 'keys'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'keys');
  });

  test('lost keys aren’t made again over Pad pages', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql
      .prepare(
        "INSERT INTO pad_page (id, title, body, created, updated) VALUES ('a', ?, ?, 1, 1)",
      )
      .run(db.seal('t'), db.seal('b'));
    db.sql.exec("DELETE FROM meta WHERE key = 'keys'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'keys');
  });

  test('lost keys aren’t made again over screenshots that were read', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql
      .prepare(
        "INSERT INTO screenshot (path, path_mac, kind, created, modified, size, state) VALUES (?, 'm', 'picture', 1, 1, 1, 'waiting')",
      )
      .run(db.seal('/a.png'));
    db.sql.exec("DELETE FROM meta WHERE key = 'keys'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'keys');
  });

  test('a migration that fails changes nothing', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    // A version 2 that somehow has the table already: making it fails.
    db.sql.exec("UPDATE meta SET value = '2' WHERE key = 'schema'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'file');
    const again = await openLauncherDb(dir, sealer);
    assert.equal(!again.ok && again.problem, 'file');
    // Still version 2, with all it held.
    const { DatabaseSync } = await import('node:sqlite');
    const raw = new DatabaseSync(path.join(dir, DB_FILE));
    const schema = raw
      .prepare("SELECT value FROM meta WHERE key = 'schema'")
      .get() as { value: string };
    assert.equal(schema.value, '2');
    assert.equal(
      (raw.prepare('SELECT count(*) AS n FROM clip').get() as { n: number }).n,
      1,
    );
    raw.close();
  });

  test('its keys are wrapped by the sealer, not kept plain', async () => {
    const dir = newDir();
    const db = await open(dir);
    const row = db.sql
      .prepare("SELECT value FROM meta WHERE key = 'keys'")
      .get() as { value: string };
    const unwrapped = await sealer.decrypt(Buffer.from(row.value, 'base64'));
    const { data } = JSON.parse(unwrapped) as { data: string };
    db.close();
    assert.equal(
      onDisk(dir).includes(Buffer.from(data, 'base64')),
      false,
      'the data key is on disk as it is',
    );
  });

  test('a hash is keyed: the same text hashes otherwise in another database', async () => {
    const a = await open(newDir());
    const b = await open(newDir());
    assert.notEqual(a.mac('text', 'hello'), b.mac('text', 'hello'));
    assert.notEqual(a.mac('text', 'hello'), a.mac('image', 'hello'));
    assert.equal(a.mac('text', 'hello'), a.mac('text', 'hello'));
    a.close();
    b.close();
  });

  test('a changed row is refused, not read as something else', async () => {
    const db = await open(newDir());
    const sealed = db.seal('hello');
    sealed[sealed.length - 1] ^= 1;
    assert.throws(() => db.unseal(sealed));
    assert.throws(() => db.unseal(Buffer.from('hello')));
    db.close();
  });

  test('a row whose tag is cut short is refused', async () => {
    const db = await open(newDir());
    const sealed = db.seal(
      'a longer row, so that what follows the tag is long',
    );
    assert.equal(
      db.unseal(sealed).toString(),
      'a longer row, so that what follows the tag is long',
    );
    // The format byte and a 12-byte IV come first, then the 16-byte tag:
    // keep only the start of the tag, and the row is refused.
    for (const kept of [12, 8, 4]) {
      const short = Buffer.concat([
        sealed.subarray(0, 13 + kept),
        sealed.subarray(13 + 16),
      ]);
      assert.throws(() => db.unseal(short), `tag of ${kept}`);
    }
    db.close();
  });

  test('says so, and changes nothing, when its keys can’t be unwrapped', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    db.close();
    const before = onDisk(dir);

    const opened = await openLauncherDb(dir, lostKeychain);
    assert.equal(opened.ok, false);
    assert.equal(!opened.ok && opened.problem, 'keys');
    assert.ok(!opened.ok && /Keychain/.test(opened.message));
    assert.deepEqual(onDisk(dir), before);

    // With the key back, all is there.
    const again = await open(dir);
    const { n } = again.sql.prepare('SELECT count(*) AS n FROM clip').get() as {
      n: number;
    };
    assert.equal(n, 1);
    again.close();
  });

  test('doesn’t make new keys over content it can’t read', async () => {
    const dir = newDir();
    const db = await open(dir);
    insertClip(db, 'kept');
    db.sql.exec("DELETE FROM meta WHERE key = 'keys'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'keys');
    // Nor over snippets alone.
    const other = newDir();
    const second = await open(other);
    second.sql
      .prepare(
        "INSERT INTO snippet (id, name, body, created, updated) VALUES ('a', ?, ?, 1, 1)",
      )
      .run(second.seal('n'), second.seal('t'));
    second.sql.exec("DELETE FROM meta WHERE key = 'keys'");
    second.close();
    const reopened = await openLauncherDb(other, sealer);
    assert.equal(!reopened.ok && reopened.problem, 'keys');
  });

  test('says so, and changes nothing, for a file that isn’t a database', async () => {
    const dir = newDir();
    await open(dir).then((db) => db.close());
    rmSync(path.join(dir, `${DB_FILE}-wal`), { force: true });
    rmSync(path.join(dir, `${DB_FILE}-shm`), { force: true });
    const file = path.join(dir, DB_FILE);
    writeFileSync(file, 'this is not a database at all, '.repeat(200));
    const before = readFileSync(file);
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'file');
    assert.deepEqual(readFileSync(file), before);
  });

  test('won’t open what a newer version wrote', async () => {
    const dir = newDir();
    const db = await open(dir);
    db.sql.exec("UPDATE meta SET value = '99' WHERE key = 'schema'");
    db.close();
    const opened = await openLauncherDb(dir, sealer);
    assert.equal(!opened.ok && opened.problem, 'newer');
  });

  test('a transaction is written whole or not at all', async () => {
    const db = await open(newDir());
    assert.throws(() =>
      db.transaction(() => {
        insertClip(db, 'one');
        throw new Error('half way');
      }),
    );
    const { n } = db.sql.prepare('SELECT count(*) AS n FROM clip').get() as {
      n: number;
    };
    assert.equal(n, 0);
    db.close();
  });

  test('keeps blobs sealed, under random names', async () => {
    const dir = newDir();
    const db = await open(dir);
    const picture = Buffer.from('PNG pretend picture bytes, quite private');
    const name = await db.writeBlob(picture);
    assert.match(name, /^[0-9a-f-]{36}$/);
    assert.notEqual(name, createHash('sha256').update(picture).digest('hex'));
    const file = readFileSync(path.join(dir, BLOBS_DIR, name));
    assert.equal(file.includes(picture), false);
    assert.deepEqual(await db.readBlob(name), picture);
    assert.deepEqual(await db.blobFiles(), [name]);
    await db.removeBlobs([name]);
    assert.deepEqual(await db.blobFiles(), []);
    await assert.rejects(db.readBlob('../launcher.db'));
    db.close();
  });

  test('erasing deletes the database, its blobs and Pad’s pictures', async () => {
    const dir = newDir();
    const db = await open(dir);
    await db.writeBlob(Buffer.from('x'));
    db.close();
    mkdirSync(path.join(dir, PAD_DIR));
    writeFileSync(path.join(dir, PAD_DIR, 'a'.repeat(32)), 'x');
    await eraseLauncherDb(dir);
    assert.equal(existsSync(path.join(dir, DB_FILE)), false);
    assert.equal(existsSync(path.join(dir, BLOBS_DIR)), false);
    assert.equal(existsSync(path.join(dir, PAD_DIR)), false);
  });
});

describe('the search index', () => {
  test('finds rows by the start of their words, all of them', () => {
    const index = openSearchIndex([
      { id: 1, text: 'Meeting notes for Thursday' },
      { id: 2, text: 'https://github.com/offlane/app/pull/12' },
      { id: 3, text: 'Café au lait' },
    ]);
    assert.deepEqual(index.search('meet'), new Set([1]));
    assert.deepEqual(index.search('git pull'), new Set([2]));
    assert.deepEqual(index.search('cafe'), new Set([3]));
    assert.deepEqual(index.search('notes friday'), new Set());
    assert.equal(index.search('  '), null);
    index.set(1, 'something else');
    assert.deepEqual(index.search('meet'), new Set());
    index.remove(2);
    assert.deepEqual(index.search('github'), new Set());
    index.close();
  });

  test('nothing typed is taken for its own syntax', () => {
    assert.equal(matchQuery('a" OR *'), '"a"* AND "OR"*');
    const index = openSearchIndex([{ id: 1, text: 'NEAR AND NOT' }]);
    assert.deepEqual(index.search('near( "and'), new Set([1]));
    index.close();
  });
});
