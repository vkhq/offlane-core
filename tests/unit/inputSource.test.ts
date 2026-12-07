// SPDX-License-Identifier: GPL-3.0-or-later
// The keyboard layout the launcher switches to as it opens, and back from
// as it closes. The native part is a fake: no real keyboard is touched.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  isInputSourceId,
  readInputSources,
  sourceToRestore,
  sourceToSelect,
} from '../../shared/launcher/inputSource';
import { InputSourceSwitch } from '../../src/launcher/features/inputSource';

const ABC = { id: 'com.apple.keylayout.ABC', name: 'ABC' };
const GREEK = { id: 'com.apple.keylayout.Greek', name: 'Greek' };
const PINYIN = { id: 'com.apple.inputmethod.SCIM.ITABC', name: 'Pinyin' };

describe('which input source to switch to', () => {
  const there = [ABC, GREEK, PINYIN];

  test('the one chosen, when another is in use', () => {
    assert.equal(sourceToSelect(ABC.id, GREEK.id, there), ABC.id);
    assert.equal(sourceToSelect(ABC.id, null, there), ABC.id);
  });

  test('none: nothing is chosen, it is in use already, or it was turned off since', () => {
    assert.equal(sourceToSelect(null, GREEK.id, there), null);
    assert.equal(sourceToSelect(ABC.id, ABC.id, there), null);
    assert.equal(sourceToSelect(ABC.id, GREEK.id, [GREEK, PINYIN]), null);
    assert.equal(sourceToSelect(ABC.id, GREEK.id, []), null);
  });
});

describe('which input source to go back to', () => {
  test('the one before, while the one switched to is still in use', () => {
    assert.equal(
      sourceToRestore({ from: GREEK.id, to: ABC.id }, ABC.id),
      GREEK.id,
    );
  });

  test('none: nothing was switched, or the person chose another since', () => {
    assert.equal(sourceToRestore(null, ABC.id), null);
    assert.equal(
      sourceToRestore({ from: GREEK.id, to: ABC.id }, PINYIN.id),
      null,
    );
    assert.equal(
      sourceToRestore({ from: GREEK.id, to: ABC.id }, GREEK.id),
      null,
    );
    assert.equal(sourceToRestore({ from: GREEK.id, to: ABC.id }, null), null);
    assert.equal(sourceToRestore({ from: ABC.id, to: ABC.id }, ABC.id), null);
  });
});

describe('what the native part lists, made safe', () => {
  test('each with an id and a name, once', () => {
    assert.deepEqual(readInputSources([ABC, GREEK, ABC]), [ABC, GREEK]);
    assert.deepEqual(readInputSources([{ id: ABC.id, name: '  ' }]), [
      { id: ABC.id, name: ABC.id },
    ]);
    assert.deepEqual(readInputSources([{ id: ABC.id, name: 'A\u0000B‮C' }]), [
      { id: ABC.id, name: 'ABC' },
    ]);
  });

  test('anything that isn’t one is left out', () => {
    assert.deepEqual(readInputSources(undefined), []);
    assert.deepEqual(readInputSources('ABC'), []);
    assert.deepEqual(
      readInputSources([
        null,
        'com.apple.keylayout.ABC',
        { id: 7, name: 'Seven' },
        { id: 'has space', name: 'Space' },
        { id: '../etc', name: 'Path' },
        { id: ABC.id },
        { id: 'x'.repeat(201), name: 'Long' },
      ]),
      [],
    );
  });

  test('an id is as macOS writes them', () => {
    for (const { id } of [ABC, GREEK, PINYIN]) {
      assert.equal(isInputSourceId(id), true, id);
    }
    for (const bad of ['', ' ', 'a b', 'a/b', '.hidden', 'a\n', 7, null]) {
      assert.equal(isInputSourceId(bad), false, String(bad));
    }
  });
});

