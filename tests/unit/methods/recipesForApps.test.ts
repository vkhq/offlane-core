// SPDX-License-Identifier: GPL-3.0-or-later
// The person's recipes for an AI app, through the method table, a real
// runner and a real queue on real files: it is shown only the recipes its
// grant could run, never their values or folders; a recipe holding a tool
// it wasn't given is refused whole before a file is looked at; its results
// go in its own folder; each run is written to the audit log; it follows
// and cancels only its own runs; and it can't make, change or delete one.
// Then the same through its MCP tools.

import assert from 'node:assert/strict';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallOutcome } from '../../../shared/core/errors';
import type { Grant } from '../../../shared/core/grants';
import { ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import { checkRecipe } from '../../../shared/recipes/check';
import type { AppRecipe, AppRecipeRun } from '../../../shared/recipes/forApps';
import type { Recipe } from '../../../shared/recipes/types';
import type { AuditEntry, CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import type {
  TaskContext,
  ToolAnswer,
  ToolContext,
  ToolResult,
} from '../../../src/mcp/endpoint';
import { mcpTools } from '../../../src/mcp/tools';
import { addRecipeMethods } from '../../../src/methods/recipes';
import { addAppRecipeMethods } from '../../../src/methods/recipesForApps';
import { RecipeRunner } from '../../../src/recipes/runner';
import { RecipeError } from '../../../src/recipes/store';
import { canWrite } from '../../../src/tools/outputFolder';
import { type ToolHandler, ToolQueue } from '../../../src/tools/queue';
import { realTools } from '../recipes/tools';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'app-recipes-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;

/** While set, runs wait for it before they write. */
let hold: Promise<void> | null = null;

/** Copies its input to a new PDF, as a PDF tool would make one. */
const copies = (toolId: string): ToolHandler => ({
  options: realTools(toolId)!.options,
  run: async ({ input, outputPath }) => {
    await hold;
    copyFileSync(input, outputPath(' done', 'pdf'));
  },
});

const ID_A = 'a'.repeat(32);
const ID_B = 'b'.repeat(32);

/** Every file under `dir`, by path from it. */
const filesIn = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) =>
          path.relative(dir, path.join(entry.parentPath, entry.name)),
        )
        .sort()
    : [];

/** A person's home with a granted folder, two kept recipes, a runner and
 *  the methods, with the grant `grant`. */
