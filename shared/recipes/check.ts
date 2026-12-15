// SPDX-License-Identifier: GPL-3.0-or-later
// Whether a recipe is sound, and if not, which step and why. A recipe is
// read as untrusted wherever it comes from (a page, a file someone sent, a
// backup, the database): `readRecipe` takes only its shape, and
// `checkRecipe` holds it against the tools as they are in this version, so
// that one which no longer fits says where, and doesn't run.
//
// No Electron, Node or React: the app's pages check a recipe as it is made.
import { FILE_KINDS, type FileKind } from '../fileKinds';
import { nameProblem } from '../rename/problems';
import {
  defaultValues,
  isShown,
  type Options,
  parseValues,
  type SettingValue,
} from '../tools';
import {
  isRecipeId,
  MAX_END_NAME,
  MAX_FOLDER,
  MAX_RECIPE_NAME,
  MAX_STEPS,
  type Recipe,
  RECIPE_ICON,
  RECIPE_THEN,
  RECIPE_VERSION,
  type RecipeEnd,
  type RecipeProblem,
  type RecipeStep,
  type RecipeThen,
  type Values,
} from './types';
import {
  KIND_WORDS,
  type RecipeUse,
  recipeUseOf,
  renamedTools,
  type StepKind,
} from './tools';

/** What a recipe needs to know of a tool. */
export interface RecipeTool {
  id: string;
  name: string;
  /** The kinds of file it takes, from its manifest. */
  accepts: readonly FileKind[];
  /** It reads documents as text, subtitles too, which have no kind of
   *  their own. */
  readsText?: boolean;
  options: Options;
}

/** The tools this core can run, by id. */
export type RecipeTools = (toolId: string) => RecipeTool | undefined;

export type Checked =
  | { ok: true; recipe: Recipe }
  | { ok: false; problem: RecipeProblem };

/** Kinds of option a recipe never sets: what is typed or drawn on one
 *  file's page belongs to that file, and a password is never kept. */
const NEVER_SET = new Set([
  'password',
  'file',
  'plan',
  'editor',
  'editorList',
  'info',
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const refused = (step: number | null, message: string): Checked => ({
  ok: false,
  problem: { step, message },
});

/** A control character, which no name a person reads holds. */
const CONTROL = /\p{Cc}/u;

/** A recipe's name as it is kept: trimmed, or null if it can't be one. */
export function recipeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.trim();
  if (!name || [...name].length > MAX_RECIPE_NAME || CONTROL.test(name)) {
    return null;
  }
  return name;
}

/**
 * Whether `value` is a folder a recipe may save in, as it is written: a
 * whole path from the top, with no parts that climb out of it. Whether it
 * is there, and can be written in, is the runner's to find out.
 */
export function isRecipeFolder(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 1 &&
    value.length <= MAX_FOLDER &&
    value.startsWith('/') &&
    !value.includes('\0') &&
    !value.split('/').some((part) => part === '.' || part === '..')
  );
}

/**
 * A recipe's shape, from anything: a page's call, a file, a backup or a
 * row. Unknown fields are left behind; anything of the wrong shape is
 * refused, never fixed up. A recipe from a newer version says so. Its id
 * may be missing (one not kept yet), and then is ''.
 */
