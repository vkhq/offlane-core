// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes as methods: listing, checking, keeping and deleting them, and
// reading one from a file or writing one to a file, and running one on
// files, following, cancelling and undoing its runs. Every one needs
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

import type { RecipeRunView } from '../../shared/recipes/run';
import {
  isRecipeId,
  MAX_STEPS,
  MAX_RECIPE_BYTES,
  type Recipe,
  RECIPE_EXTENSION,
  type RecipeProblem,
  type Values,
} from '../../shared/recipes/types';
import { SAVE_FOLDER_NAME } from '../../shared/saveFolder';
import { type SaveTargets, saveTargets } from '../../shared/saveTargets';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { FinderActions } from '../recipes/finderActions';
import { MAX_RECIPE_FILES, type RecipeRunner } from '../recipes/runner';
import { RecipeError, type RecipeStore } from '../recipes/store';
import { savedPlaceOf } from '../tools/saveWhy';
import { checkFileRef, type FileRef, fileFor } from './tools';

export type RecipeMethodsDeps = {
  store: Pick<
    RecipeStore,
    | 'list'
    | 'get'
    | 'check'
    | 'save'
    | 'remove'
    | 'preview'
    | 'exported'
    | 'runnable'
    | 'noteUsed'
  >;
  /** Runs them; without it, a recipe can't be run here. */
  runs?: Pick<
    RecipeRunner,
    'start' | 'get' | 'list' | 'cancel' | 'undo' | 'savesTo'
  >;
  /** Where a saved file's token points, or null. */
  fileOfToken: (token: string) => string | null;
  /** The folder an exported recipe is written in: the save folder. */
  saveFolder: () => string;
  /** Recipes in Finder's right-click menu; without it, none can be. */
  finder?: Pick<FinderActions, 'shown' | 'set' | 'removeAll'> | null;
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

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const byRun = (raw: unknown) => {
  const { run } = fields(raw, ['run']);
  if (typeof run !== 'string' || !RUN_ID.test(run)) {
    throw new Error('Invalid request');
  }
  return { run };
};

/** The values asked for at each run, by step: only their shape is looked at
 *  here, as the runner checks each against its tool. */
function askedOf(raw: unknown): (Values | undefined)[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw) || raw.length > MAX_STEPS) {
    throw new Error('Invalid request');
  }
  return raw.map((values) => {
    if (values === null || values === undefined) return undefined;
    if (typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('Invalid request');
    }
    const entries = Object.entries(values as Record<string, unknown>);
    if (entries.length > 64) throw new Error('Invalid request');
    // Built afresh, so a key such as __proto__ is only ever a key.
    return Object.fromEntries(entries) as Values;
  });
}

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
      // `folderNote` says so where the deletion couldn't be noted for the
      // Offlane folder; it is made all the same.
      run: async (_ctx, { id }): Promise<{ folderNote?: string }> => {
        const note = await store.remove(id);
        return note ? { folderNote: note } : {};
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
    // Runs a kept recipe on files the person chose, checked again as it is
    // now: answers with the run, which is then told on its topic as it
    // moves on.
    defineMethod({
      name: 'recipes.run',
      scope: 'launcher',
      params: (raw) => {
        const { id, files, asked } = fields(raw, ['id', 'files', 'asked']);
        if (
          !Array.isArray(files) ||
          files.length === 0 ||
          files.length > MAX_RECIPE_FILES
        ) {
          throw new Error('Invalid request');
        }
        return {
          id: idOf(id),
          files: files.map(checkFileRef),
          asked: askedOf(asked),
        };
      },
      run: async (ctx, { id, files, asked }): Promise<RecipeRunView> => {
        const runs = deps.runs;
        if (!runs) throw new Error('Recipes can’t be run now');
        const recipe = await store.runnable(id);
        const paths = files.map((ref) => {
          const file = fileFor(ctx, ref, deps.fileOfToken);
          if (!file) throw new Error('That file isn’t there any more');
          return file;
        });
        const run = runs.start(recipe, { paths, asked, recipeId: id });
        store
          .noteUsed(id)
          .catch((error) =>
            console.error('[recipes] A recipe’s use wasn’t noted:', error),
          );
        const view = runs.get(run);
        if (!view) throw new Error('The recipe couldn’t be started');
        return view;
      },
    }),
    // Where a run of a kept recipe on these files would save its results,
    // for each, before it is started: by the recipe's own Results choice,
    // decided by the runner as its runs decide. The recipe and the files
    // are looked up as recipes.run looks them up, and refused as it would
    // refuse them; nothing is made, written or started. A finished run says
    // the same of each result (RecipeRunView's `saved`).
    defineMethod({
      name: 'recipes.saveTargets',
      scope: 'launcher',
      params: (raw) => {
        const { id, files } = fields(raw, ['id', 'files']);
        if (
          !Array.isArray(files) ||
          files.length === 0 ||
          files.length > MAX_RECIPE_FILES
        ) {
          throw new Error('Invalid request');
        }
        return { id: idOf(id), files: files.map(checkFileRef) };
      },
      run: async (ctx, { id, files }): Promise<SaveTargets<FileRef>> => {
        const runs = deps.runs;
        if (!runs) throw new Error('Recipes can’t be run now');
        const recipe = await store.runnable(id);
        const paths = files.map((ref) => {
          const file = fileFor(ctx, ref, deps.fileOfToken);
          if (!file) throw new Error('That file isn’t there any more');
          return file;
        });
        return saveTargets(
          runs.savesTo(recipe, paths).map(({ to, why }, at) => {
            const { savedWhy } = savedPlaceOf({ to, why }, paths[at]);
            return { input: files[at], to, ...(savedWhy && { why: savedWhy }) };
          }),
        );
      },
    }),
    // Which recipes Finder's right-click menu shows, by id.
    defineMethod({
      name: 'recipes.finder',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => ({ ids: (await deps.finder?.shown()) ?? [] }),
    }),
    // Shows a kept recipe in Finder's right-click menu, under its name, or
    // takes it out. Only a recipe that is kept: its id is all the menu
    // item names.
    defineMethod({
      name: 'recipes.setFinder',
      scope: 'launcher',
      params: (raw) => {
        const { id, on } = fields(raw, ['id', 'on']);
        if (typeof on !== 'boolean') throw new Error('Invalid request');
        return { id: idOf(id), on };
      },
      run: async (_ctx, { id, on }) => {
        const finder = deps.finder;
        if (!finder) throw new Error('Recipes can’t be shown in Finder here');
        const { recipe } = await store.get(id);
        await finder.set({ id, name: recipe.name }, on);
        return {};
      },
    }),
    // Takes every recipe out of Finder's menu, as Offlane is uninstalled.
    defineMethod({
      name: 'recipes.removeFromFinder',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: async () => {
        await deps.finder?.removeAll();
        return {};
      },
    }),
    // The runs kept, newest first: those under way, and those lately ended.
    defineMethod({
      name: 'recipes.runs',
      scope: 'launcher',
      params: (raw) => fields(raw, []),
      run: () => ({ runs: deps.runs?.list() ?? [] }),
    }),
    defineMethod({
      name: 'recipes.cancelRun',
      scope: 'launcher',
      params: byRun,
      run: (_ctx, { run }) => {
        deps.runs?.cancel(run);
        return {};
      },
    }),
    // Moves to the Trash what a run saved, unchanged since; says how many
    // went and how many were left, and in `theirs`, when there are any, how
    // many of those left haven't changed and are only another run's too.
    defineMethod({
      name: 'recipes.undoRun',
      scope: 'launcher',
      params: byRun,
      run: async (_ctx, { run }) =>
        (await deps.runs?.undo(run)) ?? { moved: 0, left: 0 },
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
      throw new Error(
        `The recipe couldn’t be saved in the ${SAVE_FOLDER_NAME}`,
      );
    }
  }
  throw new Error(`The recipe couldn’t be saved in the ${SAVE_FOLDER_NAME}`);
}

/** Adds the recipes' methods to `registry`. */
export function addRecipeMethods(
  registry: Registry,
  deps: RecipeMethodsDeps,
): void {
  for (const method of recipeMethods(deps)) registry.add(method);
}
