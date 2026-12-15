// SPDX-License-Identifier: GPL-3.0-or-later
// Snapshots of the working copy: sealed, read back whole, the last five
// kept, and one cut short never taken for one. The Keychain is faked; the
// folder is a temporary one.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import {
  KEPT_SNAPSHOTS,
  listSnapshots,
  makeSnapshot,
  readSnapshot,
  SNAPSHOTS_DIR,
  type SnapshotItem,
} from '../../../src/folder/snapshots';
import type { KeySealer } from '../../../src/launcher/db';

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-snap-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** A stand-in for the Keychain: anything it wraps is marked, so a test can
 *  tell, and only it unwraps. */
const fakeSealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => {
    const text = data.toString('utf8');
    if (!text.startsWith('sealed:')) throw new Error('Not ours.');
    return text.slice('sealed:'.length);
  },
};

const items: SnapshotItem[] = [
  { kind: 'snippet', id: 'ab12', text: '{"value":{"text":"a secret"}}' },
  { kind: 'snippet', id: 'cd34', text: '{"value":{"text":"another"}}' },
  { kind: 'quicklink', id: 'ef56', text: '{"value":{"url":"x"}}' },
];

let clock = Date.UTC(2026, 11, 15, 9, 0, 0);
const now = () => (clock += 1000);

test('read back as it was made, and nothing readable on the disk', async () => {
  const name = await makeSnapshot(dir, fakeSealer, items, now);
  assert.deepEqual(await listSnapshots(dir), [name]);
  const read = await readSnapshot(dir, name, fakeSealer);
  assert.equal(read.unreadable, 0);
  assert.deepEqual(
    read.items.sort((a, b) => a.id.localeCompare(b.id)),
    items,
  );
  const file = path.join(dir, SNAPSHOTS_DIR, name, 'snippet', 'ab12.locked');
  assert.doesNotMatch(await readFile(file, 'latin1'), /secret/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal(
    (await stat(path.join(dir, SNAPSHOTS_DIR, name))).mode & 0o777,
    0o700,
  );
});

test('only the newest five are kept, newest first', async () => {
  const names: string[] = [];
  for (let at = 0; at < KEPT_SNAPSHOTS + 3; at += 1) {
    names.push(await makeSnapshot(dir, fakeSealer, items.slice(0, 1), now));
  }
  assert.deepEqual(
    await listSnapshots(dir),
    names.slice(-KEPT_SNAPSHOTS).reverse(),
  );
});

test('one stopped half-way is never one, and is cleared at the next', async () => {
  const failing = (async function* () {
    yield items[0];
    throw new Error('stopped');
  })();
  await assert.rejects(makeSnapshot(dir, fakeSealer, failing, now));
  assert.deepEqual(await listSnapshots(dir), []);
  assert.deepEqual(await readdir(path.join(dir, SNAPSHOTS_DIR)), []);

  // A core stopped while making one leaves it hidden.
  const left = path.join(dir, SNAPSHOTS_DIR, '.making-20261215T090000000Z-aa');
  await mkdir(left);
  await writeFile(path.join(left, 'key'), 'x');
  assert.deepEqual(await listSnapshots(dir), []);
  await makeSnapshot(dir, fakeSealer, items, now);
  const names = await readdir(path.join(dir, SNAPSHOTS_DIR));
  assert.equal(names.length, 1);
  assert.ok(!names[0].startsWith('.'));
});

test('a changed item is left out and counted; a key not ours throws', async () => {
  const name = await makeSnapshot(dir, fakeSealer, items, now);
  const file = path.join(dir, SNAPSHOTS_DIR, name, 'snippet', 'cd34.locked');
  const bytes = await readFile(file);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(file, bytes);
  // One moved into another's place is refused too.
  await writeFile(
    path.join(dir, SNAPSHOTS_DIR, name, 'snippet', 'zz99.locked'),
    await readFile(
      path.join(dir, SNAPSHOTS_DIR, name, 'snippet', 'ab12.locked'),
    ),
  );
  const read = await readSnapshot(dir, name, fakeSealer);
  assert.equal(read.unreadable, 2);
  assert.deepEqual(read.items.map((item) => item.id).sort(), ['ab12', 'ef56']);
  await writeFile(path.join(dir, SNAPSHOTS_DIR, name, 'key'), 'not ours');
  await assert.rejects(readSnapshot(dir, name, fakeSealer));
  await assert.rejects(readSnapshot(dir, '../x', fakeSealer));
});

test('items that can’t name a file are left out', async () => {
  const name = await makeSnapshot(
    dir,
    fakeSealer,
    [
      { kind: 'snippet', id: '../up', text: 'x' },
      { kind: 'nothing' as 'snippet', id: 'ab', text: 'x' },
      items[0],
    ],
    now,
  );
  const read = await readSnapshot(dir, name, fakeSealer);
  assert.deepEqual(read.items, [items[0]]);
});
