// SPDX-License-Identifier: GPL-3.0-or-later
// Whether a recipe is sound: every refusal the contract names, each saying
// which step and why, and what a sound one is kept as.
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  checkRecipe,
  importRecipe,
  isRecipeFolder,
  readRecipe,
  recipeFile,
} from '../../../shared/recipes/check';
import { recipeUseOf, recipeUses } from '../../../shared/recipes/tools';
import {
  MAX_STEPS,
  type Recipe,
  type RecipeStep,
} from '../../../shared/recipes/types';
import { realTools, toolsWithout } from './tools';

const ID = 'a'.repeat(32);

/** A recipe as a page would send it. */
const recipe = (
  steps: RecipeStep[],
  more: Partial<Recipe> & Record<string, unknown> = {},
): Recipe => ({
  v: 1,
  id: ID,
  name: 'Phone videos',
  accepts: [],
  steps,
  end: { save: 'settings' },
  ...more,
});

/** Read and checked, as the store does. */
function check(raw: unknown, tools = realTools) {
  const read = readRecipe(raw);
  return read.ok ? checkRecipe(read.recipe, tools) : read;
}

/** The problem a recipe is refused with. */
function refusal(raw: unknown, tools = realTools) {
  const checked = check(raw, tools);
  assert.equal(checked.ok, false, JSON.stringify(checked));
  return (checked as Extract<typeof checked, { ok: false }>).problem;
}

describe('a sound recipe', () => {
  test('is kept with only the values it sets, as its options hold them', () => {
    const checked = check(
      recipe([
        { toolId: 'mute-video', values: {} },
        { toolId: 'compress-video', values: { quality: 60 } },
      ]),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.recipe.steps, [
      { toolId: 'mute-video', values: {} },
      { toolId: 'compress-video', values: { quality: 60 } },
    ]);
  });

  test('what it accepts comes from its first step, never from the caller', () => {
    const checked = check(
      recipe([{ toolId: 'compress-pdf', values: {} }], {
        accepts: ['video', 'image'],
      }),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.recipe.accepts, ['pdf']);
  });

  test('a join in the middle, and a step that makes many from one', () => {
    const checked = check(
      recipe([
        { toolId: 'compress-images', values: {} },
        { toolId: 'images-to-pdf', values: {} },
        { toolId: 'split-pdf', values: {} },
        { toolId: 'pdf-to-images', values: { format: 'PNG' } },
      ]),
    );
    assert.ok(checked.ok, JSON.stringify(checked));
  });

  test('text made by one step is read by the next that reads documents', () => {
    const checked = check(
      recipe([
        { toolId: 'transcribe', values: {} },
        { toolId: 'summarize', values: { length: 'Short' } },
      ]),
    );
    assert.ok(checked.ok, JSON.stringify(checked));
    assert.deepEqual(checked.recipe.accepts, ['audio', 'video']);
  });

  test('an archive takes whatever it is given', () => {
    const checked = check(
      recipe([
        { toolId: 'compress-pdf', values: {} },
        { toolId: 'create-archive', values: { format: 'ZIP' } },
      ]),
    );
    assert.ok(checked.ok, JSON.stringify(checked));
  });

  test('options asked at each run are kept once each', () => {
    const checked = check(
      recipe([
        {
          toolId: 'convert-video',
          values: {},
          ask: ['format', 'format'],
        },
      ]),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.recipe.steps[0].ask, ['format']);
  });

  test('a value asked at a run is checked with the rest', () => {
    const read = readRecipe(
      recipe([{ toolId: 'convert-video', values: {}, ask: ['format'] }]),
    );
    assert.ok(read.ok);
    assert.ok(checkRecipe(read.recipe, realTools, [{ format: 'MKV' }]).ok);
    const bad = checkRecipe(read.recipe, realTools, [{ format: 'XYZ' }]);
    assert.equal(bad.ok, false);
  });

  test('a folder, a name for the results and what is done after', () => {
    const checked = check(
      recipe([{ toolId: 'compress-pdf', values: {} }], {
        end: {
          save: { folder: '/Users/me/Projects' },
          name: 'Invoice',
          // oxlint-disable-next-line unicorn/no-thenable
          then: ['reveal', 'copy', 'reveal'],
        },
      }),
    );
    assert.ok(checked.ok);
    assert.deepEqual(checked.recipe.end, {
      save: { folder: '/Users/me/Projects' },
      name: 'Invoice',
      // oxlint-disable-next-line unicorn/no-thenable
      then: ['reveal', 'copy'],
    });
  });
});

