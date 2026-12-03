// SPDX-License-Identifier: GPL-3.0-or-later
// Access keys: random, shaped as ours, kept only as a hash, and compared
// without regard to where two hashes differ.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  hashIfKey,
  hashKey,
  isKeyHash,
  newGrantId,
  newKey,
  sameHash,
} from '../../../src/grants/keys';
import { isGrantId, isKeyShaped } from '../../../shared/core/grants';

test('a new key is ours, and never the same twice', () => {
  const keys = new Set(Array.from({ length: 200 }, newKey));
  assert.equal(keys.size, 200);
  for (const key of keys) assert.ok(isKeyShaped(key), key);
});

test('a new grant id is ours, and never the same twice', () => {
  const ids = new Set(Array.from({ length: 200 }, newGrantId));
  assert.equal(ids.size, 200);
  for (const id of ids) assert.ok(isGrantId(id), id);
});

test('a key’s hash is its SHA-256 and holds nothing of it', () => {
  const key = newKey();
  const hash = hashKey(key);
  assert.ok(isKeyHash(hash));
  assert.equal(hash, hashKey(key));
  assert.notEqual(hash, hashKey(newKey()));
  assert.ok(!hash.includes(key.slice(4, 12)));
});

test('hashes match only when equal, and only when they are hashes', () => {
  const a = hashKey(newKey());
  const b = hashKey(newKey());
  assert.ok(sameHash(a, a));
  assert.ok(!sameHash(a, b));
  assert.ok(!sameHash(a, a.toUpperCase()));
  assert.ok(!sameHash('', ''));
  assert.ok(!sameHash(a.slice(0, 63), a.slice(0, 63)));
});

test('junk sent as a key is never hashed', () => {
  for (const junk of [undefined, null, 42, '', 'olk_short', 'x'.repeat(1e6)]) {
    assert.equal(hashIfKey(junk), null);
  }
  const key = newKey();
  assert.equal(hashIfKey(key), hashKey(key));
});
