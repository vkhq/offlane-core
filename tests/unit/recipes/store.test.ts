// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes kept in the launcher's encrypted database, and as methods: each
// checked going in and again coming out, nothing of them plain on disk,
// only Offlane's own app reaching them, and a file read as untrusted.
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { LauncherDatabase } from '../../../src/launcher/database';
import { DB_FILE, type KeySealer } from '../../../src/launcher/db';
import {
  addRecipeMethods,
  recipeFileName,
  type RecipeMethodsDeps,
  recipeMethods,
} from '../../../src/methods/recipes';
import { RecipeRunner } from '../../../src/recipes/runner';
import { RecipeStore } from '../../../src/recipes/store';
import type { SavePlace } from '../../../src/tools/outputFolder';
import { errorCodes } from '../../../shared/core/errors';
import { topicRules } from '../../../shared/core/topics';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import type { RecipeTools } from '../../../shared/recipes/check';
import {
  RECIPE_RUN_TOPIC,
  type RecipeRunView,
} from '../../../shared/recipes/run';
import {
  MAX_RECIPES,
  type Recipe,
  type RecipeSummary,
} from '../../../shared/recipes/types';
import { realTools, toolsWithout } from './tools';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'recipes-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});
const app = context({ kind: 'app' });

/** A store in a folder of its own, its methods, and its tools as said. */
function setUp(
  tools: { now: RecipeTools } = { now: realTools },
  runs?: RecipeMethodsDeps['runs'],
) {
  const dir = path.join(root, String((dirs += 1)));
  const saved = path.join(dir, 'Downloads');
  mkdirSync(saved, { recursive: true });
  const database = new LauncherDatabase({
    dir: path.join(dir, 'launcher'),
    sealer,
  });
  const store = new RecipeStore({
    database,
    tools: (id) => tools.now(id),
    now: () => 1_800_000_000_000,
  });
  const tokens = new Map<string, string>();
  const registry = new Registry({ hidden: [] });
  addRecipeMethods(registry, {
    store,
    ...(runs && { runs }),
    fileOfToken: (token) => tokens.get(token) ?? null,
    saveFolder: () => saved,
  });
  const call = async <T>(name: string, params?: unknown, ctx = app) => {
    const outcome = await registry.call(name, ctx, params);
    assert.ok('result' in outcome, `${name}: ${JSON.stringify(outcome)}`);
    return outcome.result as T;
  };
  return { dir, saved, database, store, registry, call, tokens };
}

const made = (more: Partial<Recipe> = {}) => ({
  v: 1,
  name: 'Phone videos',
  steps: [
    { toolId: 'mute-video', values: {} },
    { toolId: 'compress-video', values: { quality: 60 } },
  ],
  end: { save: { folder: '/Users/me/Out' }, name: 'Clip' },
  ...more,
});

type Answer = { ok: boolean; recipe: Recipe; problem: unknown };

