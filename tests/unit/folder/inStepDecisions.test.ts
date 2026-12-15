// SPDX-License-Identifier: GPL-3.0-or-later
// What keeping the search lists in step decides: reading this Mac's
// catalogue as untrusted, when a kind can be passed by, how far a list and
// its working copy differ, and what is shown of aliases and pins whose
// thing isn't here.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  catalogueFile,
  differences,
  passesBy,
  readCatalogue,
  shownInOrder,
  shownOnly,
} from '../../../shared/folder/inStep';
import { isKind } from '../../../shared/folder/kinds';

const DIGEST = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

describe('the catalogue as read', () => {
  test('a whole one is read, and written back the same', () => {
    const raw = {
      v: 1,
      folder: 'f1',
      kinds: { quicklink: { count: 3, ids: DIGEST } },
    };
    const read = readCatalogue(raw, isKind);
    assert.deepEqual(read, {
      folder: 'f1',
      kinds: { quicklink: { count: 3, ids: DIGEST } },
    });
    assert.deepEqual(catalogueFile(read!), raw);
  });

  test('anything damaged, of another form or of no folder is none', () => {
    for (const raw of [
      null,
      'text',
      [],
      { v: 2, folder: 'f1', kinds: {} },
      { v: 1, kinds: {} },
      { v: 1, folder: '', kinds: {} },
      { v: 1, folder: 'x'.repeat(65), kinds: {} },
      { v: 1, folder: 'f1', kinds: [] },
      { v: 1, folder: 'f1' },
      {
        v: 1,
        folder: 'f1',
        kinds: Object.fromEntries(
          Array.from({ length: 65 }, (_, at) => [`k${at}`, {}]),
        ),
      },
    ]) {
      assert.equal(readCatalogue(raw, isKind), null, JSON.stringify(raw));
    }
  });

  test('an entry that is wrong, or of a kind not known, is left out', () => {
    const read = readCatalogue(
      JSON.parse(
        JSON.stringify({
          v: 1,
          folder: 'f1',
          kinds: {
            quicklink: { count: -1, ids: DIGEST },
            snippet: { count: 1.5, ids: DIGEST },
            pad: { count: 1, ids: 'short' },
            rule: null,
            later: { count: 1, ids: DIGEST },
            ['__proto__']: { count: 1, ids: DIGEST },
            scheme: { count: 2, ids: DIGEST },
          },
        }),
      ),
      isKind,
    );
    assert.deepEqual(read?.kinds, { scheme: { count: 2, ids: DIGEST } });
  });
});

describe('passing a kind by', () => {
  const recorded = { count: 4, ids: DIGEST };
  test('only with the same count, and the same items on both sides', () => {
    assert.equal(
      passesBy({ recorded, count: 4, working: DIGEST, support: DIGEST }),
      true,
    );
    for (const [what, state] of [
      [
        'no entry',
        { recorded: undefined, count: 4, working: DIGEST, support: DIGEST },
      ],
      ['no count', { recorded, count: null, working: DIGEST, support: DIGEST }],
      ['a change', { recorded, count: 5, working: DIGEST, support: DIGEST }],
      [
        'other items here',
        { recorded, count: 4, working: OTHER, support: OTHER },
      ],
      [
        'other files there',
        { recorded, count: 4, working: DIGEST, support: OTHER },
      ],
    ] as const) {
      assert.equal(passesBy(state), false, what);
    }
  });
});

describe('a list against its working copy', () => {
  test('counts what either has and the other hasn’t', () => {
    assert.equal(differences(new Set(['a', 'b']), new Set(['a', 'b'])), 0);
    assert.equal(differences(new Set(['a', 'x']), new Set(['a', 'b'])), 2);
    assert.equal(differences(new Set(), new Set(['a'])), 1);
  });
});

describe('what points at things that aren’t here', () => {
  test('is left out of what is shown, and kept where it is', () => {
    const aliases = { 'app:one': 'o', 'app:gone': 'g' };
    const here = (id: string) => id === 'app:one';
    assert.deepEqual(shownOnly(aliases, here), { 'app:one': 'o' });
    assert.deepEqual(aliases, { 'app:one': 'o', 'app:gone': 'g' });
    assert.deepEqual(shownInOrder(['app:gone', 'app:one'], here), ['app:one']);
  });

  test('an id named like an object’s own property is an entry like any', () => {
    const aliases = JSON.parse('{"__proto__":"p","app:one":"o"}') as Record<
      string,
      string
    >;
    const shown = shownOnly(aliases, () => true);
    assert.equal(Object.getPrototypeOf(shown), Object.prototype);
    assert.deepEqual(Object.keys(shown).sort(), ['__proto__', 'app:one']);
  });
});
