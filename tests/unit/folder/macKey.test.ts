// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's key as this Mac keeps it, wrapped by the Keychain:
// given only for its own folder, never read through a link or from a file
// that isn't whole, left alone when the Keychain can't unwrap it now, and
// gone entirely when forgotten. Always in a temporary folder.
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { makeFolderKey } from '../../../src/folder/key';
import { MAC_KEY_FILE, macFolderKey } from '../../../src/folder/macKey';
import type { KeySealer } from '../../../src/launcher/db';

// Through the link the temporary folder is reached by on a Mac.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'folder-key-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => path.join(root, `mac-${++dirs}`);

const FOLDER = 'b6f1c2d4-5e7a-4c3b-9d8e-0f1a2b3c4d5e';

/** A Keychain of this test's own: wraps by turning every byte about, with a
 *  start of its own, so what it wraps is never kept as it was. */
function fakeKeychain(): KeySealer & { refuse: boolean } {
  const START = Buffer.from('wrapped:');
  return {
    refuse: false,
    encrypt(text) {
      const bytes = Buffer.from(text, 'utf8').map((byte) => byte ^ 0x5a);
      return Promise.resolve(Buffer.concat([START, bytes]));
    },
    decrypt(data) {
      if (this.refuse) return Promise.reject(new Error('Keychain locked'));
      if (!data.subarray(0, START.length).equals(START)) {
        return Promise.reject(new Error('Not wrapped here'));
      }
      const bytes = data.subarray(START.length).map((byte) => byte ^ 0x5a);
      return Promise.resolve(Buffer.from(bytes).toString('utf8'));
    },
  };
}

