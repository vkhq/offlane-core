// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes as the launcher offers them: each kept recipe is an item, found
// by its name and its tools, pinned, given a hotkey, a short name or a link
// like any other; and, for files held, those that take them all are offered
// beside the tools, the most used first. What is asked at each run is shown
// in the launcher's own form, and read back here into each step's values.
//
// Pure: the core's launcher and any face load it. No Electron, Node or
// React import.
import type { FileKind } from '../fileKinds';
import type { ActionId, LauncherItem } from '../launcher/types';
import type { FormField, FormValues } from '../launcher/views';
import { defaultValues, type Setting } from '../tools';
import type { RecipeTools } from './check';
import {
  isRecipeId,
  type Recipe,
  type RecipeSummary,
  type Values,
} from './types';

/** How a recipe's item id starts: "recipe:<id>". */
const PREFIX = 'recipe:';

/** The item id of a kept recipe. */
export const recipeItemId = (id: string): string => `${PREFIX}${id}`;

/** The recipe an item id names, or null for any other id. */
export function recipeIdOfItem(itemId: unknown): string | null {
  if (typeof itemId !== 'string' || !itemId.startsWith(PREFIX)) return null;
  const id = itemId.slice(PREFIX.length);
  return isRecipeId(id) ? id : null;
}

/** What can be done to a recipe's item: ↵ runs it; it can be given a
 *  short name, a hotkey or a link, pinned or hidden like any other. */
export const RECIPE_ACTIONS = [
  'run',
  'set-alias',
  'set-hotkey',
  'copy-deep-link',
  'pin',
  'unpin',
  'hide-item',
  'reset-ranking',
] as const satisfies readonly ActionId[];

/** What ↵ on a recipe is called. */
export const RUN_RECIPE = 'Run Recipe';

/** The line under a recipe's name. */
export const RECIPE_SUBTITLE = 'Recipe';

/** How many recipes are offered for files held before anything is typed;
 *  the rest are found by typing. */
export const HELD_RECIPES = 3;

/** "Compress, then Resize, then Remove Metadata": what a recipe does, by
 *  its tools' names. */
export function stepsText(
  tools: readonly string[],
  nameOf: (toolId: string) => string | undefined,
): string {
  return tools.map((id) => nameOf(id) ?? id).join(', then ');
}

/**
 * A kept recipe as a launcher row: found by its name and by its tools'
 * names. One that can't run now (a tool changed since it was kept) is shown
 * dimmed, saying which step and why, and still opens nothing.
 */
export function recipeItem(
  summary: Pick<RecipeSummary, 'id' | 'name' | 'tools' | 'problem'>,
  nameOf: (toolId: string) => string | undefined,
): LauncherItem {
  const names = summary.tools.flatMap((id) => nameOf(id) ?? []);
  return {
    id: recipeItemId(summary.id),
    source: 'recipe',
    title: summary.name,
    subtitle: RECIPE_SUBTITLE,
    keywords: ['recipe', ...new Set(names)],
    description: stepsText(summary.tools, nameOf),
    ...(summary.problem && { dimmed: problemText(summary.problem) }),
    actions: [...RECIPE_ACTIONS],
  };
}

/** A recipe's problem as one line: "Step 2: …". */
export const problemText = ({
  step,
  message,
}: RecipeSummary['problem'] & object): string =>
  step === null ? message : `Step ${step}: ${message}`;

/** Whether a recipe takes every one of these files, by their kinds. */
export const takesAll = (
  accepts: readonly FileKind[],
  kinds: readonly FileKind[],
): boolean => kinds.length > 0 && kinds.every((kind) => accepts.includes(kind));

/**
 * The recipes offered for files held, by their kinds: those that can run
 * now and take every file, the most used first (`score`, from what the
 * launcher has learnt, then how often each was run), then by name. A
 * recipe that takes only some of a mixture isn't offered: a run takes all
 * the files held, or none.
 */
export function recipesForFiles<
  T extends Pick<RecipeSummary, 'id' | 'name' | 'accepts' | 'used' | 'problem'>,
>(
  recipes: readonly T[],
  kinds: readonly FileKind[],
  score: (id: string) => number = () => 0,
): T[] {
  return recipes
    .filter(
      (recipe) => recipe.problem === null && takesAll(recipe.accepts, kinds),
    )
    .map((recipe) => ({ recipe, score: score(recipe.id) }))
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.recipe.used - a.recipe.used ||
        a.recipe.name.localeCompare(b.recipe.name),
    )
    .map(({ recipe }) => recipe);
}

/** Where a recipe run from the launcher takes its files. */
export type RecipeFiles =
  | { from: 'held'; paths: readonly string[] }
  | { from: 'finder'; paths: readonly string[] }
  | { from: 'choose' };

