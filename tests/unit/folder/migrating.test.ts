// SPDX-License-Identifier: GPL-3.0-or-later
// What updating the Offlane folder decides, as pure functions: which
// migrations run, what a swap does next from each picture a stop can leave,
// a swap list read as untrusted, and which copies from before an update
// this Mac keeps.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  BEFORE_KEPT_MS,
  type BeforeFound,
  beforeToDrop,
  latestBefore,
  MIGRATION_STATES,
  MIGRATION_WORDS,
  nextSwapStep,
  readBeforeAbout,
  goneName,
  isGone,
  readSwapList,
  STAGED,
  stagedFor,
  isStepCopy,
  stepsBetween,
} from '../../../shared/folder/migrating';

const FOLDER = '9b2f1c6e-2f4b-4c1e-8f3a-2a6d1c9e7b10';

describe('which migrations run', () => {
  const made = [
    { to: 2, needs: 1 },
    { to: 3, needs: 3 },
    { to: 4, needs: 3 },
  ];

  test('each step up, in order', () => {
    assert.deepEqual(
      stepsBetween(1, 4, made)?.map((each) => each.to),
      [2, 3, 4],
    );
    assert.deepEqual(
      stepsBetween(2, 3, made)?.map((each) => each.to),
      [3],
    );
  });

  test('none at all when one is missing, doubled or needs more than it makes', () => {
    assert.equal(stepsBetween(1, 4, [made[0], made[2]]), null);
    assert.equal(stepsBetween(1, 2, [made[0], { to: 2, needs: 1 }]), null);
    assert.equal(stepsBetween(1, 2, [{ to: 2, needs: 3 }]), null);
    assert.equal(stepsBetween(1, 5, made), null);
  });

  test('nothing to run down, sideways, or from a version that isn’t one', () => {
    assert.equal(stepsBetween(4, 4, made), null);
    assert.equal(stepsBetween(4, 2, made), null);
    assert.equal(stepsBetween(0, 2, made), null);
    assert.equal(stepsBetween(1.5, 2, made), null);
  });
});

test('each step of an update has a copy of its own, cleared by name', () => {
  assert.equal(stagedFor(4, true), STAGED);
  assert.equal(stagedFor(2, false), `${STAGED}-2`);
  assert.equal(isStepCopy(stagedFor(2, false)), true);
  assert.equal(isStepCopy(stagedFor(123456789, false)), true);
  // The last step's copy is the swap's to move in, never only cleared.
  for (const name of [
    STAGED,
    `${STAGED}-`,
    `${STAGED}-0`,
    `${STAGED}-02`,
    `${STAGED}-2x`,
    `${STAGED}-1234567890`,
    `x${STAGED}-2`,
    '.offlane-support-before',
  ]) {
    assert.equal(isStepCopy(name), false, name);
  }
});

test('what is cleared away has a leftover name of its own', () => {
  assert.equal(isGone(goneName('0123456789ab')), true);
  for (const name of [
    goneName(''),
    goneName('0123456789AB'),
    goneName('0123456789abc'),
    goneName('../x'),
    '.offlane-support-before',
    '.offlane-support-next',
  ]) {
    assert.equal(isGone(name), false, name);
  }
});

describe('a swap list read as untrusted', () => {
  const sound = {
    v: 1,
    folderId: FOLDER,
    why: 'update',
    from: 1,
    to: 4,
    versionFile: JSON.stringify({ version: 4, needs: 3 }),
  };

  test('one Offlane wrote is read', () => {
    assert.deepEqual(readSwapList(sound), sound);
    assert.deepEqual(
      readSwapList({ ...sound, why: 'put-back', versionFile: null }),
      {
        ...sound,
        why: 'put-back',
        versionFile: null,
      },
    );
  });

  test('anything else is refused', () => {
    for (const bad of [
      null,
      [],
      'list',
      { ...sound, v: 2 },
      { ...sound, folderId: '' },
      { ...sound, folderId: 'x'.repeat(201) },
      { ...sound, why: 'other' },
      { ...sound, from: 0 },
      { ...sound, to: '4' },
      { ...sound, versionFile: 7 },
      { ...sound, versionFile: '{not json' },
      // A version file for another version than the swap makes.
      { ...sound, versionFile: JSON.stringify({ version: 3 }) },
    ]) {
      assert.equal(readSwapList(bad), null, JSON.stringify(bad));
    }
  });
});

