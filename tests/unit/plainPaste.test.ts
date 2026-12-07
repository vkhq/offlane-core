import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type PlainPasteDeps,
  pastePlain,
} from '../../src/launcher/features/clipboard/plain';
import { checkPatch } from '../../src/launcher';
import {
  PASTE_PLAIN_ID,
  persistChange,
  plainPaste,
  SECRET_MARKERS,
} from '../../shared/launcher/clipboard';
import { APP_COMMANDS, ITEM_ACTIONS } from '../../shared/launcher/commands';
import type { PasteContent } from '../../shared/launcher/effects';

/** The clipboard and the app in front, as Paste as Plain Text uses them. */
function make(over: Partial<PlainPasteDeps> = {}) {
  const did: string[] = [];
  const pasted: PasteContent[] = [];
  const state = { text: 'Bold words', markers: new Set<string>() };
  const deps: PlainPasteDeps = {
    has: async (format) => state.markers.has(format),
    readText: async () => state.text,
    pasteReady: () => true,
    paste: async (content) => {
      pasted.push(content);
      did.push('paste');
      return true;
    },
    writeText: async (text) => void did.push(`write ${text}`),
    ownCopy: (text) => void did.push(`own ${text}`),
    hidePanel: async () => void did.push('hide'),
    tell: (title, body) => void did.push(`tell ${title}: ${body}`),
    ...over,
  };
  return { deps, did, pasted, state };
}

describe('Paste as Plain Text', () => {
  test('pastes the text alone, and nothing else', async () => {
    const { deps, did, pasted } = make();
    assert.deepEqual(await pastePlain(deps), { kind: 'done', hide: true });
    // Only text is handed over: there is no other type to put there.
    assert.deepEqual(pasted, [{ text: 'Bold words' }]);
    assert.deepEqual(Object.keys(pasted[0]), ['text']);
    // Clipboard history is told first that it isn't a new copy.
    assert.deepEqual(did, ['own Bold words', 'paste']);
  });

  test('the text is as it was copied, spaces and lines too', () => {
    assert.deepEqual(plainPaste('  a\n\tb  '), { text: '  a\n\tb  ' });
    assert.equal(plainPaste(''), null);
    assert.equal(plainPaste(' \n '), null);
  });

  test('refuses when there is no text: a picture, files or nothing', async () => {
    const { deps, did, state } = make();
    state.text = '';
    await assert.rejects(pastePlain(deps), /no text on the clipboard/);
    assert.deepEqual(did, []);
  });

  test('refuses what is marked private, without reading it', async () => {
    for (const marker of SECRET_MARKERS) {
      let read = false;
      const { deps, did, state } = make({
        readText: async () => {
          read = true;
          return 'hunter2';
        },
      });
      state.markers.add(marker);
      await assert.rejects(pastePlain(deps), /marked private/);
      assert.equal(read, false);
      assert.deepEqual(did, []);
    }
  });

  test('refuses when the markers can’t be checked', async () => {
    const { deps, did } = make({
      has: async () => {
        throw new Error('can’t tell');
      },
    });
    await assert.rejects(pastePlain(deps), /marked private/);
    assert.deepEqual(did, []);
  });

  test('without Accessibility, the plain text is left to be pasted by hand', async () => {
    const { deps, did, pasted } = make({ pasteReady: () => false });
    assert.deepEqual(await pastePlain(deps), { kind: 'done', hide: true });
    assert.deepEqual(pasted, []);
    assert.deepEqual(did, [
      'own Bold words',
      'write Bold words',
      'hide',
      'tell Copied as Plain Text: Press ⌘V. To paste at once, allow Accessibility in Settings.',
    ]);
  });

  test('a paste that couldn’t be made leaves the plain text copied, and says so', async () => {
    const { deps, did } = make({ paste: async () => false });
    assert.deepEqual(await pastePlain(deps), { kind: 'done', hide: true });
    assert.deepEqual(did, [
      'own Bold words',
      'write Bold words',
      'tell Copied: It couldn’t be pasted there. Press ⌘V.',
    ]);
  });

  test('is a command, so it can have a hotkey of its own', () => {
    const command = APP_COMMANDS.find(({ id }) => id === PASTE_PLAIN_ID);
    assert.equal(command?.title, 'Paste as Plain Text');
    assert.ok(ITEM_ACTIONS.command.includes('set-hotkey'));
  });
});

describe('where copies are kept, as a setting', () => {
  test('only going to memory touches what is on disk, and asks if there is any', () => {
    assert.equal(persistChange('disk', 'memory', 3, false), 'ask');
    assert.equal(persistChange('disk', 'memory', 3, true), 'delete');
    assert.equal(persistChange('disk', 'memory', 0, false), 'delete');
    assert.equal(persistChange('memory', 'disk', 3, false), 'nothing');
    assert.equal(persistChange('memory', 'memory', 3, true), 'nothing');
    assert.equal(persistChange('disk', 'disk', 3, true), 'nothing');
  });

  test('a change is checked before it is used', () => {
    assert.deepEqual(
      checkPatch({
        clipboardHistory: { persist: 'memory', deleteSaved: true },
      }),
      { clipboardHistory: { persist: 'memory', deleteSaved: true } },
    );
    assert.throws(
      () => checkPatch({ clipboardHistory: { persist: 'cloud' } }),
      /Not a place clipboard history can be kept/,
    );
    assert.throws(
      () => checkPatch({ clipboardHistory: { deleteSaved: 'yes' } }),
      /deleteSaved is not yes or no/,
    );
    for (const decimalSeparator of ['system', 'comma', 'point']) {
      assert.deepEqual(checkPatch({ decimalSeparator }), { decimalSeparator });
    }
    for (const bad of [',', '.', 'auto', '', null, 1, true, {}]) {
      assert.throws(
        () => checkPatch({ decimalSeparator: bad }),
        /Not a decimal separator/,
        String(bad),
      );
    }
  });
});
