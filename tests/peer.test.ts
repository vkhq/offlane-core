// SPDX-License-Identifier: GPL-3.0-or-later
// The first gate of every connection: the same user as the core and, in a
// packaged core, code it recognises. Each refusal is checked, and what the
// peer check returns is itself treated as untrusted.

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { admitPeer } from '../src/transport/peer';

const packaged = { uid: 501, packaged: true };
const unpackaged = { uid: 501, packaged: false };

test('the same user, as our own binary or the bridge, is let in', () => {
  for (const code of ['own', 'bridge'] as const) {
    assert.deepEqual(admitPeer({ uid: 501, pid: 77, code }, packaged), {
      admitted: true,
      peer: { uid: 501, pid: 77, code },
    });
  }
});

test('another user is turned away, whatever its code', () => {
  for (const core of [packaged, unpackaged]) {
    for (const code of ['own', 'bridge', 'launcher', 'unknown']) {
      assert.deepEqual(admitPeer({ uid: 502, pid: 77, code }, core), {
        admitted: false,
        why: 'other-user',
      });
    }
  }
  // Root is another user too.
  assert.equal(
    admitPeer({ uid: 0, pid: 1, code: 'own' }, packaged).admitted,
    false,
  );
});

test('Offlane’s launcher goes on to the handshake, which decides what it may be', () => {
  for (const core of [packaged, unpackaged]) {
    assert.deepEqual(admitPeer({ uid: 501, pid: 9, code: 'launcher' }, core), {
      admitted: true,
      peer: { uid: 501, pid: 9, code: 'launcher' },
    });
  }
});

test('a packaged core turns away code it does not recognise', () => {
  assert.deepEqual(admitPeer({ uid: 501, pid: 9, code: 'unknown' }, packaged), {
    admitted: false,
    why: 'unknown-code',
  });
});

test('why code was not recognised is carried to the log, only if it is fit for it', () => {
  const note = 'its signature doesn’t hold, status -67061; signer not known';
  assert.deepEqual(
    admitPeer({ uid: 501, pid: 9, code: 'unknown', note }, packaged),
    { admitted: false, why: 'unknown-code', note },
  );
  for (const bad of [
    'line\nbreak',
    '/Applications/Offlane.app',
    'x'.repeat(201),
    '',
    7,
  ]) {
    assert.deepEqual(
      admitPeer({ uid: 501, pid: 9, code: 'unknown', note: bad }, packaged),
      { admitted: false, why: 'unknown-code' },
      JSON.stringify(bad),
    );
  }
});

test('an unpackaged core lets unsigned code on to the handshake', () => {
  assert.equal(
    admitPeer({ uid: 501, pid: 9, code: 'unknown' }, unpackaged).admitted,
    true,
  );
});

test('a malformed answer from the check refuses rather than admits', () => {
  const bad: unknown[] = [
    null,
    undefined,
    'own',
    {},
    { uid: '501', pid: 1, code: 'own' },
    { uid: 501.5, pid: 1, code: 'own' },
    { uid: -1, pid: 1, code: 'own' },
    { uid: 501, pid: Number.NaN, code: 'own' },
    { uid: 501, pid: 1 },
    { uid: 501, pid: 1, code: 'Launcher' },
    { uid: 501, pid: 1, code: 'OWN' },
    { uid: 501, pid: 1, code: 'toString' },
  ];
  for (const found of bad) {
    for (const core of [packaged, unpackaged]) {
      assert.deepEqual(
        admitPeer(found, core),
        { admitted: false, why: 'unreadable' },
        JSON.stringify(found),
      );
    }
  }
});

test('only the fields it knows are passed on', () => {
  const verdict = admitPeer(
    { uid: 501, pid: 3, code: 'bridge', principal: 'app' },
    packaged,
  );
  assert.deepEqual(verdict, {
    admitted: true,
    peer: { uid: 501, pid: 3, code: 'bridge' },
  });
});