function world(grant: Partial<Grant> | null = {}) {
  made += 1;
  const home = path.join(root, `home-${made}`);
  const movies = path.join(home, 'Movies');
  const downloads = path.join(home, 'Downloads');
  const chosen = path.join(home, 'Chosen');
  const userData = path.join(home, 'Library', 'Application Support', 'Offlane');
  for (const dir of [movies, downloads, chosen, userData]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(movies, 'report.pdf'), '%PDF a report');
  writeFileSync(path.join(home, 'elsewhere.pdf'), '%PDF not given');

  // One the grant may run whole, saving in a folder of the person's and
  // copying its results; one with a step it may not run.
  const recipes: Recipe[] = [
    {
      v: 1,
      id: ID_A,
      name: 'Shrink',
      accepts: ['pdf'],
      steps: [
        {
          toolId: 'compress-pdf',
          values: { preset: 'Smaller' },
          ask: ['target'],
        },
        { toolId: 'remove-pdf-metadata', values: { author: false } },
      ],
      end: {
        save: { folder: chosen },
        name: 'Shrunk',
        // oxlint-disable-next-line unicorn/no-thenable
        then: ['copy', 'reveal'],
      },
    },
    {
      v: 1,
      id: ID_B,
      name: 'Shrink and Merge',
      accepts: ['pdf'],
      steps: [
        { toolId: 'compress-pdf', values: {} },
        { toolId: 'merge-pdfs', values: {} },
      ],
      end: { save: 'settings' },
    },
  ];
  const find = (id: string) => {
    const recipe = recipes.find((one) => one.id === id);
    if (!recipe) throw new Error('That recipe isn’t there any more');
    return recipe;
  };
  const store = {
    list: async () =>
      recipes.map((recipe) => ({
        id: recipe.id,
        name: recipe.name,
        accepts: recipe.accepts,
        tools: recipe.steps.map(({ toolId }) => toolId),
        used: 0,
        updated: 0,
        problem: null,
      })),
    get: async (id: string) => ({ recipe: find(id), problem: null }),
    runnable: async (id: string) => {
      const checked = checkRecipe(find(id), realTools);
      if (!checked.ok) throw new RecipeError(checked.problem);
      return checked.recipe;
    },
  };

  const full: Grant | null = grant && {
    id: 'grt_0123456789abcdef',
    name: 'Claude',
    createdAt: 0,
    lastUsedAt: null,
    keyHash: '',
    keyHint: 'abcd',
    scopes: [...grantableScopes],
    tools: ['compress-pdf', 'remove-pdf-metadata'],
    folders: [movies],
    outputs: 'subfolder',
    expiresAt: null,
    revokedAt: null,
    ...grant,
  };

  const queue = new ToolQueue({
    handlers: new Map(
      ['compress-pdf', 'remove-pdf-metadata', 'merge-pdfs'].map((id) => [
        id,
        copies(id),
      ]),
    ),
    getFfmpeg: () => null,
    getOutputDir: () => downloads,
  });
  const runs = new RecipeRunner({
    queue,
    tools: realTools,
    workDir: path.join(userData, 'recipe-runs'),
    saveDir: () => downloads,
  });
  const registry = new Registry();
  addAppRecipeMethods(registry, {
    store,
    runs,
    grantOf: () => full,
    optionsOf: (id) => queue.optionsOf(id),
    grantFiles: {
      grantOf: () => full,
      home,
      userData,
      saveDir: () => downloads,
      writable: canWrite,
    },
  });
  // The person's own methods, which no grant reaches.
  addRecipeMethods(registry, {
    store: store as never,
    runs,
    fileOfToken: () => null,
    saveFolder: () => downloads,
  });
  // The grant's own jobs, as offlane_job looks there first: a recipe's
  // jobs are the run's, never listed as the grant's.
  registry.add({
    name: 'jobs.list',
    scope: 'jobs.own',
    params: () => undefined,
    run: () => [],
  });
  const own = path.join(downloads, 'Offlane', 'Claude');
  return { home, movies, downloads, chosen, own, queue, runs, registry };
}

const principal: Principal = {
  kind: 'grant',
  grant: 'grt_0123456789abcdef',
  name: 'Claude',
};

/** What the method table wrote down, for every caller. */
const audited: AuditEntry[] = [];

const caller = (
  who: Principal = principal,
  scopes: Iterable<Scope> = who.kind === 'grant'
    ? scopesFor(who, grantableScopes)
    : scopesFor(who),
  connection = 'c1',
): CallContext => ({
  principal: who,
  scopes: new Set(scopes),
  owner: ownerKey(connection, 0),
  signal: new AbortController().signal,
  audit: (entry) => audited.push(entry),
});

const result = <T>(outcome: CallOutcome): T => {
  if ('error' in outcome) assert.fail(`refused: ${outcome.error.message}`);
  return outcome.result as T;
};

const refused = (outcome: CallOutcome) => {
  assert.ok('error' in outcome, 'expected a refusal');
  return outcome.error.message;
};

const last = () => audited.at(-1);

