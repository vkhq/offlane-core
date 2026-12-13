// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes as a connected AI app sees and runs them, apart from the disk and
// the grant's own checks: what it is shown of one, how a run of its ends,
// and what it is told of a run. It is shown no values and no folders, as
// those are the person's; it may only give the options a recipe asks for at
// each run. Its run saves in its own folder, whatever the recipe says, and
// carries out nothing on the screen: copying, revealing or the tray are the
// person's to choose, for their own runs.
//
// No Electron, Node or React import: the app's pages may read it too.
import type { FileKind } from '../fileKinds';
import type { RecipeRunView } from './run';
import type { Recipe, RecipeEnd, RecipeProblem } from './types';

/** A recipe as an AI app is shown it: never its values or its folder. */
export interface AppRecipe {
  id: string;
  /** The person's own name for it. */
  name: string;
  accepts: FileKind[];
  /** Each step's tool, and the options it asks for at each run. */
  steps: { tool: string; ask: string[] }[];
  /** Why it can't run now, if it can't. */
  unavailable?: string;
}

/** A run of a recipe, as the AI app that started it is told of it. */
export interface AppRecipeRun {
  run: string;
  recipe?: string;
  name: string;
  state: RecipeRunView['state'];
  progress: number;
  step: number;
  steps: number;
  files: number;
  /** What it saved, in the app's own folder. */
  results: { name: string; path: string }[];
  failed: RecipeRunView['failed'];
}

/** A recipe as an AI app is shown it, and why it can't run, if it can't. */
export function appRecipeOf(
  recipe: Recipe,
  problem: RecipeProblem | null,
): AppRecipe {
  return {
    id: recipe.id,
    name: recipe.name,
    accepts: [...recipe.accepts],
    steps: recipe.steps.map(({ toolId, ask }) => ({
      tool: toolId,
      ask: [...(ask ?? [])],
    })),
    ...(problem && { unavailable: problem.message }),
  };
}

/**
 * The first step an AI app may not run, and why, in words that name the
 * step; null when it may run them all. `refusal` says why a step's tool is
 * refused, or null. A recipe is refused whole for any one step, before
 * anything it was given is looked at.
 */
export function refusedStep(
  recipe: Pick<Recipe, 'steps'>,
  refusal: (step: Recipe['steps'][number], at: number) => string | null,
): RecipeProblem | null {
  for (const [at, step] of recipe.steps.entries()) {
    const why = refusal(step, at);
    if (why) return { step: at + 1, message: `Step ${at + 1}: ${why}` };
  }
  return null;
}

/**
 * How an AI app's run of a recipe ends: in `folder`, its own, with the
 * recipe's name for its results, and nothing more. What the recipe would
 * do on the screen once it ends is left out, so a face following runs never
 * copies, reveals or shows what an AI app made.
 */
export function appRunEnd(end: RecipeEnd, folder: string): RecipeEnd {
  return { save: { folder }, ...(end.name && { name: end.name }) };
}

/** A file's name from its path, as `/` divides it on a Mac. */
const nameOf = (file: string) => file.slice(file.lastIndexOf('/') + 1);

/** What an AI app is told of its run: never what the person chose to do
 *  with the results, nor when it ran. */
export function appRunOf(view: RecipeRunView): AppRecipeRun {
  return {
    run: view.id,
    ...(view.recipeId && { recipe: view.recipeId }),
    name: view.name,
    state: view.state,
    progress: view.progress,
    step: view.step,
    steps: view.steps,
    files: view.files,
    results: view.results.map((file) => ({ name: nameOf(file), path: file })),
    failed: view.failed.map((one) => ({ ...one })),
  };
}
