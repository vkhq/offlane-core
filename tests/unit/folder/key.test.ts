// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's key, locked by the person's password: a wrong
// password is told from a lock that was changed, cut short or taken from
// another folder, and changing the password keeps the key.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  FOLDER_KEY_PROBLEMS,
  folderPasswordProblem,
} from '../../../shared/folder/password';
import { sealBackup } from '../../../src/launcher/backupFile';
import {
  FOLDER_KEY_BYTES,
  FOLDER_KEY_COST,
  type KeyLock,
  keyFitsLock,
  lockFolderKey,
  makeFolderKey,
  unlockFolderKey,
} from '../../../src/folder/key';

/** The least cost a lock may have, as the real one takes too long for every
 *  test. One test below uses the real one. */
const COST = 10;
const PASSWORD = 'correct horse battery';
const FOLDER = 'b6f1c2d4-5e7a-4c3b-9d8e-0f1a2b3c4d5e';
const OTHER_FOLDER = '0a9b8c7d-6e5f-4a3b-8c2d-1e0f9a8b7c6d';

const lockOf = (key = makeFolderKey(), password = PASSWORD, folder = FOLDER) =>
  lockFolderKey(key, password, folder, COST);

/** The lock with one of its byte fields changed by one bit. */
function flipped(lock: KeyLock, field: keyof KeyLock, at = 0): KeyLock {
  const bytes = Buffer.from(lock[field] as string, 'base64');
  bytes[at % bytes.length] ^= 1;
  return { ...lock, [field]: bytes.toString('base64') };
}

const BYTE_FIELDS = [
  'salt',
  'iv',
  'check',
  'fingerprint',
  'key',
  'sum',
] as const satisfies readonly (keyof KeyLock)[];