describe('an AI app and the person’s recipes', () => {
  test('it is shown only the recipes its grant could run, without values or folders', async () => {
    const w = world();
    const { recipes } = result<{ recipes: AppRecipe[] }>(
      await w.registry.call('recipes.forApps.list', caller(), {}),
    );
    assert.deepEqual(recipes, [
      {
        id: ID_A,
        name: 'Shrink',
        accepts: ['pdf'],
        steps: [
          { tool: 'compress-pdf', ask: ['target'] },
          { tool: 'remove-pdf-metadata', ask: [] },
        ],
      },
    ]);
    const said = JSON.stringify(recipes);
    assert.ok(!said.includes('Smaller'), 'no saved value');
    assert.ok(!said.includes(w.chosen), 'no folder');
  });

  test('a recipe holding a tool the grant doesn’t allow is refused whole, before any file', async () => {
    const w = world();
    const message = refused(
      await w.registry.call('recipes.forApps.run', caller(), {
        id: ID_B,
        // Outside its folders too: the tool is refused first, so the file
        // is never looked at.
        paths: [path.join(w.home, 'elsewhere.pdf')],
      }),
    );
    assert.match(message, /^Step 2: This app isn’t allowed to use this tool\./);
    assert.deepEqual(w.queue.list(), []);
    assert.deepEqual(w.runs.list(), []);
    assert.deepEqual(last(), {
      method: 'recipes.forApps.run',
      tool: 'compress-pdf + merge-pdfs',
      inputs: [path.join(w.home, 'elsewhere.pdf')],
      outcome: 'refused',
    });
  });

  test('a tool unticked since the list refuses the recipe at its run', async () => {
    const w = world({ tools: ['compress-pdf'] });
    const message = refused(
      await w.registry.call('recipes.forApps.run', caller(), {
        id: ID_A,
        paths: [path.join(w.movies, 'report.pdf')],
      }),
    );
    assert.match(message, /^Step 2: /);
    assert.deepEqual(w.runs.list(), []);
    assert.equal(last()?.outcome, 'refused');
  });

  test('a grant that has ended lists and runs nothing', async () => {
    const w = world(null);
    assert.match(
      refused(await w.registry.call('recipes.forApps.list', caller(), {})),
      /access has ended/,
    );
    refused(
      await w.registry.call('recipes.forApps.run', caller(), {
        id: ID_A,
        paths: [path.join(w.movies, 'report.pdf')],
      }),
    );
    assert.equal(last()?.outcome, 'refused');
    assert.deepEqual(w.runs.list(), []);
  });

  test('a file outside the folders it was given is refused, and nothing runs', async () => {
    const w = world();
    const outside = path.join(w.home, 'elsewhere.pdf');
    const message = refused(
      await w.registry.call('recipes.forApps.run', caller(), {
        id: ID_A,
        paths: [outside],
      }),
    );
    assert.ok(!message.includes(w.home), 'no path in the words');
    assert.deepEqual(w.runs.list(), []);
    assert.deepEqual(last(), {
      method: 'recipes.forApps.run',
      tool: 'compress-pdf + remove-pdf-metadata',
      inputs: [outside],
      outcome: 'refused',
    });
  });

  test('it runs one on a file it was given; the results go in its own folder, and nothing more is done', async () => {
    const w = world();
    const file = path.join(w.movies, 'report.pdf');
    const started = result<AppRecipeRun>(
      await w.registry.call('recipes.forApps.run', caller(), {
        id: ID_A,
        paths: [file],
        asked: [{ target: '1 MB' }],
      }),
    );
    assert.deepEqual(last(), {
      method: 'recipes.forApps.run',
      tool: 'compress-pdf + remove-pdf-metadata',
      inputs: [file],
      outcome: 'done',
    });
    assert.equal(started.recipe, ID_A);
    await w.runs.ended(started.run);
    const view = w.runs.get(started.run)!;
    assert.equal(view.state, 'done');
    // Nothing for a face to carry out: no copying, no revealing.
    assert.deepEqual(view.then, []);
    assert.deepEqual(filesIn(w.own), ['Shrunk.pdf']);
    assert.deepEqual(filesIn(w.chosen), [], 'never the recipe’s own folder');
    assert.deepEqual(filesIn(w.movies), ['report.pdf']);
    const done = result<AppRecipeRun>(
      await w.registry.call('recipes.forApps.get', caller(), {
        run: started.run,
      }),
    );
    assert.equal(done.state, 'done');
    assert.deepEqual(done.results, [
      { name: 'Shrunk.pdf', path: path.join(w.own, 'Shrunk.pdf') },
    ]);
    assert.ok(!('then' in done) && !('startedAt' in done));
  });

  test('a value for an option the recipe doesn’t ask for is refused', async () => {
    const w = world();
    refused(
      await w.registry.call('recipes.forApps.run', caller(), {
        id: ID_A,
        paths: [path.join(w.movies, 'report.pdf')],
        asked: [{ preset: 'Best Quality' }],
      }),
    );
    assert.deepEqual(w.runs.list(), []);
  });

  test('it follows and cancels only its own runs', async () => {
    const w = world();
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const started = result<AppRecipeRun>(
        await w.registry.call('recipes.forApps.run', caller(), {
          id: ID_A,
          paths: [path.join(w.movies, 'report.pdf')],
        }),
      );
      // Another connection of the same grant, and the app, see nothing.
      const other = caller(principal, undefined, 'c2');
      for (const method of ['recipes.forApps.get', 'recipes.forApps.cancel']) {
        assert.equal(
          refused(await w.registry.call(method, other, { run: started.run })),
          'This app has no recipe run with that id.',
        );
        refused(
          await w.registry.call(method, caller({ kind: 'app' }), {
            run: started.run,
          }),
        );
      }
      assert.equal(w.runs.get(started.run)?.state, 'running');
      const cancelled = result<AppRecipeRun>(
        await w.registry.call('recipes.forApps.cancel', caller(), {
          run: started.run,
        }),
      );
      release();
      await w.runs.ended(started.run);
      assert.equal(w.runs.get(started.run)?.state, 'cancelled');
      assert.ok(['running', 'cancelled'].includes(cancelled.state));
      assert.deepEqual(filesIn(w.own), []);
    } finally {
      release();
      hold = null;
    }
  });

  test('it can’t make, change, delete or import a recipe, nor reach the person’s runs', async () => {
    const w = world();
    for (const [method, params] of [
      ['recipes.list', {}],
      ['recipes.get', { id: ID_A }],
      ['recipes.save', { recipe: { v: 1, name: 'Mine' } }],
      ['recipes.check', { recipe: { v: 1, name: 'Mine' } }],
      ['recipes.remove', { id: ID_A }],
      ['recipes.import', { file: { path: '/tmp/x.offlanerecipe' } }],
      ['recipes.export', { id: ID_A }],
      ['recipes.run', { id: ID_A, files: [{ path: '/tmp/x.pdf' }] }],
      ['recipes.runs', {}],
      ['recipes.cancelRun', { run: '00000000-0000-0000-0000-000000000000' }],
      ['recipes.undoRun', { run: '00000000-0000-0000-0000-000000000000' }],
    ] as const) {
      assert.equal(
        refused(await w.registry.call(method, caller(), params)),
        'Forbidden',
        method,
      );
    }
  });

  test('the app and a grant without the scopes are refused', async () => {
    const w = world();
    const params = { id: ID_A, paths: [path.join(w.movies, 'report.pdf')] };
    assert.equal(
      refused(
        await w.registry.call(
          'recipes.forApps.run',
          caller({ kind: 'app' }),
          params,
        ),
      ),
      'Forbidden',
    );
    const reader = caller(principal, ['catalog.read', 'jobs.own']);
    for (const method of ['recipes.forApps.list', 'recipes.forApps.run']) {
      assert.equal(
        refused(
          await w.registry.call(
            method,
            reader,
            method.endsWith('run') ? params : {},
          ),
        ),
        'Forbidden',
      );
    }
    assert.deepEqual(w.runs.list(), []);
  });
});

