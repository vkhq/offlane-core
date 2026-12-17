// SPDX-License-Identifier: GPL-3.0-or-later
// What the part that saves to the Offlane folder decides without the disk:
// how long it waits, how the folder stands, and what the folder's own file
// says about the Mac that uses it.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { KINDS, type Kind } from '../../../shared/folder/kinds';
import { ONE_FILES, type OneFile } from '../../../shared/folder/oneFiles';
import {
  claimFolderFile,
  FOLDER_STATE_WORDS,
  FOLDER_STATES,
  KEY_LOCK,
  LOOKED_AT_AGAIN,
  lockedFolderFile,
  PRIVATE_WORDS,
  contentsFile,
  contentsName,
  dueAt,
  isPart,
  paceOf,
  readFolderFile,
  SAVE_WAIT_MS,
  SAVED_WHEN_RUN_ENDS,
  stateAtStart,
  stateOfFault,
  USED_BY,
  WRITES_NOTHING,
} from '../../../shared/folder/saving';

const FOLDER_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const MAC = '7c9e6679-7425-40de-944b-e07fc1f90ae7';

describe('waiting', () => {
  test('every row of when the folder is written', () => {
    // Things made by hand, settings and aliases: soon after the last change.
    for (const part of [
      'quicklink',
      'scheme',
      'layout',
      'session',
      'snippet',
      'recipe',
      'rule',
      'signature',
      'settings',
      'shortcuts',
      'thisMac',
    ] as const) {
      assert.deepEqual(paceOf(part), { after: 2_000 }, part);
    }
    // Pad, while someone is typing.
    assert.deepEqual(paceOf('pad'), { after: 10_000 });
    assert.deepEqual(paceOf('padPicture'), { after: 10_000 });
    // History: a minute after its last change, or when a run ends.
    assert.deepEqual(paceOf('history'), { after: 60_000 });
    assert.deepEqual([...SAVED_WHEN_RUN_ENDS], ['history']);
    // Learnt ranking: at most every fifteen minutes.
    assert.deepEqual(paceOf('learnt'), { every: 15 * 60_000 });
    assert.equal(SAVE_WAIT_MS.learnt, 900_000);
  });

  test('every kind and part has a pace', () => {
    const parts = [
      ...(Object.keys(KINDS) as Kind[]),
      ...(Object.keys(ONE_FILES) as OneFile[]),
    ];
    for (const part of parts) {
      assert.ok(isPart(part), part);
      const pace = paceOf(part);
      assert.ok('after' in pace || 'every' in pace, part);
    }
    assert.equal(isPart('nothing'), false);
    assert.equal(isPart('__proto__'), false);
  });

  test('a wait after a change starts again at each change', () => {
    const pace = { after: 2_000 };
    assert.equal(dueAt(pace, 1_000, null, null), 3_000);
    assert.equal(dueAt(pace, 2_500, 3_000, null), 4_500);
    assert.equal(dueAt(pace, 2_500, 3_000, 2_000), 4_500);
  });

  test('a part written at most so often never writes sooner', () => {
    const pace = { every: 900_000 };
    // Not written since the start: written now.
    assert.equal(dueAt(pace, 1_000, null, null), 1_000);
    // Written a minute ago: not for another fourteen.
    assert.equal(dueAt(pace, 60_000, null, 0), 900_000);
    // A change joins the write already waiting, never puts it off.
    assert.equal(dueAt(pace, 120_000, 900_000, 0), 900_000);
    // Long after the last write: written now.
    assert.equal(dueAt(pace, 2_000_000, null, 0), 2_000_000);
  });
});

describe('contents.json', () => {
  test('counts each part by the name it has in the folder', () => {
    assert.equal(contentsName('quicklink'), 'quicklinks');
    assert.equal(contentsName('padPicture'), 'pad-pictures');
    assert.equal(contentsName('settings'), 'settings.json');
    assert.equal(contentsName('learnt'), 'learnt.locked');
    assert.deepEqual(
      contentsFile(
        null,
        new Map([
          ['snippets', 3],
          ['quicklinks', 2],
        ]),
      ),
      { format: 1, needs: 1, parts: { quicklinks: 2, snippets: 3 } },
    );
  });

  test('keeps what it doesn’t count now, and what a later Offlane added', () => {
    const before = JSON.parse(
      '{"format":2,"needs":1,"parts":{"pad":10,"quicklinks":1,"widgets":4},"by":"later","__proto__":{"x":1}}',
    );
    const after = contentsFile(before, new Map([['quicklinks', 5]]));
    assert.deepEqual(Object.keys(after), [
      'format',
      'needs',
      'parts',
      'by',
      '__proto__',
    ]);
    assert.equal(after.format, 2);
    assert.deepEqual(after.parts, { pad: 10, quicklinks: 5, widgets: 4 });
    assert.equal(Object.getPrototypeOf(after), Object.prototype);
    // Nothing in it changes with time, so the same counts are the same
    // file.
    assert.deepEqual(
      JSON.stringify(contentsFile(after, new Map([['quicklinks', 5]]))),
      JSON.stringify(after),
    );
  });

  test('one that isn’t sound is made again', () => {
    for (const bad of [null, [], 'text', 3, { parts: [] }]) {
      assert.deepEqual(contentsFile(bad, new Map([['schemes', 1]])).parts, {
        schemes: 1,
      });
    }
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
      { id: FOLDER_ID, usedBy: MAC, macName: null, keyLock: lock },
    );
    assert.deepEqual(readFolderFile({ id: FOLDER_ID }), {
      id: FOLDER_ID,
      usedBy: null,
      macName: null,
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

  test('a key’s lock is written in, every other key kept in its place', () => {
    const before = JSON.parse(
      `{"id":"${FOLDER_ID}","${USED_BY}":"${MAC}","later":{"a":1},"__proto__":{"b":2}}`,
    ) as Record<string, unknown>;
    const lock = { format: 1, cost: 17 };
    const after = lockedFolderFile(before, lock);
    assert.deepEqual(Object.keys(after), [
      'id',
      USED_BY,
      'later',
      '__proto__',
      KEY_LOCK,
    ]);
    assert.deepEqual(after[KEY_LOCK], lock);
    assert.deepEqual(after.later, { a: 1 });
    assert.equal(readFolderFile(after)?.keyLock, lock);
    // A new lock takes the old one's place.
    const again = lockedFolderFile(after, { format: 1, cost: 18 });
    assert.deepEqual(Object.keys(again), Object.keys(after));
    assert.deepEqual(again[KEY_LOCK], { format: 1, cost: 18 });
    assert.throws(() => lockedFolderFile(before, [] as never));
  });
});
