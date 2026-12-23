import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { FileKind } from '../../../shared/fileKinds';
import {
  actionTitle,
  checkItemId,
  ITEM_ACTIONS,
  mayDeepLink,
} from '../../../shared/launcher/commands';
import {
  DEEP_LINK_KINDS,
  deepLinkFor,
  parseDeepLink,
} from '../../../shared/launcher/deepLink';
import { toolsForKinds } from '../../../shared/launcher/fileTools';
import {
  heldItem,
  heldOnlyDone,
  heldRecipeKey,
  heldRecipeOf,
  heldRowId,
  type HeldState,
  heldToolOf,
} from '../../../shared/launcher/held';
import { pinnable } from '../../../shared/launcher/pins';
import type { FormResult, FormView } from '../../../shared/launcher/views';
import type { RecipeTool, RecipeTools } from '../../../shared/recipes/check';
import {
  askedValues,
  askFields,
  asksAtRun,
  filesProblem,
  HELD_RECIPES,
  recipeFilesFrom,
  recipeIdOfItem,
  recipeItem,
  recipeItemId,
  recipesForFiles,
  takesAll,
} from '../../../shared/recipes/launcher';
import type {
  Recipe,
  RecipeSummary,
  Values,
} from '../../../shared/recipes/types';
import type { RecipeRunView } from '../../../shared/recipes/run';
import type { Options } from '../../../shared/tools';
import { LauncherDatabase } from '../../../src/launcher/database';
import type { KeySealer } from '../../../src/launcher/db';
import { EdgeTrayFile } from '../../../src/launcher/edgeTrayFile';
import { EdgeTray } from '../../../src/launcher/features/edgeTray';
import type { QuickChains } from '../../../src/launcher/features/quickrun';
import {
  RecipeRows,
  type RecipeRowsDeps,
} from '../../../src/launcher/features/recipes';
import { Held } from '../../../src/launcher/held';
import { RecipeStore } from '../../../src/recipes/store';
import { CLEARED_NOTE } from '../../../src/tools/outputFolder';
import { runs } from '../quickRunsFake';
import { realTools } from './tools';

const A = 'a'.repeat(32);
const B = 'b'.repeat(32);
const C = 'c'.repeat(32);
const D = 'd'.repeat(32);
const E = 'e'.repeat(32);

const compressOptions = {
  quality: {
    kind: 'select',
    label: 'Quality',
    options: ['Low', 'Medium', 'High', 'Lossless'],
    value: 'Medium',
    later: { Lossless: 'Comes later' },
  },
  keepAudio: { kind: 'toggle', label: 'Keep Audio', value: true },
  width: { kind: 'number', label: 'Width', value: 1280, unit: 'px' },
} as unknown as Options;

const resizeOptions = {
  width: { kind: 'number', label: 'Width', value: 800 },
  password: { kind: 'password', label: 'Password' },
} as unknown as Options;

const toolList: RecipeTool[] = [
  {
    id: 'compress-video',
    name: 'Compress Video',
    accepts: ['video'],
    options: compressOptions,
  },
  {
    id: 'resize-images',
    name: 'Resize Images',
    accepts: ['image'],
    options: resizeOptions,
  },
  {
    id: 'create-archive',
    name: 'Create Archive',
    accepts: ['file'],
    options: {},
  },
];
const tools: RecipeTools = (id) => toolList.find((tool) => tool.id === id);
const nameOf = (id: string) => tools(id)?.name;

const summary = (
  id: string,
  name: string,
  accepts: FileKind[],
  more: Partial<RecipeSummary> = {},
): RecipeSummary => ({
  id,
  name,
  accepts,
  tools: ['compress-video'],
  used: 0,
  updated: 0,
  problem: null,
  ...more,
});

const recipe = (more: Partial<Recipe> = {}): Recipe => ({
  v: 1,
  id: A,
  name: 'Video for Email',
  accepts: ['video'],
  steps: [{ toolId: 'compress-video', values: { quality: 'Low' } }],
  end: { save: 'settings' },
  ...more,
});

