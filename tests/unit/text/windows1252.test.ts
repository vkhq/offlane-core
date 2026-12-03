import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeWindows1252 } from '../../../shared/text/windows1252';

test('Windows’ quotes, dashes and euro are read as themselves', () => {
  const bytes = Uint8Array.from([0x93, 0x48, 0x69, 0x94, 0x20, 0x96, 0x80]);
  assert.equal(decodeWindows1252(bytes), '“Hi” –€');
});

test('the rest is Latin-1, and unused places stay as they are', () => {
  assert.equal(decodeWindows1252(Uint8Array.from([0xe9, 0xff])), 'éÿ');
  assert.equal(decodeWindows1252(Uint8Array.from([0x81])), '\x81');
  assert.equal(decodeWindows1252(Uint8Array.from([0x41])), 'A');
});

test('a long file is read whole', () => {
  const bytes = new Uint8Array(100_000).fill(0x92);
  const text = decodeWindows1252(bytes);
  assert.equal(text.length, 100_000);
  assert.ok([...text].every((c) => c === '’'));
});