describe('keeping recipes', () => {
  test('saved, listed, read back and changed in place', async () => {
    const { call } = setUp();
    const saved = await call<Answer>('recipes.save', { recipe: made() });
    assert.equal(saved.ok, true);
    assert.match(saved.recipe.id, /^[0-9a-f]{32}$/);
    assert.deepEqual(saved.recipe.accepts, ['video']);
    const { recipes } = await call<{ recipes: RecipeSummary[] }>(
      'recipes.list',
    );
    assert.deepEqual(recipes, [
      {
        id: saved.recipe.id,
        name: 'Phone videos',
        accepts: ['video'],
        tools: ['mute-video', 'compress-video'],
        used: 0,
        updated: 1_800_000_000_000,
        problem: null,
      },
    ]);
    const got = await call<{ recipe: Recipe }>('recipes.get', {
      id: saved.recipe.id,
    });
    assert.deepEqual(got, { recipe: saved.recipe, problem: null });
    const changed = await call<Answer>('recipes.save', {
      recipe: { ...saved.recipe, name: 'Small videos' },
    });
    assert.equal(changed.recipe.id, saved.recipe.id);
    const after = await call<{ recipes: RecipeSummary[] }>('recipes.list');
    assert.deepEqual(
      after.recipes.map(({ name }) => name),
      ['Small videos'],
    );
  });

  test('nothing of a recipe is plain in the database', async () => {
    const { call, dir, store } = setUp();
    await call('recipes.save', { recipe: made() });
    store.stop();
    const bytes = readFileSync(path.join(dir, 'launcher', DB_FILE)).toString(
      'latin1',
    );
    for (const plain of ['Phone videos', 'compress-video', '/Users/me/Out']) {
      assert.equal(bytes.includes(plain), false, plain);
    }
  });

  test('read again from the database after a restart', async () => {
    const { call, store, database } = setUp();
    const saved = await call<Answer>('recipes.save', { recipe: made() });
    store.stop();
    const again = new RecipeStore({ database, tools: realTools });
    assert.deepEqual((await again.get(saved.recipe.id)).recipe, saved.recipe);
  });

  test('one that isn’t sound is answered with its step, and not kept', async () => {
    const { call } = setUp();
    const answer = await call<Answer>('recipes.save', {
      recipe: made({
        steps: [
          { toolId: 'mute-video', values: {} },
          { toolId: 'sign-pdf', values: {} },
        ],
      }),
    });
    assert.equal(answer.ok, false);
    assert.equal((answer.problem as { step: number }).step, 2);
    const { recipes } = await call<{ recipes: unknown[] }>('recipes.list');
    assert.deepEqual(recipes, []);
  });

  test('checked without keeping it', async () => {
    const { call } = setUp();
    const answer = await call<Answer>('recipes.check', { recipe: made() });
    assert.equal(answer.ok, true);
    assert.equal(answer.recipe.id, '');
    const { recipes } = await call<{ recipes: unknown[] }>('recipes.list');
    assert.deepEqual(recipes, []);
  });

  test('a tool removed since is said, with its step, and it can’t run', async () => {
    const tools = { now: realTools };
    const { call, store } = setUp(tools);
    const saved = await call<Answer>('recipes.save', { recipe: made() });
    tools.now = toolsWithout('compress-video');
    const { recipes } = await call<{ recipes: RecipeSummary[] }>(
      'recipes.list',
    );
    assert.deepEqual(recipes[0].problem, {
      step: 2,
      message: 'Step 2 uses a tool that isn’t in this version of Offlane',
    });
    await assert.rejects(store.runnable(saved.recipe.id), /Step 2/);
  });

  test('an id not kept can’t be changed; one deleted is gone', async () => {
    const { call, registry } = setUp();
    const outcome = await registry.call('recipes.save', app, {
      recipe: made({ id: 'b'.repeat(32) }),
    });
    assert.ok('error' in outcome);
    const saved = await call<Answer>('recipes.save', { recipe: made() });
    await call('recipes.remove', { id: saved.recipe.id });
    const gone = await registry.call('recipes.get', app, {
      id: saved.recipe.id,
    });
    assert.ok('error' in gone);
    assert.equal(gone.error.message, 'That recipe isn’t there any more');
  });

  test('no more than the most', async () => {
    const { store } = setUp();
    for (let n = 0; n < MAX_RECIPES; n += 1) {
      await store.save(made({ name: `R${n}` }));
    }
    await assert.rejects(store.save(made()), /200 recipes at most/);
  });

  test('erased with the database: nothing read is kept', async () => {
    const { store, database } = setUp();
    await store.save(made());
    await database.erase();
    assert.deepEqual(await store.list(), []);
  });

  test('restored from a backup: checked, its folder dropped, kept or replaced', async () => {
    const { store } = setUp();
    const mine = await store.save(made({ end: { save: 'beside' } }));
    const theirs = {
      ...mine,
      name: 'Theirs',
      end: { save: { folder: '/etc' } },
    };
    assert.deepEqual(await store.restore([theirs], 'keep'), {
      added: 0,
      replaced: 0,
      same: 0,
      kept: 1,
      leftOut: 0,
      refused: 0,
    });
    assert.equal((await store.get(mine.id)).recipe.name, 'Phone videos');
    const other = { ...theirs, id: 'e'.repeat(32) };
    const said = await store.restore([theirs, other, { v: 1 }], 'replace');
    assert.deepEqual(said, {
      added: 1,
      replaced: 1,
      same: 0,
      kept: 0,
      leftOut: 0,
      refused: 1,
    });
    for (const id of [mine.id, other.id]) {
      const { recipe } = await store.get(id);
      assert.equal(recipe.name, 'Theirs');
      assert.equal(recipe.end.save, 'settings');
    }
  });

  test('used counts lead the list', async () => {
    const { store } = setUp();
    const a = await store.save(made({ name: 'A' }));
    const b = await store.save(made({ name: 'B' }));
    await store.noteUsed(b.id);
    assert.deepEqual(
      (await store.list()).map(({ id }) => id),
      [b.id, a.id],
    );
  });
});

