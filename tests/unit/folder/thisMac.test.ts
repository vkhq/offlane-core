// SPDX-License-Identifier: GPL-3.0-or-later
// This Mac's id: made once, kept, and made again when the file holding it
// was copied from another Mac. The hardware id is faked; the folder is a
// temporary one.
import assert from 'node:assert/strict';
import {
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

import {
  isMacId,
  machineFingerprint,
  THIS_MAC_FILE,
  thisMacId,
} from '../../../src/folder/thisMac';

let dir: string;

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'offlane-mac-')));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const hardware = (id: string | null) => async () => id;
const A = 'AAAAAAAA-1111-2222-3333-444444444444';
const B = 'BBBBBBBB-1111-2222-3333-444444444444';

test('made once, then the same each time', async () => {
  const first = await thisMacId(dir, hardware(A));
  assert.ok(isMacId(first));
  assert.equal(await thisMacId(dir, hardware(A)), first);
  const info = await stat(path.join(dir, THIS_MAC_FILE));
  assert.equal(info.mode & 0o777, 0o600);
});

test('the hardware id itself is never kept', async () => {
  await thisMacId(dir, hardware(A));
  const text = await readFile(path.join(dir, THIS_MAC_FILE), 'utf8');
  assert.doesNotMatch(text, /AAAAAAAA/i);
  assert.match(text, new RegExp(machineFingerprint(A)));
});

test('copied to another Mac, a new id is made there', async () => {
  const first = await thisMacId(dir, hardware(A));
  const second = await thisMacId(dir, hardware(B));
  assert.notEqual(second, first);
  assert.equal(await thisMacId(dir, hardware(B)), second);
});

test('a hardware id that can’t be read now keeps the id', async () => {
  const first = await thisMacId(dir, hardware(A));
  assert.equal(await thisMacId(dir, hardware(null)), first);
  assert.equal(
    await thisMacId(dir, async () => {
      throw new Error('no');
    }),
    first,
  );
  // Made without one, the id is kept once the hardware id can be read.
  const other = await realpath(
    await mkdtemp(path.join(tmpdir(), 'offlane-mac-')),
  );
  try {
    const made = await thisMacId(other, hardware(null));
    assert.equal(await thisMacId(other, hardware(A)), made);
    // Its fingerprint is kept from then on, so a copy is told apart.
    assert.notEqual(await thisMacId(other, hardware(B)), made);
  } finally {
    await rm(other, { recursive: true, force: true });
  }
});

test('a damaged file, or a link in its place, gives a new id', async () => {
  await writeFile(path.join(dir, THIS_MAC_FILE), '{"v":1,"id":');
  assert.ok(isMacId(await thisMacId(dir, hardware(A))));

  const elsewhere = path.join(dir, 'elsewhere.json');
  const planted = JSON.stringify({
    v: 1,
    id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    machine: machineFingerprint(A),
  });
  await writeFile(elsewhere, planted);
  await rm(path.join(dir, THIS_MAC_FILE));
  await symlink(elsewhere, path.join(dir, THIS_MAC_FILE));
  const id = await thisMacId(dir, hardware(A));
  assert.notEqual(id, '7c9e6679-7425-40de-944b-e07fc1f90ae7');
  // What the link pointed to is left as it was.
  assert.equal(await readFile(elsewhere, 'utf8'), planted);
});