describe('recipes as launcher items', () => {
  test('an item id names a recipe by its random id, and nothing else', () => {
    assert.equal(recipeItemId(A), `recipe:${A}`);
    assert.equal(recipeIdOfItem(`recipe:${A}`), A);
    for (const bad of [
      'recipe:',
      `recipe:${A}x`,
      `recipe:${A.toUpperCase()}`,
      'recipe:../../etc/passwd',
      `tool:${A}`,
      `recipe:${A}/x`,
      42,
      null,
    ]) {
      assert.equal(recipeIdOfItem(bad), null, String(bad));
    }
  });

  test('its row: found by its tools’ names, dimmed with why it can’t run', () => {
    const item = recipeItem(
      summary(A, 'Pictures for the Web', ['image'], {
        tools: ['resize-images', 'compress-video', 'resize-images'],
      }),
      nameOf,
    );
    assert.equal(item.id, `recipe:${A}`);
    assert.equal(item.source, 'recipe');
    assert.equal(item.title, 'Pictures for the Web');
    assert.deepEqual(item.keywords, [
      'recipe',
      'Resize Images',
      'Compress Video',
    ]);
    assert.equal(
      item.description,
      'Resize Images, then Compress Video, then Resize Images',
    );
    assert.equal(item.dimmed, undefined);
    assert.equal(item.actions[0], 'run');
    const broken = recipeItem(
      summary(A, 'Old', ['video'], {
        problem: { step: 2, message: 'That tool isn’t here any more' },
      }),
      nameOf,
    );
    assert.equal(broken.dimmed, 'Step 2: That tool isn’t here any more');
  });

  test('it is checked, linked, pinned and named like any kept item', () => {
    const itemId = recipeItemId(A);
    const known = { has: (id: string) => id === itemId };
    assert.deepEqual(checkItemId(itemId, new Set(), known), {
      kind: 'recipe',
      itemId,
      id: A,
    });
    // One that isn't kept is no item at all.
    assert.equal(checkItemId(recipeItemId(B), new Set(), known), null);
    assert.equal(checkItemId(`recipe:${A}/x`, new Set(), known), null);
    assert.ok(DEEP_LINK_KINDS.includes('recipe'));
    assert.ok(mayDeepLink(itemId));
    assert.equal(parseDeepLink(deepLinkFor(itemId)), itemId);
    assert.ok(pinnable(itemId));
    assert.equal(pinnable('recipe:nope'), false);
    assert.equal(actionTitle('run', 'recipe'), 'Run Recipe');
    assert.ok(ITEM_ACTIONS.recipe.includes('set-hotkey'));
    assert.ok(ITEM_ACTIONS.recipe.includes('set-alias'));
  });
});

describe('recipes offered for files held', () => {
  const kept = [
    summary(A, 'Video for Email', ['video'], { used: 3 }),
    summary(B, 'Archive Anything', ['video', 'image', 'pdf', 'file']),
    summary(C, 'Pictures for the Web', ['image'], { used: 9 }),
    summary(D, 'Broken', ['video', 'image'], {
      problem: { step: 1, message: 'Gone' },
    }),
    summary(E, 'Also Videos', ['video'], { used: 3 }),
  ];
  const names = (found: readonly { name: string }[]) =>
    found.map(({ name }) => name);

  test('for mixed files, only those that take every file', () => {
    assert.deepEqual(names(recipesForFiles(kept, ['video', 'image'])), [
      'Archive Anything',
    ]);
    assert.deepEqual(names(recipesForFiles(kept, ['image', 'image'])), [
      'Pictures for the Web',
      'Archive Anything',
    ]);
    assert.deepEqual(recipesForFiles(kept, []), []);
    assert.equal(takesAll(['video'], ['video', 'audio']), false);
  });

  test('one that can’t run now is never offered', () => {
    assert.ok(!names(recipesForFiles(kept, ['video'])).includes('Broken'));
  });

  test('the order: what use has taught, then times run, then name', () => {
    assert.deepEqual(names(recipesForFiles(kept, ['video'])), [
      'Also Videos',
      'Video for Email',
      'Archive Anything',
    ]);
    const learnt = (id: string) => (id === B ? 5 : 0);
    assert.deepEqual(names(recipesForFiles(kept, ['video'], learnt)), [
      'Archive Anything',
      'Also Videos',
      'Video for Email',
    ]);
  });

  test('held: recipe rows come before the tools, past the first few only once typed', () => {
    let state: HeldState | null = null;
    const held = new Held({
      toolsFor: (kinds) =>
        toolsForKinds(
          kinds,
          [
            {
              id: 'compress-video',
              name: 'Compress Video',
              accepts: ['video'],
            },
          ],
          [],
          {},
          0,
        ),
      recipesFor: (kinds) =>
        recipesForFiles(kept, kinds).map((one, at) => ({
          id: one.id,
          name: one.name,
          detail: 'Compress Video',
          typed: at >= 2,
        })),
      push: (now) => (state = now),
      newId: () => 'h1',
    });
    held.hold(['/v/a.mov', '/v/b.mov'], 'drop');
    const rows = (state as HeldState | null)?.rows ?? [];
    assert.deepEqual(
      rows.slice(0, 4).map(({ id, recipe, typed }) => [id, recipe, typed]),
      [
        [heldRowId('h1', heldRecipeKey(E)), E, undefined],
        [heldRowId('h1', heldRecipeKey(A)), A, undefined],
        [heldRowId('h1', heldRecipeKey(B)), B, true],
        ['held:h1:compress-video', undefined, undefined],
      ],
    );
    const [first] = rows;
    assert.equal(first.title, 'Also Videos');
    assert.equal(first.section, 'now');
    assert.equal(first.does, 'run');
    // Its row in the list says it runs, as a tool's that runs does.
    assert.equal(heldItem(first).does, 'run');
    // A recipe's row is no tool's, and is only ever done.
    assert.equal(heldRecipeOf(first.id), E);
    assert.equal(heldToolOf(first.id), null);
    assert.ok(heldOnlyDone(first.id));
    assert.equal(heldRecipeOf('held:h1:compress-video'), null);
    assert.equal(heldRecipeOf('held:h1:recipe-nothex'), null);
    // Nothing is offered for a folder.
    held.hold(['/v/Folder'], 'drop', { folders: new Set(['/v/Folder']) });
    assert.ok(!(state as HeldState | null)?.rows.some(({ recipe }) => recipe));
  });
});

