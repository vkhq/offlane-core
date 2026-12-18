// SPDX-License-Identifier: GPL-3.0-or-later
// Showing the panel at one item, by its id: a script's row or a quicklink's,
// alone, or a quicklink's form with its folder button to be pressed. Real
// scripts in a temporary folder and real quicklinks in a store; nothing is
// run, opened or chosen by being shown.
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { quicklinkItem } from '../../../shared/launcher/quicklinks';
import type { Effect } from '../../../shared/launcher/effects';
import type { LauncherItem } from '../../../shared/launcher/types';
import type { LauncherView } from '../../../shared/launcher/views';
import {
  FOLDER_BUTTON,
  Quicklinks,
} from '../../../src/launcher/features/quicklinks';
import { ScriptCommands } from '../../../src/launcher/features/scripts';
import {
  NO_FOLDER,
  NOT_SHOWN,
  NOT_THERE,
  type ShowItemDeps,
  showItemEffects,
} from '../../../src/launcher/showItem';
import { LauncherStore } from '../../../src/launcher/store';
import { Views } from '../../../src/launcher/views';

// As it really is: macOS's temporary folder is reached through a link.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'show-item-')));
const stores: LauncherStore[] = [];
const made: ScriptCommands[] = [];
after(() => {
  for (const scripts of made) scripts.stop();
  for (const store of stores) store.flush();
  rmSync(root, { recursive: true, force: true });
});
let count = 0;

/** Scripts, quicklinks and views as the service has them, with everything
 *  that would run, open or choose something noted instead. */
