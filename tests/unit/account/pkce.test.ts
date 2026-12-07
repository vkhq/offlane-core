// SPDX-License-Identifier: GPL-3.0-or-later
// The proof key's parts, checked against the standard's own example.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  challengeOf,
  randomSecret,
  sameSecret,
  SECRET_BYTES,
} from '../../../src/account/pkce';

describe('proof key', () => {
  test('the challenge matches RFC 7636, appendix B', () => {
    // The appendix's 32 bytes, its verifier and its challenge.
    const bytes = Uint8Array.from([
      116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187,
      186, 22, 212, 37, 77, 105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141,
      121,
    ]);
    const verifier = randomSecret(() => bytes);
    assert.equal(verifier, 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    assert.equal(
      challengeOf(verifier),
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  test('a secret is 32 random bytes, as base64url', () => {
    const one = randomSecret();
    const two = randomSecret();
    assert.match(one, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(Buffer.from(one, 'base64url').length, SECRET_BYTES);
    assert.notEqual(one, two);
  });

  test('a random source that gives too little is refused', () => {
    assert.throws(() => randomSecret(() => new Uint8Array(8)));
    assert.throws(() => randomSecret(() => new Uint8Array(0)));
  });

  test('secrets compare equal only when they are the same', () => {
    const kept = randomSecret();
    assert.equal(sameSecret(kept, kept), true);
    assert.equal(sameSecret(`${kept.slice(0, -1)}!`, kept), false);
    // Different lengths are compared, not thrown on.
    assert.equal(sameSecret(kept.slice(0, 10), kept), false);
    assert.equal(sameSecret('', kept), false);
  });
});