describe('where a recipe takes its files', () => {
  test('what is held, then Finder’s selection, then the person chooses', () => {
    assert.deepEqual(recipeFilesFrom(['/a.mov'], ['/b.mov']), {
      from: 'held',
      paths: ['/a.mov'],
    });
    assert.deepEqual(recipeFilesFrom([], ['/b.mov']), {
      from: 'finder',
      paths: ['/b.mov'],
    });
    // Finder's selection not allowed, refused, or empty.
    assert.deepEqual(recipeFilesFrom([], null), { from: 'choose' });
    assert.deepEqual(recipeFilesFrom([], []), { from: 'choose' });
  });

  test('a file it doesn’t take is named', () => {
    const one = recipe();
    assert.equal(
      filesProblem(one, [
        { name: 'a.mov', kind: 'video' },
        { name: 'b.png', kind: 'image' },
      ]),
      'Video for Email doesn’t take b.png',
    );
    assert.equal(filesProblem(one, [{ name: 'a.mov', kind: 'video' }]), null);
    assert.equal(filesProblem(one, []), 'Nothing to work on');
  });
});

describe('what a recipe asks at each run', () => {
  const asking = recipe({
    steps: [
      {
        toolId: 'compress-video',
        values: { quality: 'Low' },
        ask: ['quality', 'keepAudio', 'width'],
      },
      { toolId: 'resize-images', values: {}, ask: ['width', 'password'] },
    ],
  });

  test('its fields, as the recipe holds them, under each tool where two ask', () => {
    assert.equal(asksAtRun(asking), true);
    assert.equal(asksAtRun(recipe()), false);
    const fields = askFields(asking, tools);
    assert.deepEqual(
      fields.map((field) => [field.id, field.kind, field.label, field.hint]),
      [
        ['s0.quality', 'dropdown', 'Quality', 'Compress Video'],
        ['s0.keepAudio', 'checkbox', 'Keep Audio', 'Compress Video'],
        ['s0.width', 'text', 'Width', 'Compress Video'],
        ['s1.width', 'text', 'Width', 'Resize Images'],
      ],
    );
    const [quality, keep, width] = fields;
    assert.equal(quality.kind === 'dropdown' && quality.value, 'Low');
    // A choice not offered yet isn't offered here either.
    assert.deepEqual(
      quality.kind === 'dropdown' && quality.options.map(({ value }) => value),
      ['Low', 'Medium', 'High'],
    );
    assert.equal(keep.kind === 'checkbox' && keep.value, true);
    assert.equal(width.kind === 'text' && width.value, '1280');
    // One step asking: no tool's name under each.
    const one = askFields(
      recipe({
        steps: [{ toolId: 'compress-video', values: {}, ask: ['quality'] }],
      }),
      tools,
    );
    assert.equal(one[0].hint, undefined);
  });

  test('read back by step; a number must be one', () => {
    const read = askedValues(asking, tools, {
      's0.quality': 'High',
      's0.keepAudio': false,
      's0.width': ' 640 ',
      's1.width': '320',
    });
    assert.deepEqual(read, {
      ok: true,
      asked: [
        { quality: 'High', keepAudio: false, width: 640 },
        { width: 320 },
      ],
    });
    assert.deepEqual(
      askedValues(asking, tools, {
        's0.quality': 'High',
        's0.keepAudio': false,
        's0.width': 'wide',
        's1.width': '',
      }),
      {
        ok: false,
        errors: { 's0.width': 'Type a number', 's1.width': 'Type a number' },
      },
    );
  });
});

