// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes in Finder's right-click menu: the Quick Actions Offlane writes,
// and only those, in a temporary stand-in for ~/Library/Services.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { LauncherDatabase } from '../../../src/launcher/database';
import type { KeySealer } from '../../../src/launcher/db';
import { addRecipeMethods } from '../../../src/methods/recipes';
import { FinderActions } from '../../../src/recipes/finderActions';
import { RecipeStore } from '../../../src/recipes/store';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  MAX_INFO_BYTES,
  QUICK_ACTION_FILES,
  quickActionCommand,
  quickActionFiles,
  quickActionFolder,
  quickActionInfo,
  quickActionWorkflow,
  readQuickAction,
} from '../../../shared/recipes/quickAction';
import { realTools } from './tools';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'finder-actions-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;
const newDir = () => {
  const dir = path.join(root, String((dirs += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** Every path under a folder, relative to it, sorted. */
function tree(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .map((one) => one.split(path.sep).join('/'))
    .sort();
}

/** A Quick Actions folder, and one that counts the times macOS is told. */
function setUp() {
  const dir = path.join(newDir(), 'Services');
  const told = { count: 0 };
  const actions = new FinderActions({
    dir,
    refresh: async () => {
      told.count += 1;
    },
  });
  return { dir, actions, told };
}

describe('a Quick Action’s files', () => {
  test('its folder: quotes and emoji kept, slashes and colons not', () => {
    assert.equal(
      quickActionFolder('Mum’s "Best" 📸 Pictures'),
      'Mum’s "Best" 📸 Pictures.workflow',
    );
    assert.equal(quickActionFolder('a/b:c'), 'a-b-c.workflow');
    assert.equal(quickActionFolder('../../etc'), '-..-etc.workflow');
    assert.equal(quickActionFolder('.hidden'), 'hidden.workflow');
    assert.equal(quickActionFolder('line\nbreak'), 'line-break.workflow');
    assert.equal(quickActionFolder('   '), 'Recipe.workflow');
    assert.equal(quickActionFolder('Clip', 3), 'Clip (3).workflow');
    assert.ok(quickActionFolder('x'.repeat(300)).length <= 90);
    for (const name of ['a/b', '../x', 'x/../../y']) {
      assert.ok(!quickActionFolder(name).includes('/'));
    }
  });

  test('its menu name is the recipe’s, escaped; its command names only the id', () => {
    const info = quickActionInfo(A, `Tom & Jerry's <"Clips"> 🎬`);
    assert.match(
      info,
      /<string>Tom &amp; Jerry&apos;s &lt;&quot;Clips&quot;&gt; 🎬<\/string>/,
    );
    assert.match(info, new RegExp(`<key>OfflaneRecipe</key>\\s*<string>${A}`));
    assert.equal(
      quickActionCommand(A),
      `/usr/bin/open -g 'offlane://run/recipe:${A}'`,
    );
    const workflow = quickActionWorkflow(A);
    assert.ok(workflow.includes(`offlane://run/recipe:${A}`));
    // Nothing of the recipe but its id: not its name, tools or folders.
    assert.ok(!workflow.includes('Tom'));
    assert.throws(() => quickActionCommand("x'; rm -rf ~; '"), /Not a recipe/);
    assert.throws(() => quickActionInfo('A'.repeat(32), 'x'), /Not a recipe/);
  });

  test('read back as Offlane’s only while exactly as written', () => {
    for (const name of [
      'Plain',
      `It's "quoted" & <odd>`,
      '🎉 Party / Photos',
    ]) {
      const files = quickActionFiles(A, name);
      assert.deepEqual(
        readQuickAction(
          files['Contents/Info.plist'],
          files['Contents/document.wflow'],
        ),
        { id: A, name },
      );
    }
    const files = quickActionFiles(A, 'Plain');
    const info = files['Contents/Info.plist'];
    const workflow = files['Contents/document.wflow'];
    assert.equal(
      readQuickAction(info, workflow.replace('-g', '-g -a Evil')),
      null,
    );
    assert.equal(
      readQuickAction(info.replace('Plain', 'Plain<'), workflow),
      null,
    );
    assert.equal(readQuickAction(info, quickActionWorkflow(B)), null);
    assert.equal(readQuickAction(`${info}\n`, workflow), null);
    assert.equal(readQuickAction('<plist/>', workflow), null);
  });
});

describe('Finder’s right-click menu', () => {
  test('a recipe shown, then not: nothing of it is left behind', async () => {
    const { dir, actions, told } = setUp();
    // The folder isn't there until the first is shown.
    assert.deepEqual(await actions.shown(), []);
    await actions.set({ id: A, name: 'Video for Email' }, true);
    assert.deepEqual(tree(dir), [
      'Video for Email.workflow',
      'Video for Email.workflow/Contents',
      'Video for Email.workflow/Contents/Info.plist',
      'Video for Email.workflow/Contents/document.wflow',
    ]);
    assert.deepEqual(await actions.shown(), [A]);
    assert.equal(told.count, 1);
    // Shown again, nothing changes.
    await actions.set({ id: A, name: 'Video for Email' }, true);
    assert.equal(tree(dir).length, 4);
    await actions.set({ id: A, name: 'Video for Email' }, false);
    assert.deepEqual(tree(dir), []);
    assert.deepEqual(await actions.shown(), []);
  });

  test('names with quotes, emoji and slashes', async () => {
    const { dir, actions } = setUp();
    await actions.set({ id: A, name: 'Mum’s "Best" 📸' }, true);
    await actions.set({ id: B, name: 'Videos/Audio: Small' }, true);
    assert.deepEqual(readdirSync(dir).sort(), [
      'Mum’s "Best" 📸.workflow',
      'Videos-Audio- Small.workflow',
    ]);
    assert.deepEqual((await actions.shown()).sort(), [A, B]);
    const info = readFileSync(
      path.join(dir, 'Videos-Audio- Small.workflow', QUICK_ACTION_FILES[0]),
      'utf8',
    );
    // The menu says the name as it is; only the folder can't.
    assert.match(info, /<string>Videos\/Audio: Small<\/string>/);
  });

  test('a folder of that name that isn’t Offlane’s is never touched', async () => {
    const { dir, actions } = setUp();
    mkdirSync(path.join(dir, 'Clip.workflow', 'Contents'), { recursive: true });
    writeFileSync(
      path.join(dir, 'Clip.workflow', 'Contents', 'Info.plist'),
      'mine',
    );
    await actions.set({ id: A, name: 'Clip' }, true);
    assert.equal(
      readFileSync(
        path.join(dir, 'Clip.workflow', 'Contents', 'Info.plist'),
        'utf8',
      ),
      'mine',
    );
    assert.ok(
      existsSync(path.join(dir, 'Clip (2).workflow', QUICK_ACTION_FILES[1])),
    );
    await actions.removeAll();
    assert.deepEqual(tree(dir), [
      'Clip.workflow',
      'Clip.workflow/Contents',
      'Clip.workflow/Contents/Info.plist',
    ]);
  });

  test('one of Offlane’s, changed or added to since, is left alone', async () => {
    const { dir, actions } = setUp();
    await actions.set({ id: A, name: 'Edited' }, true);
    await actions.set({ id: B, name: 'Added To' }, true);
    // The person edited one in Automator, and put a file in the other.
    const edited = path.join(dir, 'Edited.workflow', QUICK_ACTION_FILES[1]);
    writeFileSync(
      edited,
      readFileSync(edited, 'utf8').replace('open -g', 'open'),
    );
    writeFileSync(
      path.join(dir, 'Added To.workflow', 'Contents', 'notes.txt'),
      'x',
    );
    assert.deepEqual(await actions.shown(), []);
    await actions.removeAll();
    await actions.set({ id: A, name: 'Edited' }, false);
    assert.ok(existsSync(edited));
    assert.ok(
      existsSync(path.join(dir, 'Added To.workflow', 'Contents', 'notes.txt')),
    );
  });

  test('a link named like one is never followed, nor removed', async () => {
    const { dir, actions } = setUp();
    const elsewhere = path.join(newDir(), 'Elsewhere.workflow');
    mkdirSync(path.join(elsewhere, 'Contents'), { recursive: true });
    for (const [file, text] of Object.entries(quickActionFiles(A, 'Linked'))) {
      writeFileSync(path.join(elsewhere, file), text);
    }
    mkdirSync(dir, { recursive: true });
    symlinkSync(elsewhere, path.join(dir, 'Linked.workflow'));
    assert.deepEqual(await actions.shown(), []);
    await actions.removeAll();
    assert.ok(existsSync(path.join(elsewhere, QUICK_ACTION_FILES[0])));
    assert.ok(existsSync(path.join(dir, 'Linked.workflow')));
  });

  test('only its own plain files are read, however they are put there', async () => {
    const { dir, actions } = setUp();
    await actions.set({ id: A, name: 'Clip' }, true);
    const file = path.join(dir, 'Clip.workflow', QUICK_ACTION_FILES[0]);
    const good = readFileSync(file);
    const elsewhere = path.join(newDir(), 'Info.plist');
    writeFileSync(elsewhere, good);
    const others: [name: string, put: () => void][] = [
      ['a link to a good file', () => symlinkSync(elsewhere, file)],
      [
        'a file too large',
        () => writeFileSync(file, Buffer.alloc(MAX_INFO_BYTES * 4 + 1, 32)),
      ],
      ['a folder', () => mkdirSync(file)],
      // With no one writing to it, an open that waits would never end.
      ['a named pipe', () => execFileSync('mkfifo', [file])],
    ];
    for (const [name, put] of others) {
      rmSync(file, { recursive: true });
      put();
      assert.deepEqual(await actions.shown(), [], name);
      await actions.removeAll();
      assert.ok(readdirSync(path.dirname(file)).includes('Info.plist'), name);
    }
    rmSync(file);
    writeFileSync(file, good);
    assert.deepEqual(await actions.shown(), [A]);
    assert.deepEqual(readFileSync(elsewhere), good);
  });

  test('follows the recipes kept: renamed, then deleted', async () => {
    const { dir, actions } = setUp();
    await actions.set({ id: A, name: 'Old Name' }, true);
    await actions.set({ id: B, name: 'Kept' }, true);
    await actions.sync([
      { id: A, name: 'New Name' },
      { id: B, name: 'Kept' },
    ]);
    assert.deepEqual(readdirSync(dir).sort(), [
      'Kept.workflow',
      'New Name.workflow',
    ]);
    await actions.sync([{ id: B, name: 'Kept' }]);
    assert.deepEqual(readdirSync(dir), ['Kept.workflow']);
    // Turned on under a new name, it moves.
    await actions.set({ id: B, name: 'Kept Too' }, true);
    assert.deepEqual(readdirSync(dir), ['Kept Too.workflow']);
  });

  test('only a recipe’s id is taken', async () => {
    const { actions } = setUp();
    assert.throws(
      () => actions.set({ id: '../x', name: 'x' }, true),
      /Not a recipe/,
    );
  });
});

describe('Finder’s menu as methods, and as recipes change', () => {
  const sealer: KeySealer = {
    encrypt: async (text) => Buffer.from(text).reverse(),
    decrypt: async (data) => Buffer.from(data).reverse().toString(),
  };
  const context = (principal: Principal): CallContext => ({
    principal,
    scopes: scopesFor(principal),
    owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
    signal: new AbortController().signal,
    audit: () => {},
  });
  const app = context({ kind: 'app' });

  function made() {
    const { dir, actions } = setUp();
    const database = new LauncherDatabase({ dir: newDir(), sealer });
    const store = new RecipeStore({ database, tools: realTools });
    // As the launcher wires them: every change to the recipes is followed.
    store.onChange(({ erased }) => {
      void (erased ? Promise.resolve([]) : store.list())
        .then((kept) => actions.sync(kept))
        .catch(() => {});
    });
    const registry = new Registry({ hidden: [] });
    addRecipeMethods(registry, {
      store,
      fileOfToken: () => null,
      saveFolder: () => root,
      finder: actions,
    });
    const call = async (name: string, params?: unknown, ctx = app) =>
      registry.call(name, ctx, params);
    return { dir, actions, store, database, call };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

  test('shown and hidden by id; deleting the recipe takes it away', async () => {
    const { dir, store, call } = made();
    const kept = await store.save({
      v: 1,
      name: 'Quiet Clips',
      steps: [{ toolId: 'mute-video', values: {} }],
      end: { save: 'settings' },
    });
    assert.ok(
      'result' in (await call('recipes.setFinder', { id: kept.id, on: true })),
    );
    assert.deepEqual(readdirSync(dir), ['Quiet Clips.workflow']);
    const listed = await call('recipes.finder');
    assert.ok('result' in listed);
    assert.deepEqual(listed.result, { ids: [kept.id] });
    // Renamed: the menu follows.
    await store.save({ ...kept, name: 'Silent Clips' });
    await settle();
    assert.deepEqual(readdirSync(dir), ['Silent Clips.workflow']);
    await store.remove(kept.id);
    await settle();
    assert.deepEqual(tree(dir), []);
  });

  test('erasing the launcher’s data leaves none in the menu', async () => {
    const { dir, store, database, call } = made();
    const kept = await store.save({
      v: 1,
      name: 'Quiet',
      steps: [{ toolId: 'mute-video', values: {} }],
      end: { save: 'settings' },
    });
    await call('recipes.setFinder', { id: kept.id, on: true });
    await database.erase();
    await settle();
    assert.deepEqual(tree(dir), []);
  });

  test('a recipe that isn’t kept, a bad request, or a grant is refused', async () => {
    const { dir, call } = made();
    const missing = await call('recipes.setFinder', { id: A, on: true });
    assert.ok('error' in missing);
    for (const bad of [
      { id: A },
      { id: '../x', on: true },
      { id: A, on: 'yes' },
      { id: A, on: true, name: 'x' },
    ]) {
      const outcome = await call('recipes.setFinder', bad);
      assert.ok('error' in outcome, JSON.stringify(bad));
    }
    const grant = context({ kind: 'grant', grant: 'g1', name: 'AI app' });
    for (const name of [
      'recipes.finder',
      'recipes.setFinder',
      'recipes.removeFromFinder',
    ]) {
      const outcome = await call(name, { id: A, on: true }, grant);
      assert.ok('error' in outcome);
      assert.equal(outcome.error.code, errorCodes.forbidden);
    }
    assert.deepEqual(tree(dir), []);
  });

  test('uninstalling takes every one away', async () => {
    const { dir, actions, call } = made();
    await actions.set({ id: A, name: 'One' }, true);
    await actions.set({ id: B, name: 'Two' }, true);
    assert.ok('result' in (await call('recipes.removeFromFinder')));
    assert.deepEqual(tree(dir), []);
  });

  test('without a menu to write to, none can be shown', async () => {
    const registry = new Registry({ hidden: [] });
    const database = new LauncherDatabase({ dir: newDir(), sealer });
    const store = new RecipeStore({ database, tools: realTools });
    addRecipeMethods(registry, {
      store,
      fileOfToken: () => null,
      saveFolder: () => root,
      finder: null,
    });
    const kept = await store.save({
      v: 1,
      name: 'Quiet',
      steps: [{ toolId: 'mute-video', values: {} }],
      end: { save: 'settings' },
    });
    const outcome = await registry.call('recipes.setFinder', app, {
      id: kept.id,
      on: true,
    });
    assert.ok('error' in outcome);
    assert.match(outcome.error.message, /can’t be shown in Finder/);
    const listed = await registry.call('recipes.finder', app, {});
    assert.ok('result' in listed);
    assert.deepEqual(listed.result, { ids: [] });
  });
});