export function readRecipe(raw: unknown): Checked {
  if (!isObject(raw)) return refused(null, 'That isn’t a recipe');
  if (typeof raw.v === 'number' && raw.v > RECIPE_VERSION) {
    return refused(
      null,
      'This recipe was made by a newer version of Offlane. Update Offlane to use it.',
    );
  }
  if (raw.v !== RECIPE_VERSION) return refused(null, 'That isn’t a recipe');
  const id = raw.id === undefined ? '' : raw.id;
  if (id !== '' && !isRecipeId(id)) return refused(null, 'That isn’t a recipe');
  const name = recipeName(raw.name);
  if (!name) return refused(null, 'Give the recipe a name');
  if (
    raw.icon !== undefined &&
    (typeof raw.icon !== 'string' || !RECIPE_ICON.test(raw.icon))
  ) {
    return refused(null, 'That isn’t a recipe');
  }
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) {
    return refused(null, 'Add a step');
  }
  if (raw.steps.length > MAX_STEPS) {
    return refused(null, `A recipe has ${MAX_STEPS} steps at most`);
  }
  const steps: RecipeStep[] = [];
  for (const [at, entry] of raw.steps.entries()) {
    const step = readStep(entry);
    if (!step) return refused(at + 1, 'That step isn’t one a recipe can hold');
    steps.push(step);
  }
  const end = readEnd(raw.end);
  if (typeof end === 'string') return refused(null, end);
  return {
    ok: true,
    recipe: {
      v: RECIPE_VERSION,
      id,
      name,
      ...(typeof raw.icon === 'string' && { icon: raw.icon }),
      // Worked out again by checkRecipe; never taken from the caller.
      accepts: [],
      steps,
      end,
    },
  };
}

const isValue = (value: unknown): value is SettingValue =>
  typeof value === 'boolean' ||
  (typeof value === 'number' && Number.isFinite(value)) ||
  (typeof value === 'string' && value.length <= 4096);

function readStep(raw: unknown): RecipeStep | null {
  if (!isObject(raw) || typeof raw.toolId !== 'string') return null;
  if (raw.toolId.length === 0 || raw.toolId.length > 64) return null;
  if (!isObject(raw.values)) return null;
  const entries = Object.entries(raw.values);
  if (entries.length > 64) return null;
  if (entries.some(([key, value]) => key.length > 64 || !isValue(value))) {
    return null;
  }
  // Each its own field, so a key such as "__proto__" is only ever a name
  // no option has.
  const values = Object.fromEntries(entries) as Values;
  let ask: string[] | undefined;
  if (raw.ask !== undefined) {
    if (!Array.isArray(raw.ask) || raw.ask.length > 64) return null;
    if (!raw.ask.every((key) => typeof key === 'string' && key.length <= 64)) {
      return null;
    }
    ask = raw.ask as string[];
  }
  // A tool renamed since is read as it is called now.
  const toolId = Object.hasOwn(renamedTools, raw.toolId)
    ? renamedTools[raw.toolId]
    : raw.toolId;
  return { toolId, values, ...(ask && ask.length > 0 && { ask }) };
}

/** The end, or why it can't be one. */
function readEnd(raw: unknown): RecipeEnd | string {
  if (!isObject(raw)) return 'Choose where the results go';
  let save: RecipeEnd['save'];
  if (raw.save === 'settings' || raw.save === 'beside') save = raw.save;
  else if (isObject(raw.save) && isRecipeFolder(raw.save.folder)) {
    save = { folder: raw.save.folder };
  } else if (isObject(raw.save)) return 'Choose another folder';
  else return 'Choose where the results go';
  const end: RecipeEnd = { save };
  if (raw.name !== undefined && raw.name !== '') {
    if (typeof raw.name !== 'string') return 'Choose another name';
    const name = raw.name.trim();
    if (
      !name ||
      [...name].length > MAX_END_NAME ||
      nameProblem(name, 'file') !== null
    ) {
      return 'Choose another name for the results';
    }
    end.name = name;
  }
  if (raw.then !== undefined) {
    if (!Array.isArray(raw.then)) return 'That isn’t a recipe';
    const then: RecipeThen[] = [];
    for (const one of raw.then) {
      if (!(RECIPE_THEN as readonly unknown[]).includes(one)) {
        return 'That isn’t a recipe';
      }
      if (!then.includes(one as RecipeThen)) then.push(one as RecipeThen);
    }
    // A list, never a function: nothing that awaits an end runs it.
    // oxlint-disable-next-line unicorn/no-thenable
    if (then.length > 0) end.then = then;
  }
  return end;
}