describe('recipes in files', () => {
  test('exported to a new file in the save folder, never over one', async () => {
    const { call, saved } = setUp();
    const kept = await call<Answer>('recipes.save', { recipe: made() });
    const first = await call<{ path: string }>('recipes.export', {
      id: kept.recipe.id,
    });
    const second = await call<{ path: string }>('recipes.export', {
      id: kept.recipe.id,
    });
    assert.equal(first.path, path.join(saved, 'Phone videos.offlanerecipe'));
    assert.equal(
      second.path,
      path.join(saved, 'Phone videos (2).offlanerecipe'),
    );
    const held = JSON.parse(readFileSync(first.path, 'utf8'));
    assert.equal(held.id, undefined);
    assert.equal(held.name, 'Phone videos');
  });

  test('a save folder that is gone says so, without its path', async () => {
    const { registry, saved, store } = setUp();
    const kept = await store.save(made());
    rmSync(saved, { recursive: true });
    const outcome = await registry.call('recipes.export', app, {
      id: kept.id,
    });
    assert.ok('error' in outcome);
    assert.equal(
      outcome.error.message,
      'The recipe couldn’t be saved in the Download Folder',
    );
  });

  test('a file’s name never climbs out of its folder or hides', () => {
    assert.equal(recipeFileName('../../x'), '-..-x.offlanerecipe');
    assert.equal(recipeFileName('.hidden'), 'hidden.offlanerecipe');
    assert.equal(recipeFileName('a:b'), 'a-b.offlanerecipe');
    assert.equal(recipeFileName('...'), 'Recipe.offlanerecipe');
  });

  test('imported: shown first, with its folder dropped, kept only when saved', async () => {
    const { call, saved, tokens } = setUp();
    const file = path.join(saved, 'sent.offlanerecipe');
    writeFileSync(
      file,
      JSON.stringify({
        ...made(),
        id: 'c'.repeat(32),
        end: { save: { folder: '/etc' } },
      }),
    );
    tokens.set('t1', file);
    const shown = await call<{ ok: true; recipe: Recipe; dropped: boolean }>(
      'recipes.import',
      { file: { token: 't1' } },
    );
    assert.equal(shown.ok, true);
    assert.equal(shown.dropped, true);
    assert.equal(shown.recipe.id, '');
    assert.equal(shown.recipe.end.save, 'settings');
    const { recipes } = await call<{ recipes: unknown[] }>('recipes.list');
    assert.deepEqual(recipes, []);
    const kept = await call<Answer>('recipes.save', { recipe: shown.recipe });
    assert.equal(kept.ok, true);
    assert.notEqual(kept.recipe.id, 'c'.repeat(32));
  });

  test('a file that isn’t a recipe, too large, or not there', async () => {
    const { call, registry, saved, tokens } = setUp();
    const junk = path.join(saved, 'junk.offlanerecipe');
    writeFileSync(junk, 'not json');
    tokens.set('junk', junk);
    await assert.rejects(
      call('recipes.import', { file: { token: 'junk' } }),
      /isn’t a recipe/,
    );
    const large = path.join(saved, 'large.offlanerecipe');
    writeFileSync(large, ' '.repeat(70_000));
    tokens.set('large', large);
    const big = await registry.call('recipes.import', app, {
      file: { token: 'large' },
    });
    assert.ok('error' in big && /too large/.test(big.error.message));
    const unsound = path.join(saved, 'unsound.offlanerecipe');
    writeFileSync(
      unsound,
      JSON.stringify(made({ steps: [{ toolId: 'add-password', values: {} }] })),
    );
    tokens.set('unsound', unsound);
    const answer = await call<Answer>('recipes.import', {
      file: { token: 'unsound' },
    });
    assert.equal(answer.ok, false);
    const gone = await registry.call('recipes.import', app, {
      file: { token: 'nothing' },
    });
    assert.ok('error' in gone);
    // A folder is no file.
    tokens.set('folder', saved);
    const folder = await registry.call('recipes.import', app, {
      file: { token: 'folder' },
    });
    assert.ok('error' in folder);
    assert.equal(folder.error.message.includes(saved), false);
  });

  test('a path named by the caller is never read', async () => {
    const { registry, saved } = setUp();
    const file = path.join(saved, 'x.offlanerecipe');
    writeFileSync(file, JSON.stringify(made()));
    const outcome = await registry.call('recipes.import', app, {
      file: { path: file },
    });
    assert.ok('error' in outcome);
  });
});

