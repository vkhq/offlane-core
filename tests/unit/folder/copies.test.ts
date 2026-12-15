// SPDX-License-Identifier: GPL-3.0-or-later
// Which copy wins, row by row: a change made in Offlane is written, only a
// deletion by the person deletes, what the working copy lacks is taken
// back, and an empty or damaged working copy never empties the folder.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  decideItem,
  decideScript,
  folderUse,
  type ItemAction,
  planKind,
  type SupportItem,
  type WorkingItem,
} from '../../../shared/folder/copies';

const WORKING: readonly WorkingItem[] = ['present', 'absent', 'deleted'];
const SUPPORT: readonly SupportItem[] = [
  'same',
  'differs',
  'absent',
  'damaged',
  'newer',
];

describe('how the folder may be used', () => {
  test('a folder that names another Mac writes nothing, and asks', () => {
    for (const workingCopy of ['ok', 'unreadable', 'key-gone'] as const) {
      assert.deepEqual(
        folderUse({ usedBy: 'mac-b', thisMac: 'mac-a', workingCopy }),
        { action: 'elsewhere' },
      );
    }
  });

  test('a working copy that cannot be read, or lost its key, offers to bring everything back', () => {
    for (const workingCopy of ['unreadable', 'key-gone'] as const) {
      for (const usedBy of ['mac-a', null]) {
        assert.deepEqual(folderUse({ usedBy, thisMac: 'mac-a', workingCopy }), {
          action: 'offer-restore',
        });
      }
    }
  });

  test('this Mac’s folder, or one that names none yet, carries on', () => {
    for (const usedBy of ['mac-a', null]) {
      assert.deepEqual(
        folderUse({ usedBy, thisMac: 'mac-a', workingCopy: 'ok' }),
        { action: 'carry-on' },
      );
    }
  });
});

describe('one item, where the working copy counts', () => {
  test('something changed in Offlane is written', () => {
    assert.equal(decideItem('present', 'differs'), 'write');
    assert.equal(decideItem('present', 'absent'), 'write');
  });

  test('a file that is only written when its content changed', () => {
    assert.equal(decideItem('present', 'same'), 'none');
  });

  test('something deleted in Offlane has its file deleted', () => {
    assert.equal(decideItem('deleted', 'same'), 'delete');
    assert.equal(decideItem('deleted', 'differs'), 'delete');
    assert.equal(decideItem('deleted', 'damaged'), 'delete');
    assert.equal(decideItem('deleted', 'absent'), 'none');
  });

  test('a file missing or changed by hand is written again', () => {
    assert.equal(decideItem('present', 'absent'), 'write');
    assert.equal(decideItem('present', 'differs'), 'write');
    assert.equal(decideItem('present', 'damaged'), 'write');
  });

  test('missing from the working copy, with no deletion, is taken back', () => {
    assert.equal(decideItem('absent', 'same'), 'take-in');
    assert.equal(decideItem('absent', 'differs'), 'take-in');
    assert.equal(decideItem('absent', 'damaged'), 'leave');
    assert.equal(decideItem('absent', 'absent'), 'none');
  });

  test('a later Offlane’s file is never written over or deleted', () => {
    for (const working of WORKING) {
      assert.equal(decideItem(working, 'newer'), 'leave', working);
      assert.equal(decideScript(working, 'newer'), 'leave', working);
    }
  });

  test('only a deletion by the person ever deletes', () => {
    for (const support of SUPPORT) {
      for (const working of ['present', 'absent'] as const) {
        assert.notEqual(decideItem(working, support), 'delete');
        assert.notEqual(decideScript(working, support), 'delete');
      }
    }
  });
});

describe('one script, where the folder counts', () => {
  test('added or changed in the folder, it is so in Offlane', () => {
    assert.equal(decideScript('absent', 'same'), 'take-in');
    assert.equal(decideScript('absent', 'differs'), 'take-in');
    assert.equal(decideScript('present', 'differs'), 'take-in');
    assert.equal(decideScript('present', 'same'), 'none');
  });

  test('deleted from the folder, it is gone from Offlane', () => {
    assert.equal(decideScript('present', 'absent'), 'drop');
  });

  test('deleted in Offlane, it is deleted from the folder', () => {
    assert.equal(decideScript('deleted', 'same'), 'delete');
    assert.equal(decideScript('deleted', 'absent'), 'none');
  });

  test('one that cannot be read is kept out, and never written over', () => {
    assert.equal(decideScript('present', 'damaged'), 'drop');
    assert.equal(decideScript('absent', 'damaged'), 'leave');
  });
});

describe('one kind', () => {
  const ids = (count: number, from = 0) =>
    Array.from({ length: count }, (_, i) =>
      (from + i).toString(16).padStart(32, '0'),
    );

  test('an empty working copy never empties the folder', () => {
    const files = ids(10_000);
    const plan = planKind({
      working: new Set(),
      deleted: new Set(),
      support: new Map(files.map((id) => [id, 'same'] as const)),
    });
    assert.equal(plan.size, files.length);
    for (const action of plan.values()) assert.equal(action, 'take-in');
  });

  test('every case at once, with nothing to do left out', () => {
    const plan = planKind({
      working: new Set(['kept', 'changed', 'new', 'remade']),
      deleted: new Set(['gone', 'remade', 'already']),
      support: new Map<string, Exclude<SupportItem, 'absent'>>([
        ['kept', 'same'],
        ['changed', 'differs'],
        ['gone', 'same'],
        ['remade', 'same'],
        ['lost-here', 'same'],
        ['broken', 'damaged'],
        ['later', 'newer'],
      ]),
    });
    assert.deepEqual(Object.fromEntries(plan), {
      changed: 'write',
      new: 'write',
      gone: 'delete',
      'lost-here': 'take-in',
      broken: 'leave',
      later: 'leave',
    } satisfies Record<string, ItemAction>);
  });

  test('scripts follow the folder', () => {
    const plan = planKind(
      {
        working: new Set(['a', 'b']),
        deleted: new Set(['c']),
        support: new Map<string, Exclude<SupportItem, 'absent'>>([
          ['a', 'differs'],
          ['c', 'same'],
          ['d', 'same'],
        ]),
      },
      true,
    );
    assert.deepEqual(Object.fromEntries(plan), {
      a: 'take-in',
      b: 'drop',
      c: 'delete',
      d: 'take-in',
    });
  });
});
