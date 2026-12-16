// SPDX-License-Identifier: GPL-3.0-or-later
// Each setting that goes with the Offlane folder is saved by one part only:
// the settings part, or an item kind's own files, never both.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  type Choice,
  choiceFiles,
  CHOICES,
} from '../../../shared/folder/launcherItems';
import {
  CHOICE_SETTINGS,
  folderSettings,
  partsSaving,
  SAVED_BY_KINDS,
  settingsPartNames,
} from '../../../shared/folder/settingParts';
import { SAVED_SETTINGS } from '../../../src/folder/settingsParts';

describe('which part saves each setting', () => {
  test('no setting is saved in two parts', () => {
    const twice = [...partsSaving()].filter(([, parts]) => parts.length > 1);
    assert.deepEqual(twice, []);
  });

  test('every setting that goes with the folder is saved by a part', () => {
    const saved = new Set(partsSaving().keys());
    for (const name of folderSettings()) assert.ok(saved.has(name), name);
  });

  test('what a kind claims is a setting that goes with the folder', () => {
    const known = new Set(folderSettings());
    for (const [kind, names] of Object.entries(SAVED_BY_KINDS)) {
      for (const name of names) assert.ok(known.has(name), `${kind} ${name}`);
    }
  });

  test('Speak to Type’s words and the scheme in use are left out of the settings part', () => {
    const settings = new Set(settingsPartNames());
    for (const name of [
      'launcher.speakToTypeVocabulary',
      'launcher.schemes.chosen',
      'launcher.schemes.appearance',
    ] as const) {
      assert.ok(!settings.has(name), name);
      assert.deepEqual(partsSaving().get(name), ['choice']);
    }
    // The rest of Speak to Type's settings are the settings part's.
    assert.ok(settings.has('launcher.speakToTypeKey'));
  });

  test('the settings part saves exactly what this list gives it, and nothing a kind saves', () => {
    const real = [
      ...SAVED_SETTINGS.app.map((name) => `app.${name}`),
      ...SAVED_SETTINGS.launcher.map((name) => `launcher.${name}`),
    ];
    const kinds = new Set<string>(Object.values(SAVED_BY_KINDS).flat());
    for (const name of real) assert.ok(!kinds.has(name), name);
    assert.deepEqual([...real].sort(), [...settingsPartNames()].sort());
  });

  test('a choice’s file holds only what it claims', () => {
    const files = choiceFiles({
      translate: { to: 'fr', pairs: [] },
      characters: { recents: ['é'], own: {}, tone: null },
      words: ['Offlane'],
      schemes: { chosen: 'custom-1', appearance: 'light' },
    });
    assert.deepEqual([...files.keys()].sort(), [...CHOICES].sort());
    // Each field of a file that is a setting is one the choice claims.
    const fieldSetting: Record<string, string> = {
      words: 'launcher.speakToTypeVocabulary',
      chosen: 'launcher.schemes.chosen',
      appearance: 'launcher.schemes.appearance',
    };
    for (const [id, value] of files) {
      for (const field of Object.keys(value)) {
        const name = fieldSetting[field];
        if (name === undefined) continue;
        assert.ok(
          (CHOICE_SETTINGS[id as Choice] as readonly string[]).includes(name),
          `${id} ${field}`,
        );
      }
    }
  });
});