/** The kinds a tool takes as a recipe's first step. */
function firstKinds(tool: RecipeTool, use: RecipeUse): StepKind[] {
  if ('takesAny' in use && use.takesAny) {
    return [...FILE_KINDS];
  }
  return [
    ...tool.accepts.filter((kind) => kind !== 'file'),
    ...(tool.readsText ? (['text'] as const) : []),
    ...(tool.accepts.includes('file') ? (['file'] as const) : []),
  ];
}

/** Whether a step takes files of this kind, from the step before it. */
function takes(tool: RecipeTool, use: RecipeUse, kind: StepKind): boolean {
  if ('takesAny' in use && use.takesAny) return true;
  if (kind === 'text') return !!tool.readsText || tool.accepts.includes('file');
  return tool.accepts.includes(kind) || tool.accepts.includes('file');
}

/** The kinds a step makes of the kinds it is given. */
function madeOf(use: RecipeUse, kinds: readonly StepKind[]): StepKind[] {
  if (!('makes' in use)) return [];
  const made = use.makes === 'same' ? kinds : [use.makes];
  return [...new Set(made)];
}

/** What kinds the first step's files are said to be: text read as a
 *  document is a "document" by its name, or a "file" for one of no kind of
 *  its own (subtitles). */
const asFileKinds = (kinds: readonly StepKind[]): FileKind[] => [
  ...new Set(
    kinds.flatMap((kind): FileKind[] =>
      kind === 'text' ? ['document', 'file'] : [kind],
    ),
  ),
];

/** The kinds a recipe's first step is given, of those it takes: a "file"
 *  given to a tool that reads documents is one. */
export function startKinds(
  recipe: Pick<Recipe, 'steps'>,
  tools: RecipeTools,
): StepKind[] {
  const [first] = recipe.steps;
  const tool = first && tools(first.toolId);
  return tool ? firstKinds(tool, recipeUseOf(tool.id)) : [];
}

/**
 * Whether a recipe is sound against the tools as they are: each tool is one
 * this core runs and a recipe may use, each value is one its option
 * offers, nothing only a page or a password can give is set, each step
 * takes what the one before it makes, and what is asked at each run is an
 * option that can be asked. Gives the recipe back as it is to be kept: its
 * values as each option holds them, and what it accepts worked out from
 * its first step. `asked`, by step, are values given for this run only.
 */
export function checkRecipe(
  recipe: Recipe,
  tools: RecipeTools,
  asked: readonly (Values | undefined)[] = [],
): Checked {
  let kinds: StepKind[] = [];
  const steps: RecipeStep[] = [];
  for (const [at, step] of recipe.steps.entries()) {
    const n = at + 1;
    const tool = tools(step.toolId);
    if (!tool) {
      return refused(
        n,
        `Step ${n} uses a tool that isn’t in this version of Offlane`,
      );
    }
    const use = recipeUseOf(tool.id);
    if ('refused' in use) {
      return refused(n, `${tool.name} can’t be in a recipe. ${use.refused}.`);
    }
    if (at === 0) {
      kinds = firstKinds(tool, use);
      if (kinds.length === 0) {
        return refused(n, `${tool.name} can’t be in a recipe`);
      }
    } else {
      const wrong = kinds.find((kind) => !takes(tool, use, kind));
      if (wrong) {
        return refused(
          n,
          `Step ${n}, ${tool.name}, can’t take the ${KIND_WORDS[wrong]} step ${at} makes`,
        );
      }
    }
    const values = checkValues(tool, step, asked[at], n);
    if (typeof values === 'string') return refused(n, values);
    const ask = checkAsk(tool, step, n);
    if (typeof ask === 'string') return refused(n, ask);
    steps.push({ toolId: tool.id, values, ...(ask && { ask }) });
    kinds = madeOf(use, kinds);
  }
  const [first] = recipe.steps;
  const tool = first && tools(first.toolId);
  return {
    ok: true,
    recipe: {
      ...recipe,
      accepts: tool ? asFileKinds(firstKinds(tool, recipeUseOf(tool.id))) : [],
      steps,
    },
  };
}