describe('what a swap does next', () => {
  const list = readSwapList({
    v: 1,
    folderId: FOLDER,
    why: 'update',
    from: 1,
    to: 2,
    versionFile: null,
  });

  test('each step from the one before', () => {
    const at = (support: boolean, staged: boolean, aside: boolean) =>
      nextSwapStep(list, { support, staged, aside });
    assert.equal(at(true, true, false), 'move-aside');
    assert.equal(at(false, true, true), 'move-in');
    assert.equal(at(true, false, true), 'write-version');
  });

  test('a picture no swap of ours leaves touches nothing', () => {
    const at = (support: boolean, staged: boolean, aside: boolean) =>
      nextSwapStep(list, { support, staged, aside });
    assert.equal(at(true, false, false), 'stuck');
    assert.equal(at(false, false, false), 'stuck');
    assert.equal(at(false, true, false), 'stuck');
    assert.equal(at(false, false, true), 'stuck');
    assert.equal(at(true, true, true), 'stuck');
  });

  test('without a list, what was left is cleared, and support is kept', () => {
    const at = (support: boolean, staged: boolean, aside: boolean) =>
      nextSwapStep(null, { support, staged, aside });
    assert.equal(at(true, false, false), 'nothing');
    assert.equal(at(true, true, false), 'clear');
    assert.equal(at(true, false, true), 'clear');
    assert.equal(at(true, true, true), 'clear');
    assert.equal(at(false, false, false), 'nothing');
    // Never cleared without support there: it may be all there is.
    assert.equal(at(false, true, false), 'stuck');
    assert.equal(at(false, false, true), 'stuck');
  });
});

describe('copies from before an update', () => {
  const now = Date.UTC(2027, 2, 2);
  const about = (at: number, why: 'update' | 'put-back' = 'update') => ({
    v: 1 as const,
    folderId: FOLDER,
    version: 1,
    at,
    why,
  });

  test('a note read as untrusted', () => {
    assert.deepEqual(readBeforeAbout(about(now)), about(now));
    for (const bad of [
      null,
      { ...about(now), v: 2 },
      { ...about(now), folderId: 3 },
      { ...about(now), version: 0 },
      { ...about(now), at: -1 },
      { ...about(now), at: 1.5 },
      { ...about(now), why: 'other' },
    ]) {
      assert.equal(readBeforeAbout(bad), null);
    }
  });

  test('kept 30 days, and one without a note isn’t kept', () => {
    const found: BeforeFound[] = [
      { name: 'fresh', about: about(now - 1000) },
      { name: 'edge', about: about(now - BEFORE_KEPT_MS) },
      { name: 'old', about: about(now - BEFORE_KEPT_MS - 1) },
      { name: 'later', about: about(now + 1000) },
      { name: 'half', about: null },
    ];
    assert.deepEqual(beforeToDrop(found, now), ['old', 'half']);
  });

  test('Put Back restores the latest made before an update of that folder', () => {
    const found: BeforeFound[] = [
      { name: 'a', about: about(now - 5000) },
      { name: 'b', about: about(now - 1000) },
      { name: 'kept-at-put-back', about: about(now - 10, 'put-back') },
      { name: 'other', about: { ...about(now), folderId: 'another' } },
      { name: 'old', about: about(now - BEFORE_KEPT_MS - 1) },
    ];
    assert.equal(latestBefore(found, FOLDER, now)?.name, 'b');
    assert.equal(latestBefore([found[4]], FOLDER, now), null);
    assert.equal(latestBefore([], FOLDER, now), null);
  });
});

test('every state of an update has its words, without a path', () => {
  for (const state of MIGRATION_STATES) {
    const words = MIGRATION_WORDS[state];
    assert.ok(words.length > 0 && !words.includes('/'), state);
  }
});