describe('what is refused when it is saved', () => {
  test('anything that isn’t a recipe', () => {
    for (const value of [null, 'text', [], {}, { v: '1' }, { v: 0 }]) {
      assert.deepEqual(refusal(value), {
        step: null,
        message: 'That isn’t a recipe',
      });
    }
  });

  test('one from a newer version says so', () => {
    const problem = refusal({ ...recipe([]), v: 2 });
    assert.equal(problem.step, null);
    assert.match(problem.message, /newer version of Offlane/);
  });

  test('no name, a name too long, or one with control characters', () => {
    const steps = [{ toolId: 'compress-pdf', values: {} }];
    for (const name of ['', '   ', 'x'.repeat(81), 'a\u0007b', 5]) {
      assert.equal(
        refusal(recipe(steps, { name: name as string })).message,
        'Give the recipe a name',
      );
    }
  });

  test('an id that isn’t one, and an icon that isn’t a name', () => {
    const steps = [{ toolId: 'compress-pdf', values: {} }];
    assert.equal(refusal(recipe(steps, { id: '../x' })).step, null);
    assert.equal(refusal(recipe(steps, { icon: '<svg>' })).step, null);
  });

  test('no steps, and more than the most', () => {
    assert.equal(refusal(recipe([])).message, 'Add a step');
    const many = Array.from({ length: MAX_STEPS + 1 }, () => ({
      toolId: 'compress-pdf',
      values: {},
    }));
    assert.match(refusal(recipe(many)).message, /12 steps at most/);
  });

  test('a step of the wrong shape names its step', () => {
    for (const step of [
      null,
      { toolId: 5, values: {} },
      { toolId: 'compress-pdf' },
      { toolId: 'compress-pdf', values: { quality: { a: 1 } } },
      { toolId: 'compress-pdf', values: {}, ask: 'quality' },
    ]) {
      const problem = refusal(
        recipe([
          { toolId: 'compress-pdf', values: {} },
          step as unknown as RecipeStep,
        ]),
      );
      assert.equal(problem.step, 2);
    }
  });

  test('a tool that was removed, or renamed, says which step', () => {
    const problem = refusal(
      recipe([
        { toolId: 'mute-video', values: {} },
        { toolId: 'compress-video', values: {} },
      ]),
      toolsWithout('compress-video'),
    );
    assert.deepEqual(problem, {
      step: 2,
      message: 'Step 2 uses a tool that isn’t in this version of Offlane',
    });
    assert.equal(
      refusal(recipe([{ toolId: 'compress-movie', values: {} }])).step,
      1,
    );
  });

  test('tools that need a person at their page, a password or a link', () => {
    for (const toolId of [
      'sign-pdf',
      'redact-pdf',
      'crop-pdf',
      'crop-video',
      'organize-pdf',
      'add-password',
      'remove-password',
      'record-audio',
      'batch-rename',
      'extract-archive',
    ]) {
      const problem = refusal(
        recipe([
          { toolId: 'compress-pdf', values: {} },
          { toolId, values: {} },
        ]),
      );
      assert.equal(problem.step, 2, toolId);
      assert.match(problem.message, /can’t be in a recipe/, toolId);
    }
  });

  test('a step that can’t take what the one before makes', () => {
    assert.deepEqual(
      refusal(
        recipe([
          { toolId: 'compress-pdf', values: {} },
          { toolId: 'compress-video', values: {} },
        ]),
      ),
      {
        step: 2,
        message: 'Step 2, Compress Video, can’t take the PDFs step 1 makes',
      },
    );
    // A picture made of a video isn't a video any more.
    assert.equal(
      refusal(
        recipe([
          { toolId: 'video-to-gif', values: {} },
          { toolId: 'mute-video', values: {} },
        ]),
      ).step,
      2,
    );
    // An archive is no document.
    assert.equal(
      refusal(
        recipe([
          { toolId: 'compress-pdf', values: {} },
          { toolId: 'create-archive', values: {} },
          { toolId: 'summarize', values: {} },
        ]),
      ).step,
      3,
    );
  });

  test('a setting the tool doesn’t have', () => {
    assert.deepEqual(
      refusal(recipe([{ toolId: 'compress-video', values: { speed: 2 } }])),
      {
        step: 1,
        message: 'Step 1 has a setting Compress Video no longer has',
      },
    );
  });

  test('a value its option doesn’t offer, as after a new version', () => {
    assert.deepEqual(
      refusal(recipe([{ toolId: 'convert-video', values: { format: 'FLV' } }])),
      {
        step: 1,
        message: 'Step 1: Convert Video no longer offers that Format',
      },
    );
    // A value of the wrong type is no value of its option.
    assert.equal(
      refusal(recipe([{ toolId: 'compress-video', values: { quality: '60' } }]))
        .step,
      1,
    );
  });

  test('a password, ever', () => {
    assert.deepEqual(
      refusal(
        recipe([{ toolId: 'compress-pdf', values: { password: 'hunter2' } }]),
      ),
      {
        step: 1,
        message: 'Step 1 holds a password. A recipe never keeps one.',
      },
    );
  });

  test('what only a page sets: pages drawn, boxes, tracks, files', () => {
    for (const [toolId, values] of [
      ['merge-pdfs', { plan: '[]' }],
      ['extract-audio', { tracks: '0,1' }],
    ] as const) {
      assert.match(
        refusal(recipe([{ toolId, values }])).message,
        /only .* own page can/,
      );
    }
    // A file it would need, as chosen, is only given on its page.
    assert.match(
      refusal(recipe([{ toolId: 'replace-audio', values: {} }])).message,
      /needs a file chosen on its own page/,
    );
    assert.match(
      refusal(
        recipe([
          { toolId: 'burn-in-subtitles', values: { subtitles: 'From File' } },
        ]),
      ).message,
      /needs a file chosen on its own page/,
    );
    assert.ok(
      check(
        recipe([
          { toolId: 'burn-in-subtitles', values: { subtitles: 'Transcribe' } },
        ]),
      ).ok,
    );
  });

  test('asking for what doesn’t exist, or what only a page can give', () => {
    assert.equal(
      refusal(
        recipe([{ toolId: 'compress-video', values: {}, ask: ['speed'] }]),
      ).message,
      'Step 1 asks for a setting Compress Video no longer has',
    );
    assert.match(
      refusal(
        recipe([{ toolId: 'compress-pdf', values: {}, ask: ['password'] }]),
      ).message,
      /only Compress PDF’s own page can/,
    );
  });

  test('an end that isn’t one', () => {
    const steps = [{ toolId: 'compress-pdf', values: {} }];
    for (const end of [
      undefined,
      {},
      { save: 'desktop' },
      { save: { folder: 'Projects' } },
      { save: { folder: '/Users/me/../../etc' } },
      { save: 'settings', name: 'a/b' },
      { save: 'settings', name: '.hidden' },
      // oxlint-disable-next-line unicorn/no-thenable
      { save: 'settings', then: ['delete'] },
    ]) {
      assert.equal(
        refusal(recipe(steps, { end: end as Recipe['end'] })).step,
        null,
        JSON.stringify(end),
      );
    }
  });
});

