// SPDX-License-Identifier: GPL-3.0-or-later
// Opening a folder that is in use already, as pure decisions: what is done
// where this Mac and the folder both hold a thing and the two differ, for
// each choice and each part; what an incomplete copy lacks; and the note of
// an opening, read back as untrusted.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { KINDS, type Kind } from '../../../shared/folder/kinds';
import { ONE_FILES, type OneFile } from '../../../shared/folder/oneFiles';
import {
  ALL_PARTS,
  CLASH_CHOICES,
  CLASH_LABELS,
  CLASH_WORDS,
  COPIED_KINDS,
  DEFAULT_CLASH,
  decideClash,
  isClashChoice,
  JOINED_FILES,
  type Opening,
  openingNote,
  readOpeningNote,
  shortParts,
  shortWords,
} from '../../../shared/folder/opening';

describe('what is done where both hold the same thing', () => {
  test('Keep Both is the default, and each choice is named', () => {
    assert.equal(DEFAULT_CLASH, 'both');
    assert.deepEqual(CLASH_LABELS, {
      both: 'Keep Both',
      folder: 'Use the Folder’s',
      mac: 'Use This Mac’s',
    });
    for (const choice of CLASH_CHOICES) {
      assert.ok(isClashChoice(choice));
      assert.ok(CLASH_WORDS[choice].length > 0);
    }
    for (const bad of ['', 'Both', 'theirs', null, 1, {}]) {
      assert.equal(isClashChoice(bad), false);
    }
  });

  test('Use This Mac’s always writes this Mac’s', () => {
    for (const part of ALL_PARTS) {
      assert.equal(decideClash(part, 'mac'), 'write', part);
    }
  });

  test('Use the Folder’s takes the folder’s in, but History and this Mac’s own', () => {
    for (const part of ALL_PARTS) {
      const want =
        part === 'history' || part === 'thisMac' ? 'write' : 'take-in';
      assert.equal(decideClash(part, 'folder'), want, part);
    }
  });

  test('Keep Both copies what can be had twice, joins aliases and ranking, and uses the folder’s for the rest', () => {
    for (const kind of Object.keys(KINDS) as Kind[]) {
      const want =
        kind === 'history'
          ? 'write'
          : COPIED_KINDS.has(kind)
            ? 'copy'
            : 'take-in';
      assert.equal(decideClash(kind, 'both'), want, kind);
    }
    for (const file of Object.keys(ONE_FILES) as OneFile[]) {
      const want =
        file === 'thisMac'
          ? 'write'
          : JOINED_FILES.has(file)
            ? 'join'
            : 'take-in';
      assert.equal(decideClash(file, 'both'), want, file);
    }
    // Things others point at, or whose ids mean something, are never two.
    for (const kind of [
      'history',
      'padPicture',
      'choice',
      'session',
      'quicklink',
    ] as const) {
      assert.equal(COPIED_KINDS.has(kind), false, kind);
    }
  });

  test('this Mac’s own settings come from the folder only to set it up like the other', () => {
    for (const choice of CLASH_CHOICES) {
      assert.equal(decideClash('thisMac', choice), 'write');
      assert.equal(decideClash('thisMac', choice, true), 'take-in');
    }
    // Setting up like another Mac changes nothing else.
    assert.equal(decideClash('settings', 'mac', true), 'write');
  });

  test('every part is opened, kinds first', () => {
    assert.equal(
      ALL_PARTS.length,
      Object.keys(KINDS).length + Object.keys(ONE_FILES).length,
    );
    assert.equal(new Set(ALL_PARTS).size, ALL_PARTS.length);
    const firstFile = ALL_PARTS.findIndex((part) => part in ONE_FILES);
    assert.ok(ALL_PARTS.slice(firstFile).every((part) => part in ONE_FILES));
  });
});