async function setup() {
  const done: string[] = [];
  const views = new Views(() => {});
  const folder = path.join(root, `scripts-${++count}`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = path.join(folder, 'tidy.sh');
  writeFileSync(
    file,
    '#!/bin/sh\n# @offlane.title Tidy Up\n# @offlane.mode compact\necho hi\n',
  );
  chmodSync(file, 0o700);
  const scripts = new ScriptCommands({
    folder: () => folder,
    home: () => root,
    offlaneFolder: () => null,
    approved: () => undefined,
    approve: () => done.push('approve'),
    views,
    learnt: () => ({ frecency: {}, affinity: {}, aliases: {} }),
    recordUse: () => done.push('learn'),
    hidePanel: async () => void done.push('hide'),
    visible: () => false,
    tell: () => done.push('tell'),
  });
  made.push(scripts);
  await scripts.sync();

  const store = new LauncherStore(path.join(root, `${count}.json`));
  stores.push(store);
  store.saveQuicklink({
    id: 'work',
    name: 'Work Folder',
    template: 'file:///Volumes/Gone/Work',
  });
  const quicklinks = new Quicklinks({
    store,
    views,
    apps: () => [],
    home: root,
    saveFolder: () => root,
    locale: () => 'en-GB',
    readClipboard: () => '',
    hidePanel: async () => void done.push('hide'),
    openLink: async (url) => void done.push(`open ${url}`),
    openPath: async (target) => {
      done.push(`open ${target}`);
      return '';
    },
    openIn: async (app, target) => void done.push(`open ${app} ${target}`),
    hasHandler: async () => false,
    defaultApp: async () => {
      throw new Error('none');
    },
    chooseFile: async () => {
      done.push('choose');
      return path.join(root, 'Work');
    },
    chooseImport: async () => null,
    reveal: async (target) => void done.push(`reveal ${target}`),
  });
  const deps: ShowItemDeps = {
    scriptRow: (id) => scripts.row(id),
    quicklinkRow: (id) => {
      const link = quicklinks.summaries().find((one) => one.id === id);
      return link ? quicklinkItem(link) : null;
    },
    quicklinkForm: (id) => quicklinks.form(id),
    folderButton: FOLDER_BUTTON,
    push: (view) => views.push(view),
  };
  const scriptId = (await scripts.unapproved(10))[0].itemId;
  return { done, views, scripts, deps, scriptId };
}

/** The one pushed view an answer asks for. */
function pushed(effects: Effect[]) {
  assert.equal(effects.length, 1);
  const [effect] = effects;
  assert.equal(effect.kind, 'pushView');
  return effect as Extract<Effect, { kind: 'pushView' }>;
}

/** The rows of a list view. */
function rowsOf(view: LauncherView): LauncherItem[] {
  assert.equal(view.type, 'list');
  return view.type === 'list' ? view.sections.flatMap((s) => s.items) : [];
}

describe('showing the launcher at one item', () => {
  test('a script shows as its row alone, which can then be acted on, and nothing runs', async () => {
    const { done, scripts, deps, scriptId } = await setup();
    // Not found in any search this show: no row of it may be acted on yet.
    assert.equal(scripts.has(scriptId), false);
    const effect = pushed(showItemEffects(scriptId, false, deps));
    const rows = rowsOf(effect.view);
    assert.deepEqual(
      rows.map(({ id, title }) => [id, title]),
      [[scriptId, 'Tidy Up']],
    );
    assert.equal(effect.press, undefined);
    // Acted on from there as one found is: ↵ asks for approval first.
    assert.equal(scripts.has(scriptId), true);
    assert.deepEqual(done, []);
  });

  test('a quicklink shows as its row alone, and nothing opens', async () => {
    const { done, deps } = await setup();
    const effect = pushed(showItemEffects('quicklink:work', false, deps));
    assert.deepEqual(
      rowsOf(effect.view).map(({ id, title }) => [id, title]),
      [['quicklink:work', 'Work Folder']],
    );
    assert.equal(effect.press, undefined);
    assert.deepEqual(done, []);
  });

  test('a quicklink’s folder shows its form, with the button that chooses one to press', async () => {
    const { done, views, deps } = await setup();
    const effect = pushed(showItemEffects('quicklink:work', true, deps));
    assert.equal(effect.view.type, 'form');
    assert.equal(effect.view.title, 'Edit Quicklink');
    assert.equal(effect.press, FOLDER_BUTTON);
    // Nothing is chosen until the face presses it.
    assert.deepEqual(done, []);
    const answer = await views.formTool(effect.viewId, effect.press);
    assert.deepEqual(done, ['choose']);
    assert.deepEqual(answer, {
      kind: 'text',
      text: `file://${path.join(root, 'Work')}`,
    });
  });

  test('an id that names nothing there says so, and nothing is opened', async () => {
    const { done, scripts, deps } = await setup();
    const opened: unknown[] = [];
    const watched: ShowItemDeps = {
      ...deps,
      push: (view) => {
        opened.push(view);
        return deps.push(view);
      },
      quicklinkForm: (id) => {
        opened.push(id);
        return deps.quicklinkForm(id);
      },
    };
    const gone = `script:${'ab'.repeat(16)}`;
    for (const [itemId, chooseFolder] of [
      ['quicklink:gone', false],
      ['quicklink:gone', true],
      [gone, false],
    ] as const) {
      assert.throws(
        () => showItemEffects(itemId, chooseFolder, watched),
        new Error(NOT_THERE),
        itemId,
      );
    }
    assert.equal(scripts.has(gone), false);
    assert.deepEqual(opened, []);
    assert.deepEqual(done, []);
  });

  test('anything else is refused, and so is a folder for what has none', async () => {
    const { done, deps, scriptId } = await setup();
    for (const itemId of [
      'tool:compress-video',
      'command:system-sleep',
      'app:com.apple.Safari',
      `file:${root}`,
      '',
      'script:',
      'quicklink',
    ]) {
      assert.throws(
        () => showItemEffects(itemId, false, deps),
        new Error(NOT_SHOWN),
        itemId,
      );
    }
    for (const itemId of [scriptId, 'tool:compress-video']) {
      assert.throws(
        () => showItemEffects(itemId, true, deps),
        new Error(NO_FOLDER),
        itemId,
      );
    }
    assert.deepEqual(done, []);
  });
});
