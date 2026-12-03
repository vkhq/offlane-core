import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  LOCAL_CONNECTION,
  connectionOf,
  isOwnerKey,
  localOwner,
  onConnection,
  ownerKey,
  pageOf,
  sameConnection,
} from '../../../shared/core/owner';

test('a key names a connection and a page on it', () => {
  const key = ownerKey('c7', 3);
  assert.equal(key, 'c7:3');
  assert.equal(connectionOf(key), 'c7');
  assert.equal(pageOf(key), '3');
  assert.ok(isOwnerKey(key));
  assert.equal(ownerKey('c7', 'main'), 'c7:main');
  assert.equal(localOwner(12), `${LOCAL_CONNECTION}:12`);
});

test('the same page on two connections is two owners', () => {
  const a = ownerKey('c1', 1);
  const b = ownerKey('c2', 1);
  assert.notEqual(a, b);
  assert.equal(sameConnection(a, b), false);
  assert.ok(sameConnection(a, ownerKey('c1', 2)));
  assert.ok(onConnection(a, 'c1'));
  // One connection's name being the start of another's isn't the same one.
  assert.equal(onConnection(ownerKey('c10', 1), 'c1'), false);
  assert.equal(sameConnection(ownerKey('c10', 1), a), false);
});

test('a key that couldn’t be told apart from another is refused', () => {
  for (const [connection, page] of [
    ['', 1],
    ['c:1', 1],
    ['c1', 'a:b'],
    ['c1', ''],
    ['c1', -1],
    ['c1', 1.5],
    ['c1', Number.NaN],
    ['c1', Number.MAX_SAFE_INTEGER + 1],
    ['c1', 'x'.repeat(65)],
    ['x'.repeat(65), 1],
    ['c 1', 1],
    ['c1', '../x'],
    [undefined, 1],
    ['c1', null],
  ] as const) {
    assert.throws(
      () => ownerKey(connection as never, page as never),
      /owner/,
      `${String(connection)} ${String(page)}`,
    );
  }
});

test('only a well-made key is one', () => {
  for (const value of [
    '',
    ':',
    'c1:',
    ':1',
    'c1:1:2',
    'c1',
    'c 1:1',
    1,
    null,
    undefined,
    {},
  ]) {
    assert.equal(isOwnerKey(value), false, String(value));
  }
});