/**
 * Where a recipe run from the launcher takes its files: those held, if
 * any; else Finder's selection, where the person lets Offlane use it;
 * else the person is asked to choose some. Never a file named by whatever
 * started the run: a link or a hotkey names only the recipe.
 */
export function recipeFilesFrom(
  held: readonly string[],
  finder: readonly string[] | null,
): RecipeFiles {
  if (held.length > 0) return { from: 'held', paths: held };
  if (finder && finder.length > 0) return { from: 'finder', paths: finder };
  return { from: 'choose' };
}

/** Why a recipe can't take these files, naming the first it doesn't; null
 *  when it takes them all. */
export function filesProblem(
  recipe: Pick<Recipe, 'name' | 'accepts'>,
  files: readonly { name: string; kind: FileKind }[],
): string | null {
  if (files.length === 0) return 'Nothing to work on';
  const other = files.find(({ kind }) => !recipe.accepts.includes(kind));
  return other ? `${recipe.name} doesn’t take ${other.name}` : null;
}

// ---- Asked at each run

/** A form field's id for an option asked at a step (from 0): "s1.quality". */
const fieldId = (step: number, key: string) => `s${step}.${key}`;

/** The option a step asks for, if the tool still has it. */
function askedOption(
  recipe: Recipe,
  tools: RecipeTools,
  step: number,
  key: string,
): Setting | undefined {
  const tool = tools(recipe.steps[step].toolId);
  return tool && Object.hasOwn(tool.options, key)
    ? tool.options[key]
    : undefined;
}

/** Whether a recipe asks anything at each run. */
export const asksAtRun = (recipe: Pick<Recipe, 'steps'>): boolean =>
  recipe.steps.some((step) => (step.ask?.length ?? 0) > 0);

/**
 * The launcher form's fields for what a recipe asks at each run, each
 * starting as the recipe holds it, under its tool's name where two steps
 * ask. Only options a form can take are asked: the recipe's checks refuse
 * any other (a password, a file, what is drawn on a page).
 */
export function askFields(recipe: Recipe, tools: RecipeTools): FormField[] {
  const asking = recipe.steps.filter((step) => step.ask?.length).length;
  return recipe.steps.flatMap((step, at) => {
    const tool = tools(step.toolId);
    if (!tool) return [];
    const defaults = defaultValues(tool.options) as Values;
    return (step.ask ?? []).flatMap((key): FormField[] => {
      const option = askedOption(recipe, tools, at, key);
      if (!option) return [];
      const value = Object.hasOwn(step.values, key)
        ? step.values[key]
        : defaults[key];
      const base = {
        id: fieldId(at, key),
        label: option.label,
        ...(asking > 1 && { hint: tool.name }),
      };
      switch (option.kind) {
        case 'toggle':
          return [{ ...base, kind: 'checkbox', value: value === true }];
        case 'select': {
          const later = option.later ?? {};
          const offered = option.options.filter(
            (one) => !Object.hasOwn(later, one),
          );
          return [
            {
              ...base,
              kind: 'dropdown',
              value: String(value),
              options: offered.map((one) => ({ value: one, label: one })),
            },
          ];
        }
        case 'number':
        case 'slider':
        case 'text':
        case 'colour':
        case 'macChoice':
        case 'engine':
          return [
            {
              ...base,
              kind: 'text',
              value: String(value ?? ''),
              ...(option.kind === 'number' &&
                option.unit && { placeholder: option.unit }),
            },
          ];
        default:
          return [];
      }
    });
  });
}

/** What was filled in for each step, or what is wrong, by field. */
export type AskedValues =
  | { ok: true; asked: (Values | undefined)[] }
  | { ok: false; errors: Record<string, string> };

/**
 * The values asked for at this run, by step, from what the launcher form
 * sent back (checked against its fields already): a number must be one.
 * Every other value is checked again against its tool as the run starts.
 */
export function askedValues(
  recipe: Recipe,
  tools: RecipeTools,
  form: FormValues,
): AskedValues {
  const asked: (Values | undefined)[] = recipe.steps.map(() => undefined);
  const errors: Record<string, string> = {};
  recipe.steps.forEach((step, at) => {
    for (const key of step.ask ?? []) {
      const option = askedOption(recipe, tools, at, key);
      const id = fieldId(at, key);
      if (!option || !Object.hasOwn(form, id)) continue;
      const given = form[id];
      let value: Values[string];
      if (option.kind === 'toggle') value = given === true;
      else if (option.kind === 'number' || option.kind === 'slider') {
        const text = String(given).trim();
        const number = text === '' ? Number.NaN : Number(text);
        if (!Number.isFinite(number)) {
          errors[id] = 'Type a number';
          continue;
        }
        value = number;
      } else value = String(given);
      asked[at] = { ...asked[at], [key]: value };
    }
  });
  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : { ok: true, asked };
}
