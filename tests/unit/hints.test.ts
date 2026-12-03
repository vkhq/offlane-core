// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { Hints } from '../../main/launcher/service/features/hints';
import { LauncherStore } from '../../main/launcher/service/store';
import { checkItemId, checkRunRequest } from '../../shared/launcher/commands';
import {
  HINT_OPENS,
  hintItems,
  hintOf,
  hintsToShow,
  showsHints,
} from '../../shared/launcher/hints';

const dir = mkdtempSync(path.join(tmpdir(), 'launcher-hints-'));
after(() => rmSync(dir, { recursive: true, force: true }));
let n = 0;
const newFile = () => path.join(dir, `launcher-${++n}.json`);

/** Written before their folder goes. */
const stores: LauncherStore[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.flush();
});

function make(filePath = newFile()) {
  const store = new LauncherStore(filePath, () => 1);
  stores.push(store);
  let asked = 0;
  const hints = new Hints({
    store,
    useFinder: () => {
      store.setSettings({ useFinderSelection: true });
      asked += 1;
    },
  });
  return { store, hints, asked: () => asked };
}

describe('first-run hints', () => {
  test('all three at first; each goes once done', () => {
    const { hints } = make();
    assert.deepEqual(hints.state(), ['drop', 'paste', 'finder']);
    hints.done('drop');
    assert.deepEqual(hints.state(), ['paste', 'finder']);
    hints.done('paste');
    hints.done('paste');
    assert.deepEqual(hints.state(), ['finder']);
  });

  test('↵ on the Finder one turns it on, and lets macOS ask', () => {
    const { hints, store, asked } = make();
    const result = hints.run('hint:finder', 'open');
    assert.equal(result.kind, 'done');
    assert.equal(store.getSettings().useFinderSelection, true);
    assert.equal(asked(), 1);
    assert.deepEqual(hints.state(), ['drop', 'paste']);
  });

  test('dismissed, it goes; one not offered is refused', () => {
    const { hints } = make();
    hints.run('hint:paste', 'dismiss');
    assert.deepEqual(hints.state(), ['drop', 'finder']);
    assert.throws(() => hints.run('hint:paste', 'dismiss'), /isn’t offered/);
    assert.throws(() => hints.run('hint:nope', 'dismiss'), /isn’t offered/);
    assert.throws(() => hints.run('hint:drop', 'open'), /can’t be done/);
  });

  test('all go after twenty opens', () => {
    const { hints } = make();
    for (let i = 0; i < HINT_OPENS - 1; i += 1) hints.opened();
    assert.equal(hints.state().length, 3);
    hints.opened();
    assert.deepEqual(hints.state(), []);
    hints.opened();
    assert.deepEqual(hints.state(), []);
  });

  test('the Finder one isn’t shown while Finder is already used', () => {
    assert.deepEqual(hintsToShow({ done: [], opens: 0, finderOn: true }), [
      'drop',
      'paste',
    ]);
  });

  test('Reset brings them back', () => {
    const { hints, store } = make();
    hints.done('drop');
    for (let i = 0; i < HINT_OPENS; i += 1) hints.opened();
    store.reset();
    assert.deepEqual(hints.state(), ['drop', 'paste', 'finder']);
  });

  test('a wrong part of launcher.json starts fresh, the rest stays', () => {
    const filePath = newFile();
    writeFileSync(
      filePath,
      JSON.stringify({
        v: 1,
        hints: { done: ['drop', 'evil', 'drop'], opens: -3 },
        pins: { items: ['tool:a'] },
      }),
    );
    const { store } = make(filePath);
    assert.deepEqual(store.hints(), { done: ['drop'], opens: 0 });
    assert.deepEqual(store.pins().items, ['tool:a']);
  });
});

describe('the hints in the list', () => {
  test('last, never with a run, something held, or typing', () => {
    const plain = { searching: false, busy: false, runs: false };
    assert.equal(showsHints(plain), true);
    assert.equal(showsHints({ ...plain, searching: true }), false);
    assert.equal(showsHints({ ...plain, busy: true }), false);
    assert.equal(showsHints({ ...plain, runs: true }), false);
  });

  test('rows main names and checks', () => {
    const rows = hintItems(['drop', 'finder']);
    assert.deepEqual(
      rows.map(({ id, actions }) => [id, actions]),
      [
        ['hint:drop', ['dismiss']],
        ['hint:finder', ['open', 'dismiss']],
      ],
    );
    assert.equal(hintOf('hint:finder'), 'finder');
    assert.equal(hintOf('hint:../x'), null);
    // Only one main offers now.
    assert.equal(checkItemId('hint:drop', new Set()), null);
    assert.deepEqual(
      checkRunRequest(
        { itemId: 'hint:drop', action: 'dismiss', query: '' },
        new Set(),
        new Set(['hint:drop']),
      ),
      { kind: 'hint', itemId: 'hint:drop', action: 'dismiss', query: '' },
    );
  });
});
