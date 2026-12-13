// SPDX-License-Identifier: GPL-3.0-or-later
// A recipe: a few tools saved as steps, run one after the other, each on
// what the one before it made, and how its results are saved. Read by the
// core, which checks, keeps and runs recipes, and by the app's pages, which
// draw them. No Electron, Node or React import.
import type { FileKind } from '../fileKinds';
import type { SettingValue } from '../tools';

/** The version of a recipe as it is kept and written to a file. */
export const RECIPE_VERSION = 1;

/** The most steps one recipe has. */
export const MAX_STEPS = 12;

/** The most recipes kept. */
export const MAX_RECIPES = 200;

/** The longest name, in characters. */
export const MAX_RECIPE_NAME = 80;

/** The longest result name, in characters. */
export const MAX_END_NAME = 100;

/** The longest folder a recipe saves in, in characters. */
export const MAX_FOLDER = 1024;

/** The largest recipe, as JSON, in bytes: a file larger is not read. */
export const MAX_RECIPE_BYTES = 64 * 1024;

/** How a recipe file's name ends. */
export const RECIPE_EXTENSION = 'offlanerecipe';

/** A recipe's id: random, so it says nothing of what the recipe does. */
export const RECIPE_ID = /^[0-9a-f]{32}$/;

/** The name of an icon the app draws, as a tool's manifest names one. */
export const RECIPE_ICON = /^[A-Za-z0-9]{1,40}$/;

/** What may be done with the results once they are saved. A face carries
 *  these out: the core never touches the screen. */
export const RECIPE_THEN = ['copy', 'reveal', 'tray'] as const;
export type RecipeThen = (typeof RECIPE_THEN)[number];

/** A tool's option values, by key. */
export type Values = Record<string, SettingValue>;

export interface Recipe {
  v: typeof RECIPE_VERSION;
  id: string;
  name: string;
  icon?: string;
  /** The kinds of file it takes, worked out from its first step: kept so
   *  that rows can be offered without checking it again. */
  accepts: FileKind[];
  /** From 1 to MAX_STEPS, run in order. */
  steps: RecipeStep[];
  end: RecipeEnd;
}

export interface RecipeStep {
  toolId: string;
  /** Checked against the tool's own options when saved, and at each run. */
  values: Values;
  /** Options asked for at each run, by key. */
  ask?: string[];
}

export interface RecipeEnd {
  /** Where the results go: where Settings says, beside the file each came
   *  from, or one folder. */
  save: 'settings' | 'beside' | { folder: string };
  /** What the results are called: this text and a number, as Batch
   *  Rename's Name and Index format names them. Their own names if none. */
  name?: string;
  then?: RecipeThen[];
}

/** Why a recipe can't be kept or run: which step (from 1), or null for the
 *  recipe as a whole, and why, in words to show. */
export interface RecipeProblem {
  step: number | null;
  message: string;
}

/** A recipe as a list shows it: never its values. */
export interface RecipeSummary {
  id: string;
  name: string;
  icon?: string;
  accepts: FileKind[];
  /** Its tools' ids, in order. */
  tools: string[];
  /** How many times it was run, and when it was last changed (ms). */
  used: number;
  updated: number;
  /** Why it can't run now, if it can't: a tool changed since it was kept. */
  problem: RecipeProblem | null;
}

/** Whether `value` looks like a recipe's id. */
export const isRecipeId = (value: unknown): value is string =>
  typeof value === 'string' && RECIPE_ID.test(value);
