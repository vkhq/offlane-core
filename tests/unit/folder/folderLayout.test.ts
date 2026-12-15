// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's layout as names: where each item's file goes, which
// names are refused, and the two files a new folder starts with.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  firstFolderFile,
  firstVersionFile,
  folderIdOf,
  historyPath,
  idOfItemFile,
  isDay,
  isItemId,
  ITEM_FOLDERS,
  itemPath,
  supportNames,
} from '../../../shared/folder/layout';

describe('item files', () => {
  test('a split kind goes in the folder its id starts with', () => {
    assert.equal(
      itemPath('snippets', '3f2a9c'),
      'support/snippets/3f/3f2a9c.locked',
    );
    assert.equal(
      itemPath('pad-pictures', 'ab-1'),
      'support/pad-pictures/ab/ab-1.locked',
    );
  });

  test('a kind that is not split, locked or not', () => {
    assert.equal(itemPath('quicklinks', 'q1'), 'support/quicklinks/q1.json');
    assert.equal(itemPath('recipes', 'r1'), 'support/recipes/r1.locked');
  });

  test('an id that could name a path, a hidden file or another case is refused', () => {
    for (const id of [
      '',
      'a',
      '..',
      '.x',
      'a/b',
      'a\\b',
      'Abc',
      'ab.cd',
      'ab\u0000',
      'x'.repeat(129),
      42,
      null,
    ]) {
      assert.equal(isItemId(id), false, String(id));
      assert.equal(itemPath('snippets', id as string), null);
    }
    assert.equal(itemPath('nothing' as 'snippets', 'ab'), null);
  });

  test('a file name gives back its id, only in its own place', () => {
    for (const folder of Object.keys(
      ITEM_FOLDERS,
    ) as (keyof typeof ITEM_FOLDERS)[]) {
      const file = itemPath(folder, 'cafe01') as string;
      const names = file.split('/');
      const split = ITEM_FOLDERS[folder].split ? names[2] : undefined;
      assert.equal(
        idOfItemFile(folder, names.at(-1) as string, split),
        'cafe01',
      );
    }
    assert.equal(idOfItemFile('snippets', 'cafe01.locked', 'ca'), 'cafe01');
    assert.equal(idOfItemFile('snippets', 'cafe01.locked', 'cb'), null);
    assert.equal(idOfItemFile('snippets', 'cafe01.locked'), null);
    assert.equal(idOfItemFile('snippets', 'cafe01.json', 'ca'), null);
    assert.equal(idOfItemFile('quicklinks', 'cafe01.json', 'ca'), null);
    assert.equal(
      idOfItemFile('snippets', '.cafe01.locked.1a2b.tmp', 'ca'),
      null,
    );
  });
});

describe('History', () => {
  test('one file a day, in a folder for its year', () => {
    assert.equal(
      historyPath('2026-12-13'),
      'support/history/2026/2026-12-13.locked',
    );
  });

  test('a day that isn’t one is refused', () => {
    for (const day of [
      '2026-02-30',
      '2026-13-01',
      '26-12-13',
      '2026-1-1',
      '1999-12-31',
      '../2026-12-13',
    ]) {
      assert.equal(isDay(day), false, day);
      assert.equal(historyPath(day), null);
    }
    assert.equal(isDay('2028-02-29'), true);
  });
});

describe('paths that may be written', () => {
  test('a plain path in support', () => {
    assert.deepEqual(supportNames('support/snippets/3f/3f.locked'), [
      'support',
      'snippets',
      '3f',
      '3f.locked',
    ]);
  });

  test('anything that could leave support, or hide, is refused', () => {
    for (const relative of [
      '',
      'support',
      '/support/x',
      'data/x',
      '../support/x',
      'support/../x',
      'support/./x',
      'support//x',
      'support/x/',
      'support/.hidden',
      'support/a\nb',
      `support/${'x'.repeat(201)}`,
      'support/a/b/c/d/e/f/g/h',
      `support/${'a/'.repeat(600)}x`,
    ]) {
      assert.equal(supportNames(relative), null, JSON.stringify(relative));
    }
  });
});

describe('a new folder’s own files', () => {
  test('the version file starts at 1, with its first three keys', () => {
    const file = firstVersionFile('1.49.0');
    assert.deepEqual(Object.keys(file).slice(0, 3), [
      'version',
      'needs',
      'writtenBy',
    ]);
    assert.equal(file.version, 1);
    assert.equal(file.needs, 1);
    assert.equal(file.writtenBy, '1.49.0');
  });

  test('the folder file holds its id, and only a real id is taken', () => {
    const id = '0b9c3a52-8f1e-4c4e-9a43-2f6d1c0e7b11';
    const file = firstFolderFile(id, Date.UTC(2026, 11, 13));
    assert.equal(folderIdOf(file), id);
    assert.equal(file.made, '2026-12-13T00:00:00.000Z');
    assert.equal(folderIdOf({ ...file, later: { kept: true } }), id);
    for (const value of [
      null,
      [],
      'x',
      { id: 'x' },
      { id: id.toUpperCase() },
      { id: 7 },
    ]) {
      assert.equal(folderIdOf(value), null);
    }
  });
});
