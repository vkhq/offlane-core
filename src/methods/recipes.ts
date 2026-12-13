// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes as methods: listing, checking, keeping and deleting them, and
// reading one from a file or writing one to a file. Every one needs
// `launcher`, which only Offlane's own app holds and no grant ever may: a
// recipe names the person's tools and folders, and is kept in the
// launcher's encrypted database.
//
// A recipe that isn't sound is answered as such, with the step it is about,
// rather than thrown, so a page can show it beside that step. Every
// argument is untrusted: each is checked here for its shape, and the store
// checks the recipe itself. No Electron import.
import { type FileHandle, open, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  isRecipeId,
  MAX_RECIPE_BYTES,
  type Recipe,
  RECIPE_EXTENSION,
  type RecipeProblem,
} from '../../shared/recipes/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import { RecipeError, type RecipeStore } from '../recipes/store';
import { checkFileRef, fileFor } from './tools';

export type RecipeMethodsDeps = {
  store: Pick<
    RecipeStore,
    'list' | 'get' | 'check' | 'save' | 'remove' | 'preview' | 'exported'
  >;
  /** Where a saved file's token points, or null. */
  fileOfToken: (token: string) => string | null;
  /** The folder an exported recipe is written in: the save folder. */
  saveFolder: () => string;
};

/** A recipe checked, or why it isn't sound. */
export type RecipeAnswer =
  | { ok: true; recipe: Recipe }
  | { ok: false; problem: RecipeProblem };

/** A params object's fields; anything else is refused, so a caller can't
 *  hide data in a call. */
function fields(raw: unknown, names: readonly string[]) {
  const given = raw ?? {};
  if (typeof given !== 'object' || Array.isArray(given)) {
    throw new Error('Invalid request');
  }
  if (Object.keys(given).some((key) => !names.includes(key))) {
    throw new Error('Invalid request');
  }
  return given as Record<string, unknown>;
}

const idOf = (value: unknown): string => {
  if (!isRecipeId(value)) throw new Error('Invalid request');
  return value;
};

const byId = (raw: unknown) => ({ id: idOf(fields(raw, ['id']).id) });

/** A recipe as sent: only its size is looked at here; the store reads the
 *  rest as untrusted. */
function recipeOf(raw: unknown): { recipe: unknown } {
  const { recipe } = fields(raw, ['recipe']);
  if (typeof recipe !== 'object' || recipe === null) {
    throw new Error('Invalid request');
  }
  let size: number;
  try {
    size = Buffer.byteLength(JSON.stringify(recipe));
  } catch {
    throw new Error('Invalid request');
  }
  if (size > MAX_RECIPE_BYTES) throw new Error('That recipe is too large');
  return { recipe };
}

/** What a refusal comes to as an answer; anything else is thrown on. */
function answered(error: unknown): RecipeAnswer {
  if (error instanceof RecipeError)
    return { ok: false, problem: error.problem };
  throw error;
}

/** A file's name from a recipe's: nothing a disk or Finder refuses, and
 *  nothing hidden. */
export function recipeFileName(name: string): string {
  const plain = name
    .replace(/[/:\p{Cc}]/gu, '-')
    .replace(/^[.\s]+/, '')
    .trim()
    .slice(0, 100);
  return `${plain || 'Recipe'}.${RECIPE_EXTENSION}`;
}

export function recipeMethods(
  deps: RecipeMethodsDeps,
): Method<unknown, unknown>[] {
  const { store } = deps;
  const methods = [
    // Every recipe, without its values, and why each can't run, if it can't.
    defineMethod({
      name: 'recipes.list',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({ recipes: await store.list() }),
    }),
    defineMethod({
      name: 'recipes.get',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => store.get(id),
    }),
    // Whether a recipe being made is sound, without keeping it.
    defineMethod({
      name: 'recipes.check',
      scope: 'launcher',
      params: recipeOf,
      run: (_ctx, { recipe }): RecipeAnswer => {
        try {
          return { ok: true, recipe: store.check(recipe) };
        } catch (error) {
          return answered(error);
        }
      },
    }),
    // Keeps a recipe: a new one without an id, else in place of its own.
    defineMethod({
      name: 'recipes.save',
      scope: 'launcher',
      params: recipeOf,
      run: async (_ctx, { recipe }): Promise<RecipeAnswer> => {
        try {
          return { ok: true, recipe: await store.save(recipe) };
        } catch (error) {
          return answered(error);
        }
      },
    }),
    defineMethod({
      name: 'recipes.remove',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => {
        await store.remove(id);
        return {};
      },
    }),
    // Reads a recipe from a file the person chose, to show before it is
    // kept: nothing is saved until recipes.save is called with it.
    defineMethod({
      name: 'recipes.import',
      scope: 'launcher',
      params: (raw) => ({ file: checkFileRef(fields(raw, ['file']).file) }),
      run: async (ctx, { file: ref }) => {
        const file = fileFor(ctx, ref, deps.fileOfToken);
        if (!file || !path.isAbsolute(file)) {
          throw new Error('That file isn’t there any more');
        }
        const text = await readSmall(file);
        try {
          return { ok: true, ...store.preview(text) };
        } catch (error) {
          return answered(error);
        }
      },
    }),
    // Writes a recipe to a new file in the save folder, for sending to
    // someone; never over a file that is there.
    defineMethod({
      name: 'recipes.export',
      scope: 'launcher',
      params: byId,
      run: async (_ctx, { id }) => {
        const { name, text } = await store.exported(id);
        const file = await writeNew(
          deps.saveFolder(),
          recipeFileName(name),
          text,
        );
        return { path: file };
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** A file's text, if it is small enough to be a recipe: no more than that
 *  is ever read, whatever its size says as it is opened. */
async function readSmall(file: string): Promise<string> {
  let handle: FileHandle;
  try {
    handle = await open(file, 'r');
  } catch {
    throw new Error('That file can’t be read');
  }
  try {
    const found = await handle.stat();
    if (!found.isFile()) throw new Error('That file can’t be read');
    const buffer = Buffer.alloc(MAX_RECIPE_BYTES + 1);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        read,
        buffer.length - read,
        read,
      );
      if (bytesRead === 0) break;
      read += bytesRead;
    }
    if (read > MAX_RECIPE_BYTES) {
      throw new Error('That file is too large to be a recipe');
    }
    return buffer.subarray(0, read).toString('utf8');
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('That file'))
      throw error;
    throw new Error('That file can’t be read');
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Writes `text` to a new file named `name` in `dir`, or "name (2)" and so
 *  on where that is taken; its path. */
async function writeNew(dir: string, name: string, text: string) {
  const ext = `.${RECIPE_EXTENSION}`;
  const stem = name.slice(0, -ext.length);
  for (let n = 1; n < 1000; n += 1) {
    const file = path.join(dir, n === 1 ? name : `${stem} (${n})${ext}`);
    try {
      await writeFile(file, text, { flag: 'wx' });
      return file;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      throw new Error('The recipe couldn’t be saved in the save folder');
    }
  }
  throw new Error('The recipe couldn’t be saved in the save folder');
}

/** Adds the recipes' methods to `registry`. */
export function addRecipeMethods(
  registry: Registry,
  deps: RecipeMethodsDeps,
): void {
  for (const method of recipeMethods(deps)) registry.add(method);
}
