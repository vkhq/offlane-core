// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's movement keys: what each set's keys do while it is on and
// while it is off, the page keys, and the setting itself, as it is checked
// when a client changes it and as it is read back from disk.

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  checkMoveKeys,
  DEFAULT_MOVE_KEYS,
  MOVE_KEY_LABELS,
  MOVE_KEY_SETS,
  moveOf,
  readMoveKeys,
} from '../../shared/launcher/moveKeys';
import { checkPatch } from '../../src/launcher';
import { LauncherStore } from '../../src/launcher/store';

const ctrl = (key: string) => ({ key, ctrlKey: true });
const BOTH = { ctrlNP: true, ctrlJK: true };
const NEITHER = { ctrlNP: false, ctrlJK: false };

describe('what a key moves', () => {
  test('⌃N and ⌃P are on to start with, ⌃J and ⌃K off', () => {
    assert.deepEqual(DEFAULT_MOVE_KEYS, { ctrlNP: true, ctrlJK: false });
    assert.equal(moveOf(ctrl('n'), DEFAULT_MOVE_KEYS), 'down');
    assert.equal(moveOf(ctrl('p'), DEFAULT_MOVE_KEYS), 'up');
    assert.equal(moveOf(ctrl('j'), DEFAULT_MOVE_KEYS), null);
    assert.equal(moveOf(ctrl('k'), DEFAULT_MOVE_KEYS), null);
  });

  test('each set moves the selection while it is on', () => {
    assert.equal(moveOf(ctrl('n'), BOTH), 'down');
    assert.equal(moveOf(ctrl('p'), BOTH), 'up');
    assert.equal(moveOf(ctrl('j'), BOTH), 'down');
    assert.equal(moveOf(ctrl('k'), BOTH), 'up');
    const onlyJK = { ctrlNP: false, ctrlJK: true };
    assert.equal(moveOf(ctrl('j'), onlyJK), 'down');
    assert.equal(moveOf(ctrl('k'), onlyJK), 'up');
    assert.equal(moveOf(ctrl('n'), onlyJK), null);
    assert.equal(moveOf(ctrl('p'), onlyJK), null);
  });

  test('a set that is off leaves its keys their own meaning', () => {
    // ⌃K deletes to the end of the line in a text field: null says the
    // press isn't the launcher's, so the field keeps it.
    for (const key of ['n', 'p', 'j', 'k']) {
      assert.equal(moveOf(ctrl(key), NEITHER), null);
    }
  });

  test('Caps Lock changes nothing', () => {
    assert.equal(moveOf(ctrl('N'), BOTH), 'down');
    assert.equal(moveOf(ctrl('K'), BOTH), 'up');
  });

  test('the letter alone, or with another modifier, moves nothing', () => {
    assert.equal(moveOf({ key: 'n' }, BOTH), null);
    assert.equal(moveOf({ key: 'k' }, BOTH), null);
    for (const more of ['metaKey', 'altKey', 'shiftKey'] as const) {
      assert.equal(moveOf({ ...ctrl('n'), [more]: true }, BOTH), null);
      assert.equal(moveOf({ ...ctrl('k'), [more]: true }, BOTH), null);
      assert.equal(moveOf({ key: 'PageDown', [more]: true }, BOTH), null);
    }
  });

  test('the page keys move a page, whatever sets are on', () => {
    for (const sets of [BOTH, NEITHER, DEFAULT_MOVE_KEYS]) {
      assert.equal(moveOf({ key: 'PageDown' }, sets), 'page-down');
      assert.equal(moveOf({ key: 'PageUp' }, sets), 'page-up');
    }
    assert.equal(moveOf(ctrl('PageDown'), BOTH), null);
  });

  test('other keys, and names an object has anyway, move nothing', () => {
    for (const key of ['a', 'Enter', 'ArrowDown', 'toString', '__proto__']) {
      assert.equal(moveOf(ctrl(key), BOTH), null);
      assert.equal(moveOf({ key }, BOTH), null);
    }
  });

  test('every set has its keys to list, the ones that move', () => {
    for (const set of MOVE_KEY_SETS) {
      const { down, up } = MOVE_KEY_LABELS[set];
      const only = { ...NEITHER, [set]: true };
      assert.equal(down[0], '⌃');
      assert.equal(up[0], '⌃');
      assert.equal(moveOf(ctrl(down[1].toLowerCase()), only), 'down');
      assert.equal(moveOf(ctrl(up[1].toLowerCase()), only), 'up');
    }
  });
});