/** RecipeRows over fakes: what it started, pushed and let go of. */
function rowsWith(
  more: Partial<RecipeRowsDeps> & { kept?: RecipeSummary[] } = {},
) {
  const started: {
    recipe: Recipe;
    paths: readonly string[];
    asked?: readonly (Values | undefined)[];
    label: string;
  }[] = [];
  const forms: { view: FormView; submit: (values: never) => unknown }[] = [];
  const used: string[] = [];
  const noted: string[] = [];
  const spent: number[] = [];
  const chose: number[] = [];
  const asked = { finder: 0 };
  const kept = more.kept ?? [
    summary(A, 'Video for Email', ['video']),
    summary(B, 'Pictures for the Web', ['image'], { tools: ['resize-images'] }),
  ];
  const byId = new Map<string, Recipe>([
    [A, recipe()],
    [
      B,
      recipe({
        id: B,
        name: 'Pictures for the Web',
        accepts: ['image'],
        steps: [{ toolId: 'resize-images', values: {} }],
      }),
    ],
  ]);
  const rows = new RecipeRows({
    store: {
      list: async () => kept,
      runnable: async (id) => {
        const found = byId.get(id);
        if (!found) throw new Error('That recipe isn’t there any more');
        return found;
      },
      noteUsed: async (id) => {
        noted.push(id);
      },
    },
    tools,
    learnt: () => ({ frecency: {}, affinity: {} }),
    pins: () => ({ pinned: [], hidden: [] }),
    held: () => ({ paths: [], kinds: [] }),
    finderSelection: async () => {
      asked.finder += 1;
      return null;
    },
    choose: async () => {
      chose.push(1);
      return [];
    },
    kindsOf: async (paths) =>
      paths.map((file) =>
        file.endsWith('.mov')
          ? 'video'
          : file.endsWith('.png')
            ? 'image'
            : 'file',
      ),
    views: {
      pushForm: (view, submit) => {
        forms.push({ view, submit: submit as never });
        return { kind: 'push', viewId: `v${forms.length}`, view };
      },
    },
    start: (one, start) => {
      started.push({ recipe: one, ...start });
      return `card${started.length}`;
    },
    spent: () => spent.push(1),
    recordUse: (itemId) => used.push(itemId),
    now: () => 1_000,
    ...more,
  });
  return { rows, started, forms, used, noted, spent, chose, asked, byId };
}