describe('an incomplete copy', () => {
  const held = new Map([
    ['snippets', 3],
    ['quicklinks', 10],
    ['settings.json', 1],
    ['shortcuts.json', 0],
    ['scripts', 2],
  ]);

  test('names each part holding fewer files than it should', () => {
    const contents = {
      format: 1,
      needs: 1,
      parts: {
        snippets: 5,
        quicklinks: 10,
        'settings.json': 1,
        'shortcuts.json': 1,
        scripts: 4,
      },
    };
    assert.deepEqual(shortParts(contents, held), [
      { name: 'scripts', should: 4, has: 2 },
      { name: 'shortcuts.json', should: 1, has: 0 },
      { name: 'snippets', should: 5, has: 3 },
    ]);
    assert.equal(
      shortWords(shortParts(contents, held)),
      'This folder looks incomplete: 5 files are missing. Copy it over again from the other Mac if you can.',
    );
    assert.match(
      shortWords([{ name: 'snippets', should: 1, has: 0 }]) as string,
      /1 file is missing/,
    );
  });

  test('more files than said, or none said, is nothing missing', () => {
    assert.deepEqual(
      shortParts({ parts: { snippets: 1, quicklinks: 2 } }, held),
      [],
    );
    for (const contents of [null, 'x', [], {}, { parts: [] }, { parts: 5 }]) {
      assert.deepEqual(shortParts(contents, held), []);
    }
    assert.equal(shortWords([]), null);
  });

  test('a count that isn’t a whole number, a part not counted, or one a later Offlane added is passed by', () => {
    const contents = {
      parts: {
        snippets: 'lots',
        quicklinks: 1.5,
        pad: 9,
        'extensions-later': 9,
        __proto__: 9,
        recipes: -1,
      },
    };
    assert.deepEqual(shortParts(contents, held), []);
  });

  test('a huge list is cut short', () => {
    const many = new Map<string, number>();
    const parts: Record<string, number> = {};
    for (const part of ALL_PARTS) {
      const name =
        part in ONE_FILES
          ? ONE_FILES[part as OneFile].name
          : KINDS[part as Kind].folder;
      many.set(name, 0);
      parts[name] = 1;
    }
    assert.ok(shortParts({ parts }, many).length <= 64);
  });
});

describe('the note of an opening', () => {
  const opening: Opening = {
    folder: 'f00d-1',
    clash: 'both',
    setUpLike: true,
    left: ['snippet', 'settings'],
    claim: false,
    short: [{ name: 'snippets', should: 3, has: 1 }],
  };

  test('reads back as it was written', () => {
    const text = JSON.stringify(openingNote(opening));
    assert.deepEqual(readOpeningNote(JSON.parse(text)), opening);
    const counted = { ...opening, short: null };
    assert.deepEqual(readOpeningNote(openingNote(counted)), counted);
  });

  test('is refused unless it is one this Offlane wrote', () => {
    const good = openingNote(opening);
    for (const change of [
      { v: 2 },
      { folder: '../x' },
      { folder: 7 },
      { clash: 'theirs' },
      { setUpLike: 'yes' },
      { claim: 1 },
      { left: 'all' },
    ]) {
      assert.equal(readOpeningNote({ ...good, ...change }), null);
    }
    for (const raw of [null, 'x', [], 3]) {
      assert.equal(readOpeningNote(raw), null);
    }
  });

  test('keeps only parts and missing counts it knows', () => {
    const read = readOpeningNote({
      ...openingNote(opening),
      left: ['snippet', 'later-kind', 7, 'settings', 'snippet'],
      short: [
        { name: 'snippets', should: 3, has: 1 },
        { name: 'snippets', should: 1, has: 3 },
        { name: '../x', should: 3, has: 1 },
        { name: 'pad', should: '3', has: 1 },
        null,
      ],
    });
    assert.deepEqual(read?.left, ['snippet', 'settings']);
    assert.deepEqual(read?.short, [{ name: 'snippets', should: 3, has: 1 }]);
  });
});