describe('a change to the movement keys', () => {
  test('one set, or both, each on or off', () => {
    assert.deepEqual(checkMoveKeys({}), {});
    assert.deepEqual(checkMoveKeys({ ctrlJK: true }), { ctrlJK: true });
    assert.deepEqual(checkMoveKeys({ ctrlNP: false, ctrlJK: true }), {
      ctrlNP: false,
      ctrlJK: true,
    });
    assert.deepEqual(checkPatch({ moveKeys: { ctrlNP: false } }), {
      moveKeys: { ctrlNP: false },
    });
  });

  test('anything else is refused', () => {
    assert.throws(() => checkMoveKeys(null), /not a change/);
    assert.throws(() => checkMoveKeys(true), /not a change/);
    assert.throws(() => checkMoveKeys([true]), /not a change/);
    assert.throws(() => checkMoveKeys({ ctrlJK: 'yes' }), /not on or off/);
    assert.throws(() => checkMoveKeys({ ctrlNP: 1 }), /not on or off/);
    assert.throws(() => checkMoveKeys({ ctrlXY: true }), /Not a set/);
    assert.throws(
      () => checkMoveKeys(JSON.parse('{"__proto__": true}')),
      /Not a set/,
    );
    assert.throws(
      () => checkPatch({ moveKeys: { ctrlJK: 'yes' } }),
      /not on or off/,
    );
    assert.throws(() => checkPatch({ moveKeys: 'ctrlJK' }), /not a change/);
  });
});

describe('the movement keys kept', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'launcher-move-keys-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  let file = 0;
  const newFile = () => path.join(dir, `launcher-${++file}.json`);

  test('what isn’t on or off is as it starts', () => {
    assert.deepEqual(readMoveKeys(undefined), DEFAULT_MOVE_KEYS);
    assert.deepEqual(readMoveKeys('ctrlJK'), DEFAULT_MOVE_KEYS);
    assert.deepEqual(readMoveKeys({ ctrlNP: 'no', ctrlJK: 1 }), {
      ctrlNP: true,
      ctrlJK: false,
    });
    assert.deepEqual(readMoveKeys({ ctrlNP: false, more: true }), {
      ctrlNP: false,
      ctrlJK: false,
    });
    // The defaults themselves are never the object handed back.
    readMoveKeys(undefined).ctrlNP = false;
    assert.equal(DEFAULT_MOVE_KEYS.ctrlNP, true);
  });

  test('a change is read back by the next launch', () => {
    const filePath = newFile();
    const first = new LauncherStore(filePath, () => 0);
    assert.deepEqual(first.getSettings().moveKeys, DEFAULT_MOVE_KEYS);
    first.setSettings({ moveKeys: { ctrlNP: false, ctrlJK: true } });
    first.flush();
    assert.deepEqual(
      new LauncherStore(filePath, () => 0).getSettings().moveKeys,
      { ctrlNP: false, ctrlJK: true },
    );
  });

  test('bad sets on disk fall back to how they start', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        settings: { moveKeys: { ctrlNP: 'off', ctrlJK: true, ctrlXY: true } },
      }),
    );
    assert.deepEqual(
      new LauncherStore(filePath, () => 0).getSettings().moveKeys,
      { ctrlNP: true, ctrlJK: true },
    );
  });

  test('what Settings is given can’t change what is kept', () => {
    const store = new LauncherStore(newFile(), () => 0);
    store.getSettings().moveKeys.ctrlNP = false;
    assert.equal(store.getSettings().moveKeys.ctrlNP, true);
  });
});