describe('the folder key', () => {
  test('a new key is random and whole', () => {
    const one = makeFolderKey();
    assert.equal(one.length, FOLDER_KEY_BYTES);
    assert.notDeepEqual(one, makeFolderKey());
  });

  test('locked with a password, it opens with that password', async () => {
    const key = makeFolderKey();
    const lock = await lockOf(key);
    // Kept as JSON in the folder, so it must come back the same from there.
    const kept: unknown = JSON.parse(JSON.stringify(lock));
    const opened = await unlockFolderKey(kept, PASSWORD, FOLDER);
    assert.deepEqual(opened, { ok: true, key });
  });

  test('the lock holds nothing of the key or the password as they are', async () => {
    const key = makeFolderKey();
    const text = JSON.stringify(await lockOf(key));
    assert.equal(text.includes(key.toString('base64')), false);
    assert.equal(text.includes(key.toString('hex')), false);
    assert.equal(text.includes(PASSWORD), false);
  });

  test('the same key locked twice gives two different locks', async () => {
    const key = makeFolderKey();
    const one = await lockOf(key);
    const two = await lockOf(key);
    assert.notEqual(one.salt, two.salt);
    assert.notEqual(one.key, two.key);
  });

  test('a wrong password is said to be wrong, not damage', async () => {
    const lock = await lockOf();
    for (const wrong of ['', 'correct horse batterz', PASSWORD + ' ']) {
      assert.deepEqual(await unlockFolderKey(lock, wrong, FOLDER), {
        ok: false,
        problem: 'password',
      });
    }
  });

  test('a password typed with its accents made another way still opens it', async () => {
    const composed = 'café au lait';
    const decomposed = 'café au lait';
    const key = makeFolderKey();
    const lock = await lockOf(key, composed);
    assert.deepEqual(await unlockFolderKey(lock, decomposed, FOLDER), {
      ok: true,
      key,
    });
  });

  test('a lock changed by one bit anywhere is said to be damaged', async () => {
    const lock = await lockOf();
    for (const field of BYTE_FIELDS) {
      const bytes = Buffer.from(lock[field], 'base64').length;
      for (let at = 0; at < bytes; at += 5) {
        assert.deepEqual(
          await unlockFolderKey(flipped(lock, field, at), PASSWORD, FOLDER),
          { ok: false, problem: 'damaged' },
          `${field} at ${at}`,
        );
      }
    }
  });

  test('a lock whose cost was changed is damaged, and never run at that cost', async () => {
    const lock = await lockOf();
    for (const cost of [COST + 1, 11, 9, 30, 1000, -1, 10.5, '10', null]) {
      assert.deepEqual(
        await unlockFolderKey({ ...lock, cost }, PASSWORD, FOLDER),
        { ok: false, problem: 'damaged' },
        String(cost),
      );
    }
  });

  test('a lock cut short is damaged', async () => {
    const lock = await lockOf();
    for (const field of [...BYTE_FIELDS, 'format', 'cost'] as const) {
      const { [field]: _gone, ...rest } = lock;
      assert.deepEqual(await unlockFolderKey(rest, PASSWORD, FOLDER), {
        ok: false,
        problem: 'damaged',
      });
    }
    for (const field of BYTE_FIELDS) {
      const short = { ...lock, [field]: lock[field].slice(0, -4) };
      assert.deepEqual(await unlockFolderKey(short, PASSWORD, FOLDER), {
        ok: false,
        problem: 'damaged',
      });
    }
    // The text of the folder's description, cut short, isn't JSON at all;
    // what its reader gives for that is never taken for a lock.
    for (const value of [{}, [], 'lock', 42, true]) {
      assert.deepEqual(await unlockFolderKey(value, PASSWORD, FOLDER), {
        ok: false,
        problem: 'damaged',
      });
    }
  });

  test('base64 that only Node would read is refused', async () => {
    const lock = await lockOf();
    // Node reads past what isn't base64, and URL-safe letters, as if they
    // were; the lock is only what Offlane writes.
    for (const salt of [
      lock.salt.replace(/=+$/, ''),
      ` ${lock.salt}`,
      lock.salt.replaceAll('+', '-').replaceAll('/', '_'),
    ]) {
      if (salt === lock.salt) continue;
      assert.deepEqual(
        await unlockFolderKey({ ...lock, salt }, PASSWORD, FOLDER),
        { ok: false, problem: 'damaged' },
      );
    }
  });

  test('no lock is said to be none', async () => {
    for (const none of [undefined, null]) {
      assert.deepEqual(await unlockFolderKey(none, PASSWORD, FOLDER), {
        ok: false,
        problem: 'none',
      });
    }
  });

  test('a lock made a newer way is newer, and a format that is no number is damage', async () => {
    const lock = await lockOf();
    assert.deepEqual(
      await unlockFolderKey({ ...lock, format: 2 }, PASSWORD, FOLDER),
      { ok: false, problem: 'newer' },
    );
    for (const format of [0, -1, 1.5, '1', null]) {
      assert.deepEqual(
        await unlockFolderKey({ ...lock, format }, PASSWORD, FOLDER),
        { ok: false, problem: 'damaged' },
      );
    }
  });

  test('a lock taken from another folder is refused, even with its password', async () => {
    const ours = await lockOf();
    const theirs = await lockOf(makeFolderKey(), PASSWORD, OTHER_FOLDER);
    assert.deepEqual(await unlockFolderKey(theirs, PASSWORD, FOLDER), {
      ok: false,
      problem: 'damaged',
    });
    // And two folders' locks swapped: each refused in the other.
    assert.deepEqual(await unlockFolderKey(ours, PASSWORD, OTHER_FOLDER), {
      ok: false,
      problem: 'damaged',
    });
    for (const folder of ['', 'x'.repeat(201)]) {
      assert.deepEqual(await unlockFolderKey(ours, PASSWORD, folder), {
        ok: false,
        problem: 'damaged',
      });
    }
  });

  test('a lock with parts of two locks is refused', async () => {
    const one = await lockOf();
    const two = await lockOf();
    for (const field of BYTE_FIELDS) {
      const mixed = { ...one, [field]: two[field] };
      const opened = await unlockFolderKey(mixed, PASSWORD, FOLDER);
      assert.equal(opened.ok, false, field);
    }
  });

  test('a check that was changed is damage with the right password, and a wrong password still wrong', async () => {
    const one = await lockOf();
    const two = await lockOf();
    // The plain sum leaves the check out, so a changed check is found by
    // the sealing, which is tied to the check the password gives.
    for (const changed of [
      flipped(one, 'check'),
      flipped(one, 'check', 15),
      { ...one, check: two.check },
    ]) {
      assert.deepEqual(await unlockFolderKey(changed, PASSWORD, FOLDER), {
        ok: false,
        problem: 'damaged',
      });
      assert.deepEqual(
        await unlockFolderKey(changed, 'not the password', FOLDER),
        { ok: false, problem: 'password' },
      );
    }
  });

  test('a check that was changed, in a lock from another folder, is never opened', async () => {
    const theirs = await lockOf(makeFolderKey(), PASSWORD, OTHER_FOLDER);
    const opened = await unlockFolderKey(
      flipped(theirs, 'check'),
      PASSWORD,
      FOLDER,
    );
    assert.equal(opened.ok, false);
  });

  test('a backup file is not a lock', async () => {
    const backup = await sealBackup({ v: 1 }, PASSWORD, COST);
    assert.deepEqual(
      await unlockFolderKey(backup.toString('base64'), PASSWORD, FOLDER),
      { ok: false, problem: 'damaged' },
    );
  });

  test('changing the password locks the same key again', async () => {
    const key = makeFolderKey();
    const before = await lockOf(key);
    const opened = await unlockFolderKey(before, PASSWORD, FOLDER);
    assert.ok(opened.ok);
    const after = await lockOf(opened.key, 'a new password here');
    assert.deepEqual(
      await unlockFolderKey(after, 'a new password here', FOLDER),
      { ok: true, key },
    );
    assert.deepEqual(await unlockFolderKey(after, PASSWORD, FOLDER), {
      ok: false,
      problem: 'password',
    });
    assert.equal(after.fingerprint, before.fingerprint);
  });

  test('this Mac’s key is told from another without the password', async () => {
    const key = makeFolderKey();
    const lock = await lockOf(key);
    assert.equal(keyFitsLock(key, lock), true);
    assert.equal(keyFitsLock(makeFolderKey(), lock), false);
    assert.equal(keyFitsLock(key.subarray(1), lock), false);
    assert.equal(keyFitsLock(key, flipped(lock, 'fingerprint')), false);
    assert.equal(keyFitsLock(key, null), false);
    assert.equal(keyFitsLock(key, { ...lock, format: 2 }), false);
  });

  test('a key, folder or cost that isn’t one is never locked', async () => {
    await assert.rejects(
      lockFolderKey(Buffer.alloc(16), PASSWORD, FOLDER, COST),
      /Not a folder key/,
    );
    await assert.rejects(
      lockFolderKey(makeFolderKey(), PASSWORD, '', COST),
      /Not a folder id/,
    );
    // A password the folder's rules refuse never locks its key, as an
    // empty one would leave every locked file open to anyone.
    for (const password of ['', 'short', 'x'.repeat(1001)]) {
      await assert.rejects(
        lockFolderKey(makeFolderKey(), password, FOLDER, COST),
        /Not a password/,
      );
    }
    for (const cost of [9, 19, 12.5]) {
      await assert.rejects(
        lockFolderKey(makeFolderKey(), PASSWORD, FOLDER, cost),
        /Not a cost/,
      );
    }
  });

  test('the real cost is higher than a backup’s, and opens', async () => {
    const key = makeFolderKey();
    const lock = await lockFolderKey(key, PASSWORD, FOLDER);
    assert.equal(lock.cost, FOLDER_KEY_COST);
    assert.ok(FOLDER_KEY_COST > 15);
    assert.deepEqual(await unlockFolderKey(lock, PASSWORD, FOLDER), {
      ok: true,
      key,
    });
  });

  test('what is said holds nothing of the folder or the password', () => {
    for (const message of Object.values(FOLDER_KEY_PROBLEMS)) {
      assert.equal(message.includes(FOLDER), false);
      assert.equal(message.includes(PASSWORD), false);
    }
    assert.equal(folderPasswordProblem(PASSWORD), null);
    assert.match(folderPasswordProblem('short') ?? '', /at least/);
  });
});