describe('RecipeRows', () => {
  test('lists what the store keeps once read; searched by name and tool', async () => {
    const { rows } = rowsWith();
    assert.equal(rows.has(recipeItemId(A)), false);
    await rows.refresh();
    assert.equal(rows.has(recipeItemId(A)), true);
    assert.equal(rows.has(recipeItemId(C)), false);
    assert.equal(rows.titleOf(recipeItemId(B)), 'Pictures for the Web');
    assert.equal(rows.titleOf(`tool:${A}`), null);
    assert.deepEqual(
      rows.search('email').map(({ item }) => item.id),
      [recipeItemId(A)],
    );
    assert.deepEqual(
      rows.search('resize').map(({ item }) => item.id),
      [recipeItemId(B)],
    );
    // With nothing typed, none unless pinned.
    assert.deepEqual(rows.search(''), []);
  });

  test('pinned ones show with nothing typed; hidden ones nowhere', async () => {
    const { rows } = rowsWith({
      pins: () => ({ pinned: [recipeItemId(B)], hidden: [recipeItemId(A)] }),
    });
    await rows.refresh();
    assert.deepEqual(
      rows.search('').map(({ item, score }) => [item.id, score]),
      [[recipeItemId(B), 0]],
    );
    assert.deepEqual(rows.search('email'), []);
    assert.deepEqual(rows.forFiles(['video']), []);
  });

  test('recipes that can’t be read list nothing, and say so only in the log', async () => {
    const { rows } = rowsWith();
    await rows.refresh();
    const failing = rowsWith();
    (failing.rows as unknown as { deps: RecipeRowsDeps }).deps.store.list =
      async () => {
        throw new Error('locked');
      };
    const logged = console.error;
    console.error = () => {};
    try {
      await failing.rows.refresh();
    } finally {
      console.error = logged;
    }
    assert.equal(failing.rows.has(recipeItemId(A)), false);
    rows.forget();
    assert.equal(rows.has(recipeItemId(A)), false);
  });

  test('offered for held files: the first few, then the rest once typed', async () => {
    const kept = [1, 2, 3, 4].map((n) =>
      summary(String(n).repeat(32), `Recipe ${n}`, ['video'], { used: n }),
    );
    const { rows } = rowsWith({ kept });
    await rows.refresh();
    const offered = rows.forFiles(['video']);
    assert.deepEqual(
      offered.map(({ name, typed }) => [name, typed]),
      [
        ['Recipe 4', false],
        ['Recipe 3', false],
        ['Recipe 2', false],
        ['Recipe 1', true],
      ],
    );
    assert.equal(HELD_RECIPES, 3);
    assert.equal(offered[0].detail, 'Compress Video');
  });

  test('↵ with files held runs on them, lets them go, and learns its use', async () => {
    const { rows, started, used, noted, spent, asked } = rowsWith({
      held: () => ({
        paths: ['/v/a.mov', '/v/b.mov'],
        kinds: ['video', 'video'],
      }),
    });
    await rows.refresh();
    const result = await rows.run({ itemId: recipeItemId(A) });
    assert.deepEqual(result, { kind: 'done', hide: false, job: 'card1' });
    assert.deepEqual(started[0].paths, ['/v/a.mov', '/v/b.mov']);
    assert.equal(started[0].label, '2 videos');
    assert.equal(started[0].asked, undefined);
    // Finder isn't asked while files are held.
    assert.equal(asked.finder, 0);
    assert.deepEqual(spent, [1]);
    assert.deepEqual(used, [recipeItemId(A)]);
    assert.deepEqual(noted, [A]);
  });

  test('with nothing held: Finder’s selection, never letting anything go', async () => {
    const { rows, started, spent, chose } = rowsWith({
      finderSelection: async () => ['/Users/me/clip.mov'],
    });
    await rows.refresh();
    await rows.run({ itemId: recipeItemId(A) });
    assert.deepEqual(started[0].paths, ['/Users/me/clip.mov']);
    assert.deepEqual(spent, []);
    assert.deepEqual(chose, []);
  });

  test('with nothing held or selected, it asks; choosing nothing does nothing', async () => {
    const { rows, started, chose } = rowsWith();
    await rows.refresh();
    assert.deepEqual(await rows.run({ itemId: recipeItemId(A) }), {
      kind: 'done',
      hide: false,
    });
    assert.deepEqual(chose, [1]);
    assert.deepEqual(started, []);
    const chosen = rowsWith({ choose: async () => ['/Movies/x.mov'] });
    await chosen.rows.refresh();
    await chosen.rows.run({ itemId: recipeItemId(A) });
    assert.deepEqual(chosen.started[0].paths, ['/Movies/x.mov']);
  });

  test('a link or hotkey names only the recipe: never files of its own', async () => {
    const { rows, started } = rowsWith({
      finderSelection: async () => ['/Users/me/selected.mov'],
    });
    await rows.refresh();
    // Whatever else a run request carries, only its item is read.
    await rows.run({
      itemId: recipeItemId(A),
      paths: ['/etc/passwd'],
      args: { file: '/etc/passwd' },
    } as never);
    assert.deepEqual(started[0].paths, ['/Users/me/selected.mov']);
  });

  test('files it doesn’t take are refused by name, and nothing starts', async () => {
    const { rows, started, spent } = rowsWith({
      held: () => ({
        paths: ['/v/a.mov', '/p/b.png'],
        kinds: ['video', 'image'],
      }),
    });
    await rows.refresh();
    assert.deepEqual(await rows.run({ itemId: recipeItemId(A) }), {
      kind: 'done',
      hide: false,
      toast: 'Video for Email doesn’t take b.png',
    });
    assert.deepEqual(started, []);
    assert.deepEqual(spent, []);
  });

  test('a recipe gone, or not sound now, is refused', async () => {
    const { rows, byId } = rowsWith({
      held: () => ({ paths: ['/v/a.mov'], kinds: ['video'] }),
    });
    await assert.rejects(
      rows.run({ itemId: recipeItemId(A) }),
      /isn’t there any more/,
    );
    await rows.refresh();
    byId.delete(A);
    await assert.rejects(
      rows.run({ itemId: recipeItemId(A) }),
      /isn’t there any more/,
    );
    await assert.rejects(
      rows.runFiles(C, ['/v/a.mov'], ['video'], true),
      /isn’t there any more/,
    );
  });

  test('what it asks is filled in first; a wrong number is said by field', async () => {
    const { rows, started, forms, byId, spent } = rowsWith({
      held: () => ({ paths: ['/v/a.mov'], kinds: ['video'] }),
    });
    byId.set(
      A,
      recipe({
        steps: [
          { toolId: 'compress-video', values: {}, ask: ['quality', 'width'] },
        ],
      }),
    );
    await rows.refresh();
    const pushed = await rows.run({ itemId: recipeItemId(A) });
    assert.equal(pushed.kind, 'push');
    assert.equal(forms[0].view.title, 'Video for Email');
    assert.equal(forms[0].view.submit, 'Run Recipe');
    assert.equal(started.length, 0);
    // Nothing is let go of until it runs.
    assert.deepEqual(spent, []);
    const submit = forms[0].submit as unknown as (
      values: Record<string, string | boolean>,
    ) => FormResult;
    assert.deepEqual(submit({ 's0.quality': 'High', 's0.width': 'big' }), {
      kind: 'errors',
      errors: { 's0.width': 'Type a number' },
    });
    assert.equal(started.length, 0);
    assert.deepEqual(submit({ 's0.quality': 'High', 's0.width': '720' }), {
      kind: 'done',
      hide: false,
      job: 'card1',
    });
    assert.deepEqual(started[0].asked, [{ quality: 'High', width: 720 }]);
    assert.deepEqual(spent, [1]);
  });

  test('deleted while its form is open, it runs no more', async () => {
    const kept = [summary(A, 'Video for Email', ['video'])];
    const { rows, started, forms, byId } = rowsWith({
      kept,
      held: () => ({ paths: ['/v/a.mov'], kinds: ['video'] }),
    });
    byId.set(
      A,
      recipe({
        steps: [{ toolId: 'compress-video', values: {}, ask: ['quality'] }],
      }),
    );
    await rows.refresh();
    await rows.run({ itemId: recipeItemId(A) });
    kept.length = 0;
    await rows.refresh();
    const submit = forms[0].submit as unknown as (
      values: Record<string, string | boolean>,
    ) => FormResult;
    assert.throws(() => submit({ 's0.quality': 'High' }), /isn’t there/);
    assert.equal(started.length, 0);
  });

  test('what was learnt of a deleted recipe goes with it, but not on a failed read', async () => {
    const kept = [
      summary(A, 'Video for Email', ['video']),
      summary(B, 'Pictures', ['image']),
    ];
    const forgot: string[] = [];
    let fail = false;
    const { rows } = rowsWith({
      kept,
      forget: (itemId) => forgot.push(itemId),
    });
    (rows as unknown as { deps: RecipeRowsDeps }).deps.store.list =
      async () => {
        if (fail) throw new Error('locked');
        return [...kept];
      };
    await rows.refresh();
    kept.splice(0, 1);
    await rows.refresh();
    assert.deepEqual(forgot, [recipeItemId(A)]);
    fail = true;
    const logged = console.error;
    console.error = () => {};
    try {
      await rows.refresh();
    } finally {
      console.error = logged;
    }
    assert.deepEqual(forgot, [recipeItemId(A)]);
  });
});