/** A keyboard that says what was asked of it. */
function keyboard(current: string | null, sources = [ABC, GREEK, PINYIN]) {
  const state = { current, sources, selected: [] as string[], refuse: false };
  const native = {
    inputSources: () => state.sources,
    currentInputSource: () => state.current,
    selectInputSource: (id: string) => {
      state.selected.push(id);
      if (state.refuse || !state.sources.some((one) => one.id === id)) {
        return false;
      }
      state.current = id;
      return true;
    },
  };
  return { state, native };
}

describe('switching as the panel shows and hides', () => {
  const made = (
    wanted: string | null,
    board: ReturnType<typeof keyboard>,
    hidden = false,
  ) =>
    new InputSourceSwitch({
      native: () => board.native,
      wanted: () => wanted,
      hidden,
    });

  test('to the one chosen as it shows, and back as it hides', () => {
    const board = keyboard(GREEK.id);
    const feature = made(ABC.id, board);
    feature.shown();
    assert.equal(board.state.current, ABC.id);
    feature.hid();
    assert.equal(board.state.current, GREEK.id);
    assert.deepEqual(board.state.selected, [ABC.id, GREEK.id]);
    // Hidden again with nothing switched: the keyboard is left alone.
    feature.hid();
    assert.deepEqual(board.state.selected, [ABC.id, GREEK.id]);
  });

  test('nothing is switched when none is chosen, or it is in use already', () => {
    const board = keyboard(GREEK.id);
    made(null, board).shown();
    const same = made(GREEK.id, board);
    same.shown();
    same.hid();
    assert.deepEqual(board.state.selected, []);
  });

  test('one turned off in System Settings since is never switched to', () => {
    const board = keyboard(GREEK.id, [GREEK, PINYIN]);
    const feature = made(ABC.id, board);
    assert.equal(feature.has(ABC.id), false);
    feature.shown();
    feature.hid();
    assert.deepEqual(board.state.selected, []);
    assert.equal(board.state.current, GREEK.id);
  });

  test('another chosen by the person while the panel shows is theirs to keep', () => {
    const board = keyboard(GREEK.id);
    const feature = made(ABC.id, board);
    feature.shown();
    board.state.current = PINYIN.id;
    feature.hid();
    assert.equal(board.state.current, PINYIN.id);
    assert.deepEqual(board.state.selected, [ABC.id]);
  });

  test('shown twice with no hide between, it still goes back to the first', () => {
    const board = keyboard(GREEK.id);
    const feature = made(ABC.id, board);
    feature.shown();
    feature.shown();
    feature.hid();
    assert.equal(board.state.current, GREEK.id);
  });

  test('a switch macOS refuses leaves nothing to put back', () => {
    const board = keyboard(GREEK.id);
    board.state.refuse = true;
    const feature = made(ABC.id, board);
    feature.shown();
    feature.hid();
    assert.deepEqual(board.state.selected, [ABC.id]);
    assert.equal(board.state.current, GREEK.id);
  });

  test('the tests’ hidden mode never touches the keyboard', () => {
    const board = keyboard(GREEK.id);
    const feature = made(ABC.id, board, true);
    feature.shown();
    feature.hid();
    assert.deepEqual(board.state.selected, []);
  });

  test('with no native part, or one from before it could, nothing is listed or switched', () => {
    for (const native of [null, {}]) {
      const feature = new InputSourceSwitch({
        native: () => native,
        wanted: () => ABC.id,
        hidden: false,
      });
      assert.deepEqual(feature.list(), []);
      assert.equal(feature.has(ABC.id), false);
      feature.shown();
      feature.hid();
    }
  });

  test('a native part that throws stops nothing', () => {
    const feature = new InputSourceSwitch({
      native: () => ({
        inputSources: () => {
          throw new Error('no');
        },
        currentInputSource: () => {
          throw new Error('no');
        },
        selectInputSource: () => {
          throw new Error('no');
        },
      }),
      wanted: () => ABC.id,
      hidden: false,
    });
    assert.deepEqual(feature.list(), []);
    feature.shown();
    feature.hid();
  });
});
