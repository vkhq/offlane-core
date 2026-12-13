// SPDX-License-Identifier: GPL-3.0-or-later
// Recipes for a connected AI app: it may list the person's recipes it could
// run, run one on files it was given, and follow or cancel its own runs. It
// can't make, change, delete or import one: those stay with `launcher`,
// which no grant holds. Listing and running need `tools.run`, and
// following and cancelling `jobs.own`, so a grant does nothing here that it
// couldn't do one tool at a time.
//
// Every step is checked against the grant as it is now, as a single tool's
// run is (grants/tools.ts), with the values the recipe holds and those the
// app gives: a recipe holding a tool the grant doesn't allow is refused
// whole, before any file it names is looked at. Its files are named by path
// and checked as a tool's are (grants/paths.ts); its results go in its own
// folder, never where the recipe would save the person's. Each run it asks
// for is written to the audit log, whether it ran or not.
//
// No Electron import.
import {
  appRecipeOf,
  type AppRecipe,
  type AppRecipeRun,
  appRunEnd,
  appRunOf,
  refusedStep,
} from '../../shared/recipes/forApps';
import { isRecipeId, MAX_STEPS, type Values } from '../../shared/recipes/types';
import type { Grant } from '../../shared/core/grants';
import type { ToolExposure } from '../../shared/core/exposure';
import type { Options } from '../../shared/tools';
import { type CallContext, defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import { closeAll, PathError } from '../grants/paths';
import { checkGrantRun, ToolRefusedError } from '../grants/tools';
import type { RecipeRunner } from '../recipes/runner';
import type { RecipeStore } from '../recipes/store';
import { holds } from './jobs';
import { type GrantFiles, grantedFiles } from './tools';

export type AppRecipeMethodsDeps = {
  store: Pick<RecipeStore, 'list' | 'get' | 'runnable'>;
  /** Runs them; without it, a recipe can't be run here. */
  runs?: Pick<RecipeRunner, 'start' | 'get' | 'cancel' | 'ownerOf'>;
  /** A grant as it stands now, or null once it has ended. */
  grantOf: (grant: string) => Pick<Grant, 'tools'> | null;
  /** A tool's options, to find those that hold a password. */
  optionsOf: (toolId: string) => Options | undefined;
  /** How a tool is classed for AI apps; the shared table unless a test
   *  says otherwise. */
  exposureOf?: (toolId: string) => ToolExposure;
  /** What an AI app's paths are checked against, and where its results
   *  go. */
  grantFiles: GrantFiles;
};

/** The most files one run of an AI app's may name, as a tool's run. */
export const MAX_APP_RECIPE_FILES = 100;

/** The longest path taken. */
const MAX_PATH = 4096;

const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A params object's fields; anything else is refused. */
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

/** Only an AI app or the command line, each by its grant, comes here: the
 *  app has the recipes' own methods. */
function grantOf(ctx: CallContext): string {
  if (ctx.principal.kind !== 'grant') throw new Error('Forbidden');
  return ctx.principal.grant;
}

/** The values given for this run, by step: only their shape here. */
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

function runParams(raw: unknown) {
  const { id, paths, asked } = fields(raw, ['id', 'paths', 'asked']);
  if (
    !isRecipeId(id) ||
    !Array.isArray(paths) ||
    paths.length === 0 ||
    paths.length > MAX_APP_RECIPE_FILES ||
    !paths.every(
      (one) =>
        typeof one === 'string' && one.length > 0 && one.length <= MAX_PATH,
    )
  ) {
    throw new Error('Invalid request');
  }
  return { id, paths: paths as string[], asked: askedOf(asked) };
}

const byRun = (raw: unknown) => {
  const { run } = fields(raw, ['run']);
  if (typeof run !== 'string' || !RUN_ID.test(run)) {
    throw new Error('Invalid request');
  }
  return { run };
};

/** Words for a run this caller can't see, whether or not it exists. */
const NO_RUN = 'This app has no recipe run with that id.';

/** The audit log's line for a run: one id for each step, in order, cut to
 *  fit where the log keeps a tool's id. */
const toolsLine = (tools: readonly string[]) => tools.join(' + ');

export function appRecipeMethods(
  deps: AppRecipeMethodsDeps,
): Method<unknown, unknown>[] {
  const { store } = deps;

  /** The scopes a grant holds that count, as everywhere else. */
  const counted = (ctx: CallContext) =>
    new Set([...ctx.scopes].filter((scope) => holds(ctx, scope)));

  /** Why a grant may not run one step, with the values it would run with;
   *  null when it may. */
  const refusal = (
    ctx: CallContext,
    grant: Pick<Grant, 'tools'> | null,
    toolId: string,
    values: Values,
  ): string | null => {
    try {
      checkGrantRun({
        grant,
        scopes: counted(ctx),
        toolId,
        options: deps.optionsOf(toolId) ?? {},
        values,
        ...(deps.exposureOf && { exposure: deps.exposureOf(toolId) }),
      });
      return null;
    } catch (error) {
      if (error instanceof ToolRefusedError) return error.message;
      throw error;
    }
  };

  /** A run that is this caller's, or null. */
  const ownRun = (ctx: CallContext, run: string) =>
    deps.runs?.ownerOf(run) === ctx.owner ? deps.runs.get(run) : null;

  const methods = [
    // The recipes this app could run: those whose every step its grant
    // allows, with the values each holds. One it couldn't run at all is
    // never named; one that no longer fits the tools says so.
    defineMethod({
      name: 'recipes.forApps.list',
      scope: 'tools.run',
      params: (raw) => fields(raw, []),
      run: async (ctx): Promise<{ recipes: AppRecipe[] }> => {
        const grant = deps.grantOf(grantOf(ctx));
        if (!grant) throw new Error('This app’s access has ended.');
        const recipes: AppRecipe[] = [];
        for (const summary of await store.list()) {
          let found: Awaited<ReturnType<typeof store.get>>;
          try {
            found = await store.get(summary.id);
          } catch {
            // Deleted since it was listed.
            continue;
          }
          const refused = refusedStep(found.recipe, (step) =>
            refusal(ctx, grant, step.toolId, step.values),
          );
          if (refused) continue;
          recipes.push(appRecipeOf(found.recipe, found.problem));
        }
        return { recipes };
      },
    }),
    // Runs a recipe on files the app was given, as its grant is now. Its
    // results go in the app's own folder.
    defineMethod({
      name: 'recipes.forApps.run',
      scope: 'tools.run',
      params: runParams,
      run: async (ctx, { id, paths, asked }): Promise<AppRecipeRun> => {
        const grantId = grantOf(ctx);
        let tools: string[] = [];
        const audit = (outcome: 'done' | 'failed' | 'refused') =>
          ctx.audit({
            method: 'recipes.forApps.run',
            ...(tools.length > 0 && { tool: toolsLine(tools) }),
            inputs: paths,
            outcome,
          });
        try {
          const runs = deps.runs;
          if (!runs) throw new Error('Recipes can’t be run now');
          const grant = deps.grantOf(grantId);
          if (!grant) throw new ToolRefusedError('ended');
          const recipe = await store.runnable(id);
          tools = recipe.steps.map(({ toolId }) => toolId);
          // Every step, with the values it would run with, before any file
          // is looked at: one refused refuses them all.
          const refused = refusedStep(recipe, (step, at) =>
            refusal(ctx, grant, step.toolId, {
              ...step.values,
              ...asked[at],
            }),
          );
          if (refused) throw new StepRefusedError(refused.message);
          const granted = await grantedFiles(ctx, paths, deps.grantFiles);
          let run: string;
          try {
            // Asked again just before the run is given them: a file swapped
            // since it was opened is refused.
            const same = await Promise.all(
              granted.held.map((one) => one.stillSame()),
            );
            if (same.some((ok) => !ok)) {
              throw new Error(
                'That file changed while Offlane was opening it.',
              );
            }
            run = runs.start(
              { ...recipe, end: appRunEnd(recipe.end, granted.saveDir) },
              {
                paths: granted.held.map((one) => one.path),
                asked,
                recipeId: id,
                owner: ctx.owner,
              },
            );
          } finally {
            // Held only while the run is checked and started: each step's
            // job looks its files up again as it does.
            await closeAll(granted.held);
          }
          const view = runs.get(run);
          if (!view) throw new Error('The recipe couldn’t be started');
          audit('done');
          return appRunOf(view);
        } catch (error) {
          audit(
            error instanceof ToolRefusedError ||
              error instanceof StepRefusedError ||
              error instanceof PathError ||
              (error as Error | null)?.message === 'Forbidden'
              ? 'refused'
              : 'failed',
          );
          throw error;
        }
      },
    }),
    // Where one of its runs has got, and once it has ended, what it saved.
    defineMethod({
      name: 'recipes.forApps.get',
      scope: 'jobs.own',
      params: byRun,
      run: (ctx, { run }): AppRecipeRun => {
        grantOf(ctx);
        const view = ownRun(ctx, run);
        if (!view) throw new Error(NO_RUN);
        return appRunOf(view);
      },
    }),
    // Cancels one of its runs still under way: what it made along the way
    // is deleted, and nothing is saved.
    defineMethod({
      name: 'recipes.forApps.cancel',
      scope: 'jobs.own',
      params: byRun,
      run: (ctx, { run }): AppRecipeRun => {
        grantOf(ctx);
        if (!ownRun(ctx, run)) throw new Error(NO_RUN);
        deps.runs?.cancel(run);
        const view = ownRun(ctx, run);
        if (!view) throw new Error(NO_RUN);
        return appRunOf(view);
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** A step the grant may not run, which refuses the recipe whole. */
class StepRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StepRefusedError';
  }
}

/** Adds recipes for AI apps to `registry`. */
export function addAppRecipeMethods(
  registry: Registry,
  deps: AppRecipeMethodsDeps,
): void {
  for (const method of appRecipeMethods(deps)) registry.add(method);
}