describe('a recipe’s run, as a launcher card', () => {
  test('one card for the run; Cancel reaches the runner', () => {
    const events = new EventEmitter();
    const begun: {
      recipe: Recipe;
      paths: readonly string[];
      recipeId?: string;
      asked?: readonly (Values | undefined)[];
    }[] = [];
    const cancelled: string[] = [];
    const chains: QuickChains = {
      start: (one, { paths, recipeId, asked }) => {
        begun.push({ recipe: one, paths, recipeId, asked });
        return 'run1';
      },
      cancel: (id) => cancelled.push(id),
      on: (event, listener) => events.on(event, listener),
    };
    const { quick } = runs({ chains });
    const card = quick.startRecipe(recipe(), {
      paths: ['/v/a.mov'],
      asked: [{ quality: 'High' }],
      label: 'a.mov',
    });
    assert.equal(begun[0].recipeId, A);
    assert.deepEqual(begun[0].paths, ['/v/a.mov']);
    assert.deepEqual(begun[0].asked, [{ quality: 'High' }]);
    // Named by the recipe, not "Working on".
    assert.equal(quick.job(card)?.title, 'Video for Email on a.mov');
    assert.equal(quick.list().length, 1);
    quick.act(card, 'cancel');
    assert.deepEqual(cancelled, ['run1']);
    // Without a runner, nothing starts.
    const none = runs({});
    assert.throws(
      () => none.quick.startRecipe(recipe(), { paths: ['/v/a.mov'] }),
      /can’t be run now/,
    );
  });
});