/**
 * A step's values, checked against its tool's options; or why they can't
 * be used, in words. Only what the step sets is kept, as the options hold
 * it; the rest are the options' defaults at each run.
 */
function checkValues(
  tool: RecipeTool,
  step: RecipeStep,
  asked: Values | undefined,
  n: number,
): Values | string {
  const { options } = tool;
  const given = { ...step.values, ...asked };
  for (const key of Object.keys(given)) {
    if (!Object.hasOwn(options, key)) {
      return `Step ${n} has a setting ${tool.name} no longer has`;
    }
    const kind = options[key].kind;
    if (kind === 'password') {
      return `Step ${n} holds a password. A recipe never keeps one.`;
    }
    if (NEVER_SET.has(kind)) {
      return `Step ${n} sets something only ${tool.name}’s own page can`;
    }
  }
  const parsed = parseValues(options, {
    ...defaultValues(options),
    ...given,
  }) as Values;
  for (const [key, value] of Object.entries(given)) {
    if (parsed[key] !== value && isShown(options, key, parsed)) {
      return `Step ${n}: ${tool.name} no longer offers that ${options[key].label}`;
    }
  }
  // A file it would need, as chosen, is only given on its page.
  for (const [key, setting] of Object.entries(options)) {
    if (setting.kind === 'file' && isShown(options, key, parsed)) {
      return `Step ${n}: ${tool.name} needs a file chosen on its own page`;
    }
  }
  const kept: Values = {};
  for (const key of Object.keys(step.values)) kept[key] = parsed[key];
  return kept;
}

/** The options asked at each run, each once; or why they can't be. */
function checkAsk(
  tool: RecipeTool,
  step: RecipeStep,
  n: number,
): string[] | undefined | string {
  if (!step.ask) return undefined;
  const ask: string[] = [];
  for (const key of step.ask) {
    if (!Object.hasOwn(tool.options, key)) {
      return `Step ${n} asks for a setting ${tool.name} no longer has`;
    }
    if (NEVER_SET.has(tool.options[key].kind)) {
      return `Step ${n} asks for something only ${tool.name}’s own page can`;
    }
    if (!ask.includes(key)) ask.push(key);
  }
  return ask.length > 0 ? ask : undefined;
}

/** Whether a recipe takes a file of this kind: it is offered for it. */
export const recipeTakes = (recipe: Pick<Recipe, 'accepts'>, kind: FileKind) =>
  recipe.accepts.includes(kind);

/**
 * A recipe from someone else's file, as it is shown before it is kept: read
 * and checked like any other, with a new id, and the folder it saved in
 * dropped (its results go where Settings says), as a file must never choose
 * where on this Mac things are written. Says whether a folder was dropped.
 */
export function importRecipe(
  raw: unknown,
  tools: RecipeTools,
  id: string,
):
  | { ok: true; recipe: Recipe; dropped: boolean }
  | { ok: false; problem: RecipeProblem } {
  const read = readRecipe(raw);
  if (!read.ok) return read;
  const dropped = typeof read.recipe.end.save === 'object';
  const recipe: Recipe = {
    ...read.recipe,
    id,
    end: { ...read.recipe.end, ...(dropped && { save: 'settings' }) },
  };
  const checked = checkRecipe(recipe, tools);
  return checked.ok ? { ...checked, dropped } : checked;
}

/** A recipe as its file holds it: everything but its id, which is this
 *  Mac's own. */
export function recipeFile(recipe: Recipe): Omit<Recipe, 'id'> {
  const { id: _id, ...rest } = recipe;
  return rest;
}