describe('a folder a recipe saves in', () => {
  test('a whole path, with nothing that climbs out of it', () => {
    assert.ok(isRecipeFolder('/Users/me/Out'));
    for (const folder of [
      '',
      '/',
      'Out',
      '~/Out',
      '/Users/me/./Out',
      '/a/../b',
      '/a\0b',
      `/${'a'.repeat(1100)}`,
    ]) {
      assert.equal(isRecipeFolder(folder), false, folder);
    }
  });
});

describe('a recipe from a file', () => {
  const sent = recipe([{ toolId: 'compress-pdf', values: {} }], {
    // oxlint-disable-next-line unicorn/no-thenable
    end: { save: { folder: '/etc/cron.d' }, then: ['reveal'] },
  });

  test('is checked, given a new id, and its folder is dropped', () => {
    const imported = importRecipe(recipeFile(sent), realTools, 'b'.repeat(32));
    assert.ok(imported.ok);
    assert.equal(imported.dropped, true);
    assert.equal(imported.recipe.id, 'b'.repeat(32));
    assert.deepEqual(imported.recipe.end, {
      save: 'settings',
      // oxlint-disable-next-line unicorn/no-thenable
      then: ['reveal'],
    });
  });

  test('one inside the home folder is dropped too: a file never chooses', () => {
    const imported = importRecipe(
      { ...sent, end: { save: { folder: '/Users/me/Desktop' } } },
      realTools,
      '',
    );
    assert.ok(imported.ok);
    assert.equal(imported.dropped, true);
    assert.equal(imported.recipe.end.save, 'settings');
  });

  test('one that isn’t sound is refused as any other', () => {
    const imported = importRecipe(
      { ...sent, steps: [{ toolId: 'sign-pdf', values: {} }] },
      realTools,
      '',
    );
    assert.equal(imported.ok, false);
  });

  test('its file never holds its id', () => {
    assert.equal('id' in recipeFile(sent), false);
  });
});

describe('every tool', () => {
  test('is classed for recipes, so none joins them by accident', () => {
    const root = path.resolve(__dirname, '../../../tools');
    const ids = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'bench')
      .flatMap((group) =>
        readdirSync(path.join(root, group.name), { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name),
      );
    assert.ok(ids.length > 40);
    for (const id of ids) {
      assert.ok(Object.hasOwn(recipeUses, id), `${id} isn’t classed`);
    }
    for (const id of Object.keys(recipeUses)) {
      assert.ok(ids.includes(id), `${id} isn’t a tool`);
    }
  });

  test('an id that isn’t a tool can’t be one', () => {
    assert.ok('refused' in recipeUseOf('constructor'));
    assert.ok('refused' in recipeUseOf('nothing'));
  });
});
