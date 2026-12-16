// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  isMovableName,
  MAX_MOVED_NAMES,
  movedNames,
  renameItems,
  scriptRenames,
  scriptsFolderIn,
  scriptsFolderUse,
  type ItemsLearnt,
} from '../../../shared/folder/scripts';

const OWN = '/Users/sam/Library/Application Support/Offlane/Scripts';
const ROOT = '/Users/sam/Offlane';
const IN = `${ROOT}/support/scripts`;

describe('which scripts folder is used', () => {
  test('the Offlane folder’s scripts folder is in support', () => {
    assert.equal(scriptsFolderIn(ROOT), IN);
    assert.equal(scriptsFolderIn(`${ROOT}/`), IN);
  });

  test('with no Offlane folder, nothing changes', () => {
    for (const setting of [null, OWN, '/Users/sam/bin']) {
      assert.equal(
        scriptsFolderUse({
          setting,
          own: OWN,
          inFolder: null,
          ownHasFiles: true,
        }),
        'none',
      );
    }
  });

  test('Offlane’s own folder is moved in, once there is something in it', () => {
    const use = (setting: string | null, ownHasFiles: boolean) =>
      scriptsFolderUse({ setting, own: OWN, inFolder: IN, ownHasFiles });
    assert.equal(use(OWN, true), 'move');
    // Off, its scripts are moved too, and it stays off.
    assert.equal(use(null, true), 'move');
    // In use already, with some left behind by a stop: moved again.
    assert.equal(use(IN, true), 'move');
    assert.equal(use(OWN, false), 'none');
    assert.equal(use(null, false), 'none');
    assert.equal(use(IN, false), 'none');
  });

  test('a folder the person chose is left, and moving it is offered', () => {
    for (const ownHasFiles of [true, false]) {
      assert.equal(
        scriptsFolderUse({
          setting: '/Users/sam/bin',
          own: OWN,
          inFolder: IN,
          ownHasFiles,
        }),
        'offer',
      );
    }
  });
});

describe('the names moved scripts are given', () => {
  test('their own first, then numbered before the ending, which is kept', () => {
    const names = movedNames('tidy.sh');
    assert.equal(names.length, MAX_MOVED_NAMES);
    assert.deepEqual(names.slice(0, 3), ['tidy.sh', 'tidy-2.sh', 'tidy-3.sh']);
    assert.deepEqual(movedNames('run').slice(0, 2), ['run', 'run-2']);
    assert.deepEqual(movedNames('my.backup.py').slice(0, 2), [
      'my.backup.py',
      'my.backup-2.py',
    ]);
    assert.equal(new Set(names).size, names.length);
  });

  test('only plain names are moved', () => {
    assert.equal(isMovableName('tidy.sh'), true);
    for (const name of [
      '',
      '.hidden',
      '..',
      'a/b',
      'line\nbreak',
      'x'.repeat(256),
      7,
      null,
    ]) {
      assert.equal(isMovableName(name), false, String(name));
    }
  });
});

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const C = 'c'.repeat(32);

describe('what was learnt follows a script to its new id', () => {
  test('both of its rows are renamed', () => {
    const renamed = scriptRenames(
      new Map([
        [A, B],
        [C, C],
      ]),
    );
    assert.deepEqual(
      [...renamed],
      [
        [`script:${A}`, `script:${B}`],
        [`fallback:script:${A}`, `fallback:script:${B}`],
      ],
    );
  });

  const learnt = (): ItemsLearnt => ({
    frecency: { [`script:${A}`]: [3, 10], 'tool:trim-video': [1, 5] },
    affinity: {
      ti: { [`script:${A}`]: [2, 10] },
      tr: { 'tool:trim-video': [1, 5] },
    },
    bindings: {
      [`script:${A}`]: { alias: 'td', hotkey: 'Alt+T' },
      [`fallback:script:${A}`]: { alias: 'tf' },
    },
    pins: { items: [`script:${A}`, 'tool:trim-video'], actions: {} },
    hidden: { items: [`fallback:script:${A}`], actions: ['x'] },
  });

  test('ranking, alias, hotkey, pin and hiding all follow', () => {
    const next = renameItems(learnt(), scriptRenames(new Map([[A, B]])));
    assert.ok(next);
    assert.deepEqual(next.frecency, {
      'tool:trim-video': [1, 5],
      [`script:${B}`]: [3, 10],
    });
    assert.deepEqual(next.affinity.ti, { [`script:${B}`]: [2, 10] });
    assert.deepEqual(next.affinity.tr, { 'tool:trim-video': [1, 5] });
    assert.deepEqual(next.bindings, {
      [`script:${B}`]: { alias: 'td', hotkey: 'Alt+T' },
      [`fallback:script:${B}`]: { alias: 'tf' },
    });
    assert.deepEqual(next.pins.items, [`script:${B}`, 'tool:trim-video']);
    assert.deepEqual(next.hidden, {
      items: [`fallback:script:${B}`],
      actions: ['x'],
    });
  });

  test('what the new id has already stays', () => {
    const before = learnt();
    before.frecency[`script:${B}`] = [9, 20];
    before.bindings[`script:${B}`] = { alias: 'new' };
    before.pins.items.push(`script:${B}`);
    const next = renameItems(before, scriptRenames(new Map([[A, B]])));
    assert.ok(next);
    assert.deepEqual(next.frecency[`script:${B}`], [9, 20]);
    assert.equal(`script:${A}` in next.frecency, false);
    assert.deepEqual(next.bindings[`script:${B}`], { alias: 'new' });
    assert.deepEqual(next.pins.items, [`script:${B}`, 'tool:trim-video']);
  });

  test('nothing to write when none of the old ids is kept', () => {
    assert.equal(renameItems(learnt(), new Map()), null);
    assert.equal(renameItems(learnt(), scriptRenames(new Map([[C, B]]))), null);
  });

  test('an id such as __proto__ is kept as any other', () => {
    const before = learnt();
    const next = renameItems(before, new Map([[`script:${A}`, '__proto__']]));
    assert.ok(next);
    assert.ok(Object.hasOwn(next.frecency, '__proto__'));
    assert.equal(Object.getPrototypeOf(next.frecency), Object.prototype);
  });
});