describe('who may reach them', () => {
  const names = [
    'recipes.list',
    'recipes.get',
    'recipes.check',
    'recipes.save',
    'recipes.remove',
    'recipes.import',
    'recipes.export',
    'recipes.run',
    'recipes.saveTargets',
    'recipes.runs',
    'recipes.cancelRun',
    'recipes.undoRun',
    'recipes.finder',
    'recipes.setFinder',
    'recipes.removeFromFinder',
  ];

  test('every one needs the launcher scope, which no grant holds', () => {
    const { store } = setUp();
    const methods = recipeMethods({
      store,
      fileOfToken: () => null,
      saveFolder: () => root,
    });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'launcher', name);
    }
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry } = setUp();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { junk: true });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
  });

  test('anything more than a call takes is refused', async () => {
    const { registry } = setUp();
    for (const [name, params] of [
      ['recipes.list', { extra: 1 }],
      ['recipes.get', { id: '../../x' }],
      ['recipes.save', { recipe: made(), extra: 1 }],
      ['recipes.save', { recipe: 'text' }],
      ['recipes.save', { recipe: { name: 'x'.repeat(70_000) } }],
      ['recipes.import', { file: { token: 't', path: '/x' } }],
      ['recipes.run', { id: 'a'.repeat(32), files: [] }],
      ['recipes.run', { id: 'a'.repeat(32), files: [{ path: 'x.mov' }] }],
      ['recipes.run', { id: 'a'.repeat(32), files: 'x', asked: [] }],
      [
        'recipes.run',
        { id: 'a'.repeat(32), files: [{ path: '/x.mov' }], asked: 'x' },
      ],
      [
        'recipes.run',
        { id: 'a'.repeat(32), files: [{ path: '/x.mov' }], asked: [[1]] },
      ],
      ['recipes.saveTargets', { id: 'a'.repeat(32), files: [] }],
      [
        'recipes.saveTargets',
        { id: 'a'.repeat(32), files: [{ token: 't' }], asked: [] },
      ],
      ['recipes.saveTargets', { id: 'a'.repeat(32), files: [{ path: 'x' }] }],
      ['recipes.cancelRun', { run: '../x' }],
      ['recipes.undoRun', { run: 1 }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
  });
});

test('no file is left in the launcher’s folder but the database’s', async () => {
  const { store, dir } = setUp();
  await store.save(made());
  store.stop();
  for (const name of readdirSync(path.join(dir, 'launcher'))) {
    assert.match(name, /^launcher\.db/);
  }
});

describe('running a kept recipe', () => {
  const view = (id: string): RecipeRunView => ({
    id,
    name: 'Phone videos',
    state: 'running',
    progress: 0,
    step: 1,
    steps: 2,
    files: 1,
    results: [],
    failed: [],
    // oxlint-disable-next-line unicorn/no-thenable
    then: [],
    startedAt: 0,
  });
  const runId = '0f8fad5b-d9cb-469f-a165-70867728950e';

  test('started on the files given, as the recipe is now, and noted as used', async () => {
    const started: unknown[] = [];
    const cancelled: string[] = [];
    const { call, tokens, store } = setUp(undefined, {
      start: (recipe, start) => {
        started.push({ name: recipe.name, ...start });
        return runId;
      },
      get: (id) => (id === runId ? view(id) : null),
      list: () => [view(runId)],
      cancel: (id) => cancelled.push(id),
      undo: async () => ({ moved: 1, left: 0 }),
      savesTo: () => [],
    });
    const { recipe } = await call<Answer>('recipes.save', {
      recipe: made({ end: { save: 'settings' } }),
    });
    tokens.set('t1', '/Users/me/clip.mov');
    const run = await call<RecipeRunView>('recipes.run', {
      id: recipe.id,
      files: [{ token: 't1' }],
    });
    assert.equal(run.id, runId);
    assert.deepEqual(started, [
      {
        name: 'Phone videos',
        paths: ['/Users/me/clip.mov'],
        asked: [],
        recipeId: recipe.id,
      },
    ]);
    assert.deepEqual(await call('recipes.runs'), { runs: [view(runId)] });
    await call('recipes.cancelRun', { run: runId });
    assert.deepEqual(cancelled, [runId]);
    assert.deepEqual(await call('recipes.undoRun', { run: runId }), {
      moved: 1,
      left: 0,
    });
    await new Promise((resolve) => setImmediate(resolve));
    const [listed] = await store.list();
    assert.equal(listed.used, 1);
  });

  test('a recipe that isn’t kept, or a file not given, isn’t run', async () => {
    const { registry } = setUp(undefined, {
      start: () => assert.fail('nothing starts'),
      get: () => null,
      list: () => [],
      cancel: () => {},
      undo: async () => ({ moved: 0, left: 0 }),
      savesTo: () => assert.fail('nothing is asked'),
    });
    for (const files of [[{ token: 'unknown' }], [{ path: '/x.mov' }]]) {
      const outcome = await registry.call('recipes.run', app, {
        id: 'a'.repeat(32),
        files,
      });
      assert.ok('error' in outcome);
    }
  });

  test('its runs are told only to those holding the launcher scope', () => {
    assert.deepEqual(topicRules[RECIPE_RUN_TOPIC], {
      scope: 'launcher',
      kind: 'stream',
    });
  });
});

describe('where a kept recipe’s run would save, asked before it starts', () => {
  /** A store with a real runner, whose queue is never asked to run, and
   *  files in folders of their own. */
  function withRunner(place: SavePlace = 'folder') {
    const dir = path.join(root, `targets-${(dirs += 1)}`);
    const inbox = path.join(dir, 'Inbox');
    const captures = path.join(dir, 'captures');
    const temp = path.join(dir, 'Temp');
    const work = path.join(dir, 'work');
    mkdirSync(inbox, { recursive: true });
    mkdirSync(captures);
    mkdirSync(temp);
    const setting = { place };
    let save = '';
    const runner = new RecipeRunner({
      queue: {
        run: () => assert.fail('nothing is run'),
        cancel: () => {},
        remove: () => {},
        outputsOf: () => [],
        on: () => {},
      },
      tools: realTools,
      workDir: work,
      saveDir: () => save,
      savePlace: () => setting.place,
      cleared: (folder) => folder === captures,
      temporary: (folder) => folder === temp,
    });
    const t = setUp(undefined, runner);
    save = t.saved;
    const file = (folder: string, name: string, token: string) => {
      writeFileSync(path.join(folder, name), name);
      t.tokens.set(token, path.join(folder, name));
      return { token };
    };
    const keep = async (end: Recipe['end']) =>
      (await t.call<Answer>('recipes.save', { recipe: made({ end }) })).recipe
        .id;
    return { ...t, dir, inbox, captures, temp, work, setting, file, keep };
  }

  test('by each Results choice, and Save Results for Settings', async () => {
    const t = withRunner('beside');
    const clip = t.file(t.inbox, 'clip.mov', 't1');
    const own = path.join(t.dir, 'Out');
    mkdirSync(own);
    const ask = async (end: Recipe['end']) =>
      t.call('recipes.saveTargets', { id: await t.keep(end), files: [clip] });
    assert.deepEqual(await ask({ save: 'beside' }), {
      items: [{ input: clip, to: 'beside' }],
      summary: 'beside',
    });
    assert.deepEqual(await ask({ save: { folder: own } }), {
      items: [{ input: clip, to: 'recipe-folder' }],
      summary: 'recipe-folder',
    });
    const settings = await t.keep({ save: 'settings' });
    const asked = () =>
      t.call('recipes.saveTargets', { id: settings, files: [clip] });
    assert.deepEqual(await asked(), {
      items: [{ input: clip, to: 'beside' }],
      summary: 'beside',
    });
    t.setting.place = 'folder';
    assert.deepEqual(await asked(), {
      items: [{ input: clip, to: 'download-folder', why: 'setting' }],
      summary: 'download-folder',
    });
    // Nothing was made: not the run's folder, nor a result.
    assert.equal(existsSync(t.work), false);
    assert.deepEqual(readdirSync(t.inbox), ['clip.mov']);
    assert.deepEqual(readdirSync(own), []);
  });

  test('a mixed set: a screen recording goes to the save folder, saying so', async () => {
    const t = withRunner();
    const clip = t.file(t.inbox, 'clip.mov', 't1');
    const recording = t.file(t.captures, 'Screen Recording.mov', 't2');
    const id = await t.keep({ save: 'beside' });
    assert.deepEqual(
      await t.call('recipes.saveTargets', { id, files: [clip, recording] }),
      {
        items: [
          { input: clip, to: 'beside' },
          { input: recording, to: 'download-folder', why: 'recording' },
        ],
        summary: 'mixed',
      },
    );
  });

  test('what is pasted or recorded goes to the save folder, saying so', async () => {
    const t = withRunner('beside');
    const pasted = t.file(t.temp, 'Pasted.png', 't1');
    const voice = t.file(t.temp, 'Recording.m4a', 't2');
    const id = await t.keep({ save: 'beside' });
    assert.deepEqual(
      await t.call('recipes.saveTargets', { id, files: [pasted, voice] }),
      {
        items: [
          { input: pasted, to: 'download-folder', why: 'pasted' },
          { input: voice, to: 'download-folder', why: 'recording' },
        ],
        summary: 'download-folder',
      },
    );
  });

  test(
    'a folder with no write permission sends them to the save folder',
    { skip: process.getuid?.() === 0 && 'this user may write in any folder' },
    async () => {
      const t = withRunner();
      const locked = path.join(t.dir, 'Locked');
      mkdirSync(locked);
      const clip = t.file(locked, 'clip.mov', 't1');
      chmodSync(locked, 0o555);
      try {
        const id = await t.keep({ save: 'beside' });
        assert.deepEqual(
          await t.call('recipes.saveTargets', { id, files: [clip] }),
          {
            items: [{ input: clip, to: 'download-folder', why: 'unwritable' }],
            summary: 'download-folder',
          },
        );
      } finally {
        chmodSync(locked, 0o755);
      }
    },
  );

  test('refused as a run would be', async () => {
    const t = withRunner();
    const clip = t.file(t.inbox, 'clip.mov', 't1');
    const gone = await t.keep({ save: { folder: path.join(t.dir, 'Gone') } });
    for (const [params, message] of [
      [{ id: gone, files: [clip] }, /folder isn’t there/],
      [{ id: 'a'.repeat(32), files: [clip] }, /./],
      [{ id: gone, files: [{ token: 'unknown' }] }, /isn’t there any more/],
    ] as const) {
      const outcome = await t.registry.call('recipes.saveTargets', app, params);
      assert.ok('error' in outcome);
      assert.match(outcome.error.message, message);
    }
  });
});
