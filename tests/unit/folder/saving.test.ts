// SPDX-License-Identifier: GPL-3.0-or-later
// What the part that saves to the Offlane folder decides without the disk:
// how long it waits, how the folder stands, and what the folder's own file
// says about the Mac that uses it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { KINDS, type Kind } from '../../../shared/folder/kinds';
import {
  claimFolderFile,
  FOLDER_STATE_WORDS,
  FOLDER_STATES,
  KEY_LOCK,
  LOOKED_AT_AGAIN,
  PRIVATE_WORDS,
  readFolderFile,
  SAVE_WAIT_MS,
  saveWait,
  stateAtStart,
  stateOfFault,
  USED_BY,
  WRITES_NOTHING,
} from '../../../shared/folder/saving';

const FOLDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

describe('waiting', () => {
  test('things made by hand wait two seconds, Pad ten, History a minute', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      const expected =
        kind === 'pad' || kind === 'padPicture'
          ? SAVE_WAIT_MS.typing
          : kind === 'history'
            ? SAVE_WAIT_MS.history
            : SAVE_WAIT_MS.soon;
      assert.equal(saveWait(kind), expected, kind);
    }
    assert.equal(saveWait('snippet'), 2_000);
    assert.equal(saveWait('pad'), 10_000);
    assert.equal(saveWait('history'), 60_000);
  });
});

describe('the folder’s state', () => {
  test('a fault of the whole folder sets its state; one of a file doesn’t', () => {
    assert.equal(stateOfFault('away'), 'away');
    assert.equal(stateOfFault('refused'), 'refused');
    assert.equal(stateOfFault('read-only'), 'refused');
    assert.equal(stateOfFault('full'), 'full');
    for (const fault of [
      'link',
      'not-file',
      'not-folder',
      'too-big',
      'bad-path',
      'failed',
    ]) {
      assert.equal(stateOfFault(fault), null, fault);
    }
  });

  test('at start, from the folder’s check and its version', () => {
    assert.equal(stateAtStart({ check: 'away' }), 'away');
    assert.equal(stateAtStart({ check: 'refused' }), 'refused');
    // Never taken for an empty folder, so never written to.
    assert.equal(stateAtStart({ check: 'not-offlane' }), 'damaged');
    assert.equal(stateAtStart({ check: 'damaged' }), 'damaged');
    const ready = (version: Parameters<typeof stateAtStart>[0]) =>
      stateAtStart(version);
    assert.equal(
      ready({ check: 'ready', version: { action: 'carry-on' } }),
      'ready',
    );
    assert.equal(
      ready({
        check: 'ready',
        version: { action: 'carry-on-newer', version: 3 },
      }),
      'ready',
    );
    assert.equal(
      ready({
        check: 'ready',
        version: { action: 'newer', version: 3, needs: 3 },
      }),
      'newer',
    );
    assert.equal(
      ready({ check: 'ready', version: { action: 'migrate', from: 1, to: 2 } }),
      'migrating',
    );
    assert.equal(
      ready({ check: 'ready', version: { action: 'work-out' } }),
      'damaged',
    );
  });

  test('only a ready or locked folder is written to', () => {
    for (const state of FOLDER_STATES) {
      assert.equal(
        WRITES_NOTHING.has(state),
        state !== 'ready' && state !== 'locked',
        state,
      );
    }
    for (const state of LOOKED_AT_AGAIN) {
      assert.ok(WRITES_NOTHING.has(state), state);
    }
  });

  test('every state is said plainly, without a path', () => {
    for (const words of [
      ...Object.values(FOLDER_STATE_WORDS),
      ...Object.values(PRIVATE_WORDS),
    ]) {
      assert.ok(words.length > 0 && words.length <= 140, words);
      assert.doesNotMatch(words, /\/|~/);
    }
    assert.deepEqual(
      Object.keys(FOLDER_STATE_WORDS).sort(),
      [...FOLDER_STATES].sort(),
    );
  });
});

describe('the folder’s own file', () => {
  test('says the folder, the Mac using it, and the key’s lock', () => {
    const lock = { format: 1 };
    assert.deepEqual(
      readFolderFile({ id: FOLDER_ID, [USED_BY]: MAC, [KEY_LOCK]: lock }),
      { id: FOLDER_ID, usedBy: MAC, keyLock: lock },
    );
    assert.deepEqual(readFolderFile({ id: FOLDER_ID }), {
      id: FOLDER_ID,
      usedBy: null,
      keyLock: undefined,
    });
  });

  test('a Mac it can’t read is never taken for this one', () => {
    for (const used of [42, '', 'NOT A MAC', 'x'.repeat(65), {}, ['a']]) {
      assert.equal(
        readFolderFile({ id: FOLDER_ID, [USED_BY]: used })?.usedBy,
        'unknown',
        String(used),
      );
    }
  });

  test('one without a sound id isn’t a folder’s', () => {
    for (const value of [null, [], 'x', { id: 'nope' }, {}]) {
      assert.equal(readFolderFile(value), null);
    }
  });

  test('naming this Mac keeps every other key, in its place', () => {
    const before = JSON.parse(
      `{"id":"${FOLDER_ID}","made":"2026-01-01T00:00:00.000Z","later":{"a":1},"__proto__":{"b":2}}`,
    ) as Record<string, unknown>;
    const after = claimFolderFile(before, MAC);
    assert.deepEqual(Object.keys(after), [
      'id',
      'made',
      'later',
      '__proto__',
      USED_BY,
    ]);
    assert.equal(after[USED_BY], MAC);
    assert.deepEqual(after.later, { a: 1 });
    assert.ok(Object.hasOwn(after, '__proto__'));
    assert.equal(Object.getPrototypeOf(after), Object.prototype);

    const again = claimFolderFile(
      { id: FOLDER_ID, [USED_BY]: 'other', last: 1 },
      MAC,
    );
    assert.deepEqual(Object.keys(again), ['id', USED_BY, 'last']);
    assert.throws(() => claimFolderFile({ id: FOLDER_ID }, 'Not One'));
  });
});