describe('the folder key on this Mac', () => {
  test('is kept and given back for its own folder', async () => {
    const dir = newDir();
    const keychain = fakeKeychain();
    const key = makeFolderKey();
    await macFolderKey(dir, keychain).keep(FOLDER, key);
    // Read by a store made again, as after the core is started again.
    assert.deepEqual(await macFolderKey(dir, keychain).read(FOLDER), key);
  });

  test('is never given for another folder', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    await store.keep(FOLDER, makeFolderKey());
    assert.equal(await store.read('another-folder'), null);
    assert.equal(await store.read(''), null);
  });

  test('none is kept at first', async () => {
    assert.equal(
      await macFolderKey(newDir(), fakeKeychain()).read(FOLDER),
      null,
    );
  });

  test('is kept wrapped, readable by this user alone, in a folder of its own', async () => {
    const dir = newDir();
    const key = makeFolderKey();
    await macFolderKey(dir, fakeKeychain()).keep(FOLDER, key);
    const file = path.join(dir, MAC_KEY_FILE);
    const text = readFileSync(file, 'utf8');
    assert.equal(text.includes(key.toString('base64')), false);
    assert.equal(text.includes(key.toString('hex')), false);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.deepEqual(readdirSync(dir), [MAC_KEY_FILE]);
  });

  test('keeping another folder’s key replaces the first', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    const second = makeFolderKey();
    await store.keep(FOLDER, makeFolderKey());
    await store.keep('another-folder', second);
    assert.equal(await store.read(FOLDER), null);
    assert.deepEqual(await store.read('another-folder'), second);
  });

  test('forgotten, nothing of it is left', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    await store.keep(FOLDER, makeFolderKey());
    await store.forget();
    assert.equal(await store.read(FOLDER), null);
    assert.deepEqual(readdirSync(dir), []);
    // Forgetting what isn't there is no failure.
    await store.forget();
  });

  test('forgotten after a write was stopped half-way, nothing of it is left', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    await store.keep(FOLDER, makeFolderKey());
    // What a write leaves beside the file when the core is stopped before
    // it is swapped in: a wrapped key all the same.
    const stopped = `${MAC_KEY_FILE}.0f1e2d3c-4b5a-4968-8776-655443322110.tmp`;
    writeFileSync(
      path.join(dir, stopped),
      readFileSync(path.join(dir, MAC_KEY_FILE)),
    );
    writeFileSync(path.join(dir, 'someone-else.json'), '{}');
    await store.forget();
    assert.deepEqual(readdirSync(dir), ['someone-else.json']);
  });

  test('a key kept while it is being forgotten is never left behind', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    const keeping = store.keep(FOLDER, makeFolderKey());
    const forgetting = store.forget();
    await Promise.all([keeping, forgetting]);
    assert.equal(await store.read(FOLDER), null);
    assert.deepEqual(readdirSync(dir), []);
  });

  test('of many kept at once, the last is the one left', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    const keys = Array.from({ length: 20 }, () => makeFolderKey());
    await Promise.all(keys.map((key) => store.keep(FOLDER, key)));
    assert.deepEqual(await store.read(FOLDER), keys.at(-1));
    assert.deepEqual(readdirSync(dir), [MAC_KEY_FILE]);
  });

  test('a Keychain that can’t unwrap it now gives no key, and the file is kept', async () => {
    const dir = newDir();
    const keychain = fakeKeychain();
    const key = makeFolderKey();
    const store = macFolderKey(dir, keychain);
    await store.keep(FOLDER, key);
    const before = readFileSync(path.join(dir, MAC_KEY_FILE));
    keychain.refuse = true;
    assert.equal(await store.read(FOLDER), null);
    assert.deepEqual(readFileSync(path.join(dir, MAC_KEY_FILE)), before);
    keychain.refuse = false;
    assert.deepEqual(await store.read(FOLDER), key);
  });

  test('a file cut short, changed or of another kind gives no key, and is left as it is', async () => {
    const keychain = fakeKeychain();
    const made = newDir();
    await macFolderKey(made, keychain).keep(FOLDER, makeFolderKey());
    const whole = readFileSync(path.join(made, MAC_KEY_FILE), 'utf8');
    const kept = JSON.parse(whole) as Record<string, unknown>;
    const wrongKey = await keychain.encrypt(
      makeFolderKey().subarray(1).toString('base64'),
    );
    const notBase64 = await keychain.encrypt('not a key at all');
    for (const text of [
      '',
      whole.slice(0, whole.length / 2),
      'null',
      '[]',
      JSON.stringify({ ...kept, v: 2 }),
      JSON.stringify({ ...kept, wrapped: 42 }),
      JSON.stringify({ ...kept, wrapped: 'bm90IHdyYXBwZWQ=' }),
      JSON.stringify({ ...kept, wrapped: wrongKey.toString('base64') }),
      JSON.stringify({ ...kept, wrapped: notBase64.toString('base64') }),
    ]) {
      const dir = newDir();
      const store = macFolderKey(dir, keychain);
      await store.keep(FOLDER, makeFolderKey());
      writeFileSync(path.join(dir, MAC_KEY_FILE), text);
      assert.equal(await store.read(FOLDER), null, text);
      assert.equal(readFileSync(path.join(dir, MAC_KEY_FILE), 'utf8'), text);
    }
  });

  test('a file too large is never read', async () => {
    const dir = newDir();
    const store = macFolderKey(dir, fakeKeychain());
    await store.keep(FOLDER, makeFolderKey());
    writeFileSync(path.join(dir, MAC_KEY_FILE), ' '.repeat(65 * 1024));
    assert.equal(await store.read(FOLDER), null);
  });

  test('a link in its place is never followed', async () => {
    const keychain = fakeKeychain();
    const elsewhere = newDir();
    await macFolderKey(elsewhere, keychain).keep(FOLDER, makeFolderKey());
    const target = readFileSync(path.join(elsewhere, MAC_KEY_FILE));
    const dir = newDir();
    mkdirSync(dir);
    symlinkSync(
      path.join(elsewhere, MAC_KEY_FILE),
      path.join(dir, MAC_KEY_FILE),
    );
    const store = macFolderKey(dir, keychain);
    assert.equal(await store.read(FOLDER), null);
    // Keeping a key puts a file of its own in the link's place, and leaves
    // what the link pointed at as it was.
    const mine = makeFolderKey();
    await store.keep(FOLDER, mine);
    assert.equal(lstatSync(path.join(dir, MAC_KEY_FILE)).isFile(), true);
    assert.deepEqual(readdirSync(dir), [MAC_KEY_FILE]);
    assert.deepEqual(await store.read(FOLDER), mine);
    assert.deepEqual(readFileSync(path.join(elsewhere, MAC_KEY_FILE)), target);
  });

  test('a folder in the file’s place gives no key', async () => {
    const dir = newDir();
    mkdirSync(path.join(dir, MAC_KEY_FILE), { recursive: true });
    assert.equal(await macFolderKey(dir, fakeKeychain()).read(FOLDER), null);
  });

  test('a write the disk refuses fails, and leaves nothing beside it', async () => {
    // A folder can't be made where a file is. (Run as root, as tests may
    // be, a folder's mode wouldn't stop a write.)
    const blocked = path.join(newDir(), 'not-a-folder');
    mkdirSync(path.dirname(blocked));
    writeFileSync(blocked, 'a file');
    await assert.rejects(
      macFolderKey(blocked, fakeKeychain()).keep(FOLDER, makeFolderKey()),
    );
    assert.equal(readFileSync(blocked, 'utf8'), 'a file');
    assert.deepEqual(readdirSync(path.dirname(blocked)), ['not-a-folder']);
  });

  test('a key the Keychain won’t wrap is never kept, and the one there stays', async () => {
    const dir = newDir();
    const keychain = fakeKeychain();
    const store = macFolderKey(dir, keychain);
    const key = makeFolderKey();
    await store.keep(FOLDER, key);
    keychain.encrypt = () => Promise.reject(new Error('Keychain locked'));
    await assert.rejects(store.keep(FOLDER, makeFolderKey()), /locked/);
    assert.deepEqual(await store.read(FOLDER), key);
    assert.deepEqual(readdirSync(dir), [MAC_KEY_FILE]);
    // And a failure doesn't stop what is asked for next.
    await store.forget();
    assert.equal(await store.read(FOLDER), null);
  });

  test('a key that isn’t whole is never kept', async () => {
    const dir = newDir();
    await assert.rejects(
      macFolderKey(dir, fakeKeychain()).keep(FOLDER, Buffer.alloc(16)),
      /Not a folder key/,
    );
    assert.equal(existsSync(dir), false);
  });
});