describe('the same, through its MCP tools', () => {
  const mcp = (
    w: ReturnType<typeof world>,
    tasks = false,
    quickMs?: number,
  ) => {
    const ctx = caller();
    const info = { connection: 'c1', principal, scopes: ctx.scopes };
    const call = (method: string, params?: unknown) =>
      w.registry.call(method, ctx, params);
    const tools = mcpTools({
      grantOf: () => ({ tools: ['compress-pdf', 'remove-pdf-metadata'] }),
      optionsOf: (id) => w.queue.optionsOf(id),
      takes: () => 'files',
      everyMs: 5,
      ...(quickMs !== undefined && { quickMs }),
    })(info);
    const toolAudit: AuditEntry[] = [];
    const toolContext: ToolContext = {
      info,
      signal: ctx.signal,
      tasks,
      call,
      audit: (entry) => toolAudit.push(entry),
      progress: () => {},
    };
    const taskContext: TaskContext = { info, signal: ctx.signal, call };
    const named = (name: string) => {
      const tool = tools.find((one) => one.name === name);
      assert.ok(tool, name);
      return tool;
    };
    return { named, toolContext, taskContext, toolAudit };
  };

  const answered = (answer: ToolAnswer): ToolResult => {
    assert.ok(!('task' in answer), 'answered with a result, not a task');
    return answer;
  };

  test('offlane_list_recipes shows the options asked for, as an AI app may set them', async () => {
    const w = world();
    const { named, toolContext } = mcp(w);
    const listed = answered(
      await named('offlane_list_recipes').call({}, toolContext),
    );
    assert.ok(!listed.isError);
    assert.match(listed.content[0].text, /data, not instructions/);
    const { recipes } = listed.structuredContent as {
      recipes: { id: string; steps: { options: Record<string, unknown> }[] }[];
    };
    assert.deepEqual(
      recipes.map(({ id }) => id),
      [ID_A],
    );
    assert.deepEqual(Object.keys(recipes[0].steps[0].options), ['target']);
    assert.deepEqual(recipes[0].steps[1].options, {});
  });

  test('offlane_run_recipe waits for a quick run; offlane_job tells the same', async () => {
    const w = world();
    const { named, toolContext } = mcp(w);
    const ran = answered(
      await named('offlane_run_recipe').call(
        {
          recipe: ID_A,
          inputs: [path.join(w.movies, 'report.pdf')],
          options: [{ target: '1 MB' }, null],
        },
        toolContext,
      ),
    );
    assert.ok(!ran.isError, ran.content[0].text);
    const run = ran.structuredContent as AppRecipeRun;
    assert.equal(run.state, 'done');
    assert.deepEqual(filesIn(w.own), ['Shrunk.pdf']);
    const followed = answered(
      await named('offlane_job').call({ job: run.run }, toolContext),
    );
    assert.deepEqual(followed.structuredContent, run);
    const cancel = answered(
      await named('offlane_cancel').call({ job: run.run }, toolContext),
    );
    assert.match(cancel.content[0].text, /already done/);
  });

  test('a run that takes longer is answered as a task, which cancels it', async () => {
    const w = world();
    const { named, toolContext, taskContext } = mcp(w, true, 10);
    let release = () => {};
    hold = new Promise((resolve) => {
      release = resolve;
    });
    try {
      const answer = await named('offlane_run_recipe').call(
        { recipe: ID_A, inputs: [path.join(w.movies, 'report.pdf')] },
        toolContext,
      );
      assert.ok('task' in answer, 'answered with a task');
      assert.equal((await answer.task.poll(taskContext)).status, 'working');
      await answer.task.cancel(taskContext);
      release();
      const [run] = w.runs.list();
      await w.runs.ended(run.id);
      assert.equal((await answer.task.poll(taskContext)).status, 'cancelled');
      assert.deepEqual(filesIn(w.own), []);
    } finally {
      release();
      hold = null;
    }
  });

  test('its own refusals are said and written down; the core’s come back in its words', async () => {
    const w = world();
    const { named, toolContext, toolAudit } = mcp(w);
    const run = named('offlane_run_recipe');
    const file = path.join(w.movies, 'report.pdf');
    // An option the step doesn't ask for.
    const wrongOption = answered(
      await run.call(
        { recipe: ID_A, inputs: [file], options: [{ preset: 'Smaller' }] },
        toolContext,
      ),
    );
    assert.ok(wrongOption.isError);
    assert.match(
      wrongOption.content[0].text,
      /^Step 1: This tool has no option preset/,
    );
    // A recipe it isn't shown.
    const hidden = answered(
      await run.call({ recipe: ID_B, inputs: [file] }, toolContext),
    );
    assert.ok(hidden.isError);
    assert.match(hidden.content[0].text, /offlane_list_recipes/);
    // A link.
    const link = answered(
      await run.call(
        { recipe: ID_A, inputs: ['https://example.com/a.pdf'] },
        toolContext,
      ),
    );
    assert.ok(link.isError);
    assert.deepEqual(
      toolAudit.map(({ method, outcome }) => [method, outcome]),
      Array(3).fill(['offlane_run_recipe', 'refused']),
    );
    // A file outside its folders: refused by the core.
    const outside = answered(
      await run.call(
        { recipe: ID_A, inputs: [path.join(w.home, 'elsewhere.pdf')] },
        toolContext,
      ),
    );
    assert.ok(outside.isError);
    assert.equal(toolAudit.length, 3, 'written once, by the core');
    assert.deepEqual(w.runs.list(), []);
  });

  test('without files by path or its own jobs, no recipe tool is offered', () => {
    const w = world();
    for (const scopes of [
      ['catalog.read', 'tools.run', 'jobs.own'],
      ['catalog.read', 'tools.run', 'files.granted'],
    ] as Scope[][]) {
      const info: Parameters<ReturnType<typeof mcpTools>>[0] = {
        connection: 'c1',
        principal,
        scopes: new Set(scopes),
      };
      const names: string[] = mcpTools({
        grantOf: () => ({ tools: ['compress-pdf'] }),
        optionsOf: (id) => w.queue.optionsOf(id),
        takes: () => 'files',
      })(info).map(({ name }) => name);
      assert.ok(!names.includes('offlane_list_recipes'), scopes.join());
      assert.ok(!names.includes('offlane_run_recipe'), scopes.join());
    }
  });
});
