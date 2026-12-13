// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  appRecipeOf,
  appRunEnd,
  appRunOf,
  refusedStep,
} from '../../../shared/recipes/forApps';
import type { RecipeRunView } from '../../../shared/recipes/run';
import type { Recipe } from '../../../shared/recipes/types';

const recipe: Recipe = {
  v: 1,
  id: 'c'.repeat(32),
  name: 'Web Pictures',
  accepts: ['image'],
  steps: [
    { toolId: 'resize-images', values: { width: 1200 }, ask: ['width'] },
    { toolId: 'compress-images', values: { quality: 70 } },
    { toolId: 'remove-metadata', values: {} },
  ],
  // oxlint-disable-next-line unicorn/no-thenable
  end: { save: { folder: '/Users/someone/Web' }, name: 'Web', then: ['copy'] },
};

describe('recipes as an AI app sees them', () => {
  test('a recipe is shown without its values or its folder', () => {
    const shown = appRecipeOf(recipe, null);
    assert.deepEqual(shown, {
      id: recipe.id,
      name: 'Web Pictures',
      accepts: ['image'],
      steps: [
        { tool: 'resize-images', ask: ['width'] },
        { tool: 'compress-images', ask: [] },
        { tool: 'remove-metadata', ask: [] },
      ],
    });
    assert.ok(!JSON.stringify(shown).includes('/Users'));
  });

  test('one that no longer fits says why', () => {
    assert.equal(
      appRecipeOf(recipe, { step: 2, message: 'Step 2 has changed' })
        .unavailable,
      'Step 2 has changed',
    );
  });

  test('the first step refused refuses it, naming the step', () => {
    const seen: number[] = [];
    const problem = refusedStep(recipe, (step, at) => {
      seen.push(at);
      return step.toolId === 'compress-images' ? 'Not allowed.' : null;
    });
    assert.deepEqual(problem, { step: 2, message: 'Step 2: Not allowed.' });
    assert.deepEqual(seen, [0, 1], 'stops at the first');
    assert.equal(
      refusedStep(recipe, () => null),
      null,
    );
  });

  test('its run saves in its own folder, with nothing done on the screen', () => {
    assert.deepEqual(appRunEnd(recipe.end, '/save/Offlane/Claude'), {
      save: { folder: '/save/Offlane/Claude' },
      name: 'Web',
    });
    // oxlint-disable-next-line unicorn/no-thenable
    assert.deepEqual(appRunEnd({ save: 'beside', then: ['reveal'] }, '/own'), {
      save: { folder: '/own' },
    });
  });

  test('it is told of its run without what the person chose to do with it', () => {
    const view: RecipeRunView = {
      id: '11111111-2222-3333-4444-555555555555',
      recipeId: recipe.id,
      name: 'Web Pictures',
      state: 'done',
      progress: 100,
      step: 3,
      steps: 3,
      files: 2,
      results: ['/own/Web 1.jpg', '/own/Web 2.jpg'],
      failed: [{ file: 'c.jpg', step: 1, error: 'Can’t read it.' }],
      // oxlint-disable-next-line unicorn/no-thenable
      then: ['copy'],
      startedAt: 1,
      endedAt: 2,
    };
    assert.deepEqual(appRunOf(view), {
      run: view.id,
      recipe: recipe.id,
      name: 'Web Pictures',
      state: 'done',
      progress: 100,
      step: 3,
      steps: 3,
      files: 2,
      results: [
        { name: 'Web 1.jpg', path: '/own/Web 1.jpg' },
        { name: 'Web 2.jpg', path: '/own/Web 2.jpg' },
      ],
      failed: [{ file: 'c.jpg', step: 1, error: 'Can’t read it.' }],
    });
  });
});