describe('what a recipe does with its results, run from the launcher', () => {
  const view = (change: Partial<RecipeRunView>): RecipeRunView => ({
    id: 'run1',
    recipeId: A,
    name: 'Video for Email',
    state: 'done',
    step: 1,
    steps: 1,
    progress: 100,
    files: 1,
    results: ['/v/a small.mov'],
    failed: [],
    then: ['copy', 'tray'],
    startedAt: 0,
    ...change,
  });
  /** What was delivered once a run begun here said these. */
  const delivered = (...said: RecipeRunView[]) => {
    const events = new EventEmitter();
    const chains: QuickChains = {
      start: () => 'run1',
      cancel: () => {},
      on: (event, listener) => events.on(event, listener),
    };
    const given: [readonly string[], readonly string[]][] = [];
    const { quick } = runs({
      chains,
      deliver: (then, files) => given.push([then, files]),
    });
    quick.startRecipe(recipe(), { paths: ['/v/a.mov'] });
    for (const one of said) events.emit('run-updated', one);
    return given;
  };

  test('once, as it ends', () => {
    assert.deepEqual(
      delivered(view({ state: 'running', results: [] }), view({})),
      [[['copy', 'tray'], ['/v/a small.mov']]],
    );
  });

  test('what a step is doing is said under how far the run is, while it does it', () => {
    const events = new EventEmitter();
    const chains: QuickChains = {
      start: () => 'run1',
      cancel: () => {},
      on: (event, listener) => events.on(event, listener),
    };
    const ready =
      'Getting text recognition ready… This takes longer the first time.';
    const going = (change: Partial<RecipeRunView>) =>
      events.emit(
        'run-updated',
        view({ state: 'running', results: [], ...change }),
      );
    for (const paths of [['/v/a.mov'], ['/v/a.mov', '/v/b.mov']]) {
      const { quick } = runs({ chains });
      const card = quick.startRecipe(recipe(), { paths });
      const says = () => quick.job(card)?.detail;
      going({ progress: 0, doing: ready });
      assert.equal(says(), `0%\n${ready}`);
      going({ progress: 40 });
      assert.equal(says(), '40%');
      // It may get ready again half-way.
      going({ progress: 40, doing: ready });
      assert.equal(says(), `40%\n${ready}`);
      // Ended, its card says only how it went.
      events.emit('run-updated', view({}));
      assert.equal(says(), 'Saved as a small.mov.');
      events.removeAllListeners();
    }
  });

  test('why its results went to the save folder, said once on its card', () => {
    const events = new EventEmitter();
    const chains: QuickChains = {
      start: () => 'run1',
      cancel: () => {},
      on: (event, listener) => events.on(event, listener),
    };
    const { quick } = runs({ chains });
    const card = quick.startRecipe(recipe(), {
      paths: ['/v/a.mov'],
      label: 'a.mov',
    });
    const said = view({ results: ['/s/a small.mov'], note: CLEARED_NOTE });
    events.emit('run-updated', { ...said, state: 'running', results: [] });
    events.emit('run-updated', said);
    events.emit('run-updated', said);
    assert.equal(
      quick.job(card)?.detail,
      'Saved as a small.mov in the Download Folder, so it isn’t deleted with the original.',
    );
    // Ended, it is still named by the recipe, as its row in Just Finished
    // is.
    assert.equal(quick.job(card)?.title, 'Video for Email on a.mov');
  });

  test('named by the recipe for several files, and when it fails', () => {
    const events = new EventEmitter();
    const chains: QuickChains = {
      start: () => 'run1',
      cancel: () => {},
      on: (event, listener) => events.on(event, listener),
    };
    const { quick } = runs({ chains });
    const card = quick.startRecipe(recipe({ name: 'Pictures for the Web' }), {
      paths: ['/v/a.png', '/v/b.png'],
    });
    assert.equal(quick.job(card)?.title, 'Pictures for the Web on 2 files');
    events.emit(
      'run-updated',
      view({
        name: 'Pictures for the Web',
        state: 'failed',
        files: 2,
        results: [],
        failed: [{ file: 'a.png', step: 1, error: 'Not a picture.' }],
      }),
    );
    assert.equal(quick.job(card)?.title, 'Pictures for the Web failed');
  });

  test('where its results went is said before what failed', () => {
    const events = new EventEmitter();
    const chains: QuickChains = {
      start: () => 'run1',
      cancel: () => {},
      on: (event, listener) => events.on(event, listener),
    };
    const { quick } = runs({ chains });
    const card = quick.startRecipe(recipe(), {
      paths: ['/v/a.mov', '/v/b.mov'],
      label: '2 files',
    });
    events.emit(
      'run-updated',
      view({
        files: 2,
        results: ['/s/a small.mov'],
        failed: [{ file: 'b.mov', step: 1, error: 'Not a video.' }],
        note: CLEARED_NOTE,
      }),
    );
    assert.equal(
      quick.job(card)?.detail,
      'Saved as a small.mov in the Download Folder, so it isn’t deleted with the original. 1 file failed. b.mov: Not a video.',
    );
  });

  test('not when stopped, nothing was saved, nothing is asked, or another face’s', () => {
    assert.deepEqual(delivered(view({ state: 'cancelled' })), []);
    assert.deepEqual(delivered(view({ state: 'failed', results: [] })), []);
    assert.deepEqual(delivered(view({ then: [] })), []);
    assert.deepEqual(delivered(view({ id: 'run2' })), []);
  });
});

