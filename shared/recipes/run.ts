// SPDX-License-Identifier: GPL-3.0-or-later
// What a recipe's run decides apart from the disk: how far it has got, what
// its results are called, and which of a tool's values a recipe may hold.
// The runner (src/recipes/runner.ts) does the rest. No Electron, Node or
// React import.
import type { SavedPlace } from '../saveTargets';
import { defaultValues, type Options } from '../tools';
import type { RecipeThen, Values } from './types';

/** The topic each run is told on as it moves on, as a RecipeRunView. */
export const RECIPE_RUN_TOPIC = 'recipes:run';

/** A run as a face shows it. */
export interface RecipeRunView {
  id: string;
  /** The recipe it runs, when it is one that is kept. */
  recipeId?: string;
  name: string;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  /** From 0 to 100, across every step and file. */
  progress: number;
  /** The step furthest behind, from 1; the last once it has ended. */
  step: number;
  steps: number;
  /** What a step's job is doing while its progress can't move for a while,
   *  in the words its own card would say: "Getting text recognition
   *  ready…". With several files, the first one's that has any. None while
   *  no job says any, so it can come and go more than once in a run, and
   *  none once the run has ended. */
  doing?: string;
  /** How many files it was run on. */
  files: number;
  /** What it saved, where it saved it. */
  results: string[];
  /** Where each of `results` was saved, in the same order, and why not
   *  beside the file it was made from: the reason recipes.saveTargets gave
   *  for that file before the run. None until one is saved. */
  saved?: SavedPlace[];
  /** The size of each of `results` in bytes, in the same order, as it was
   *  saved, so a face can say how large what it made is. None where one of
   *  them couldn't be looked at. */
  sizes?: number[];
  /** Each file that failed: its name, the step it failed at, and why. */
  failed: { file: string; step: number; error: string }[];
  /** Why its results weren't saved where it was asked to save them, said
   *  once for the run: beside a capture, they would go with it. */
  note?: string;
  /** What a face does with the results once they are saved. */
  then: RecipeThen[];
  startedAt: number;
  endedAt?: number;
}

/** Kinds of option a recipe never holds a value of. */
const PAGE_ONLY = new Set([
  'password',
  'file',
  'plan',
  'editor',
  'editorList',
  'info',
]);

/**
 * The values a recipe may hold of those a tool ran with: only what differs
 * from its defaults, less what only its page sets (a password, a file, a
 * box drawn on one file), which belong to the file they were set for.
 */
export function recipeValues(options: Options, values: Values): Values {
  const defaults = defaultValues(options) as Values;
  const kept: Values = {};
  for (const [key, value] of Object.entries(values)) {
    if (!Object.hasOwn(options, key)) continue;
    if (PAGE_ONLY.has(options[key].kind)) continue;
    if (defaults[key] === value) continue;
    kept[key] = value;
  }
  return kept;
}

/** A file's name split at its extension: "clip.mov" → "clip", ".mov". A
 *  leading dot is part of the name. */
export function splitExtension(name: string): { stem: string; ext: string } {
  const at = name.lastIndexOf('.');
  return at > 0
    ? { stem: name.slice(0, at), ext: name.slice(at) }
    : { stem: name, ext: '' };
}

/**
 * What each result is called, from its own name: as it is, or with the
 * recipe's name for its results and a number, as Batch Rename's Name and
 * Index names them ("Invoice 1.pdf", "Invoice 2.pdf"), or the name alone
 * where there is one result. Each keeps its own extension.
 */
export function resultNames(names: readonly string[], named?: string) {
  if (!named) return [...names];
  return names.map((name, at) => {
    const { ext } = splitExtension(name);
    return names.length === 1 ? `${named}${ext}` : `${named} ${at + 1}${ext}`;
  });
}

/** The name to try after `name` is taken: "clip (2).mp4", then "(3)". */
export function nextFreeName(name: string, tries: number): string {
  if (tries <= 1) return name;
  const { stem, ext } = splitExtension(name);
  return `${stem} (${tries})${ext}`;
}

/** One line of files through a run: where it is, and how far its step's
 *  jobs have got. */
export interface ChainProgress {
  /** How many of the files run on it carries. */
  weight: number;
  /** The step it is at, from 0; the number of steps once it has ended. */
  step: number;
  /** Its jobs' progress at that step, each 0 to 100 or null if unknown. */
  jobs: readonly (number | null)[];
  /** It has ended, one way or another. */
  ended: boolean;
}

/**
 * How far a run is, from 0 to 100, across all its steps and files: each line
 * counts by how many files it carries, a step's share by how far its jobs
 * are, and a line that has ended is all the way.
 */
export function runProgress(
  chains: readonly ChainProgress[],
  steps: number,
): number {
  const total = chains.reduce((sum, { weight }) => sum + weight, 0);
  if (total === 0 || steps === 0) return 0;
  let done = 0;
  for (const chain of chains) {
    if (chain.ended) {
      done += chain.weight;
      continue;
    }
    const known = chain.jobs.map((one) => one ?? 0);
    const part =
      known.length > 0
        ? known.reduce((sum, one) => sum + one, 0) / known.length / 100
        : 0;
    done += (chain.weight * Math.min(steps, chain.step + part)) / steps;
  }
  return Math.max(0, Math.min(100, Math.round((done / total) * 100)));
}