describe('recipes in the Top-Edge Tray', () => {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'tray-recipe-')));
  after(() => rmSync(root, { recursive: true, force: true }));
  const sealer: KeySealer = {
    encrypt: async (text) => Buffer.from(text).reverse(),
    decrypt: async (data) => Buffer.from(data).reverse().toString(),
  };

  function tray(
    runRecipe?: (id: string, paths: string[]) => Promise<never | object>,
  ) {
    const dir = mkdtempSync(path.join(root, 't-'));
    const database = new LauncherDatabase({ dir, sealer });
    let ids = 0;
    return {
      dir,
      tray: new EdgeTray({
        file: new EdgeTrayFile({ dir, database }),
        native: () => null,
        publish: () => {},
        hold: async () => {},
        ...(runRecipe && { runRecipe: runRecipe as never }),
        views: { push: (view) => ({ kind: 'push', viewId: 'v', view }) },
        newId: () => `id${(ids += 1)}`,
      }),
    };
  }

  test('runs a recipe on the tray’s files, not its folders, and shows its card', async () => {
    const ran: [string, string[]][] = [];
    const { tray: one, dir } = tray(async (id, paths) => {
      ran.push([id, paths]);
      return { kind: 'done', hide: false, job: 'card1' };
    });
    const file = path.join(dir, 'clip.mov');
    writeFileSync(file, 'x');
    const folder = path.join(dir, 'Folder');
    mkdirSync(folder);
    await one.add([file, folder]);
    const acted = await one.act('recipe', undefined, A);
    assert.deepEqual(ran, [[A, [file]]]);
    assert.deepEqual(acted.effects, [{ kind: 'show' }]);
  });

  test('what it asks shows as the launcher’s form; a refusal is said', async () => {
    const view: FormView = {
      type: 'form',
      title: 'Video for Email',
      fields: [],
      submit: 'Run Recipe',
    };
    let answer: object = { kind: 'push', viewId: 'f1', view };
    const { tray: one, dir } = tray(async () => answer);
    const file = path.join(dir, 'clip.mov');
    writeFileSync(file, 'x');
    await one.add([file]);
    assert.deepEqual((await one.act('recipe', undefined, A)).effects, [
      { kind: 'pushView', viewId: 'f1', view },
    ]);
    answer = {
      kind: 'done',
      hide: false,
      toast: 'Video for Email doesn’t take x',
    };
    await assert.rejects(one.act('recipe', undefined, A), /doesn’t take x/);
  });

  test('a recipe is named only to run one, only by its id, and only where recipes run', async () => {
    const { tray: one, dir } = tray(async () => ({
      kind: 'done',
      hide: false,
    }));
    const file = path.join(dir, 'clip.mov');
    writeFileSync(file, 'x');
    await one.add([file]);
    assert.throws(() => one.act('recipe', undefined), /Not something/);
    assert.throws(() => one.act('open', undefined, A), /Not something/);
    assert.throws(
      () => one.act('recipe', undefined, '../../x'),
      /isn’t there any more/,
    );
    const without = tray();
    assert.throws(
      () => without.tray.act('recipe', undefined, A),
      /isn’t there any more/,
    );
  });
});

describe('the launcher hears of every change to the recipes kept', () => {
  test('kept, run, deleted, restored and erased: each is told', async () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'recipe-told-')));
    after(() => rmSync(root, { recursive: true, force: true }));
    const sealer: KeySealer = {
      encrypt: async (text) => Buffer.from(text).reverse(),
      decrypt: async (data) => Buffer.from(data).reverse().toString(),
    };
    const database = new LauncherDatabase({ dir: root, sealer });
    const store = new RecipeStore({ database, tools: realTools });
    let told = 0;
    const stop = store.onChange(() => {
      told += 1;
    });
    // A listener that throws stops no other, nor the change.
    store.onChange(() => {
      throw new Error('boom');
    });
    const logged = console.error;
    console.error = () => {};
    try {
      const kept = await store.save({
        v: 1,
        name: 'Quiet',
        steps: [{ toolId: 'mute-video', values: {} }],
        end: { save: 'settings' },
      });
      assert.equal(told, 1);
      await store.noteUsed(kept.id);
      assert.equal(told, 2);
      const { rows } = rowsWith({ store });
      await rows.refresh();
      assert.equal(rows.titleOf(recipeItemId(kept.id)), 'Quiet');
      await store.remove(kept.id);
      assert.equal(told, 3);
      await rows.refresh();
      assert.equal(rows.has(recipeItemId(kept.id)), false);
      // Restoring what is there already, unchanged, changes nothing.
      await store.restore([kept], 'keep');
      assert.equal(told, 4);
      await store.restore([kept], 'keep');
      assert.equal(told, 4);
      await database.erase();
      assert.equal(told, 5);
      stop();
      await store.save({ ...kept, id: undefined });
      assert.equal(told, 5);
    } finally {
      console.error = logged;
    }
  });
});
