// SPDX-License-Identifier: GPL-3.0-or-later
// Where a finished run says each result was saved, and why: for a tool's
// run, a recipe's and a launcher run alike, by the same queue and recipe
// runner a real run uses, in folders of their own. What is said after a run
// is held to what was said of the same input before it.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../src/api/method';
import { Registry } from '../../src/api/registry';
import { QuickRuns } from '../../src/launcher/features/quickrun';
import { Held } from '../../src/launcher/held';
import type { HeldSavesDeps } from '../../src/launcher/heldRun';
import { addToolMethods } from '../../src/methods/tools';
import { RecipeRunner } from '../../src/recipes/runner';
import {
  inFolder,
  isInside,
  type SavePlace,
} from '../../src/tools/outputFolder';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { savedPlaceOf } from '../../src/tools/saveWhy';
import type { CallOutcome } from '../../shared/core/errors';
import { localOwner } from '../../shared/core/owner';
import { scopesFor } from '../../shared/core/principal';
import type { FileKind } from '../../shared/fileKinds';
import { type ToolInfo, toolsForKinds } from '../../shared/launcher/fileTools';
import type { Launch } from '../../shared/launcher/launch';
import type { RecipeRunView } from '../../shared/recipes/run';
import type { Recipe } from '../../shared/recipes/types';
import {
  type SavedPlace,
  savedAwayLine,
  type SaveTargets,
  type SaveWhy,
} from '../../shared/saveTargets';
import type { ToolJob } from '../../shared/tools';
import type { Job } from '../../shared/types';
import { realTools } from './recipes/tools';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'saved-place-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** A tool that writes one file for each it is given. */
const echo: ToolHandler = {
  options: {},
  accepts: 'both',
  run: async ({ input, outputPath }) => {
    writeFileSync(outputPath(' done', 'txt'), path.basename(input));
  },
};

/** One that takes all its files together, as Merge PDFs does. */
const join: ToolHandler = {
  options: {},
  combines: true,
  run: async ({ outputPath }) => writeFileSync(outputPath('', 'txt'), 'one'),
};

/** One that changes its files where they are, as Batch Rename does. */
const rename: ToolHandler = {
  options: {},
  inPlace: true,
  run: async () => {},
};

const compress: Launch = {
  kind: 'instant',
  action: 'Compress',
  words: { doing: 'Compressing', done: 'Compressed' },
};
const tools: ToolInfo[] = [
  { id: 'compress-video', name: 'Compress Video', accepts: ['video'] },
  { id: 'compress-images', name: 'Compress Images', accepts: ['image'] },
];
/** How each tool runs from the launcher, by id. */
const launchOf = (id: string) =>
  ['compress-video', 'compress-images', 'join'].includes(id)
    ? compress
    : undefined;
const toolsFor = (kinds: FileKind[]) => toolsForKinds(kinds, tools, [], {}, 0);

const RECIPE_ID = 'a'.repeat(32);
const DOWNLOAD_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const app: CallContext = {
  principal: { kind: 'app' },
  scopes: scopesFor({ kind: 'app' }),
  owner: localOwner(1),
  signal: new AbortController().signal,
  audit: () => {},
};

/** Waits until `ready` says so, a few milliseconds at a time. */
async function until<T>(ready: () => T | undefined | null | false) {
  for (let tries = 0; tries < 2000; tries += 1) {
    const found = ready();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('it never ended');
}

let made = 0;

/** A queue, a recipe runner and the launcher's runs, as a core puts them
 *  together, in a folder of their own with Save Results as `place`. */
function world(place: SavePlace) {
  made += 1;
  const dir = path.join(root, `world-${made}`);
  const save = path.join(dir, 'Saved');
  const inbox = path.join(dir, 'Inbox');
  const other = path.join(dir, 'Other');
  const temp = path.join(dir, 'Temp');
  const captures = path.join(dir, 'captures');
  const locked = path.join(dir, 'Locked');
  const own = path.join(dir, 'Own');
  for (const folder of [save, inbox, other, temp, captures, locked, own]) {
    mkdirSync(folder, { recursive: true });
  }
  const setting = { place };
  const temporary = (folder: string) => isInside(folder, temp);
  const cleared = inFolder(captures);
  const canWrite = (folder: string) => path.basename(folder) !== 'Locked';
  const queue = new ToolQueue({
    handlers: new Map([
      ['compress-video', echo],
      ['compress-images', echo],
      ['join', join],
      ['rename', rename],
    ]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
    savePlace: () => setting.place,
    temporary,
    cleared,
    canWrite,
  });
  const runner = new RecipeRunner({
    queue,
    tools: realTools,
    workDir: path.join(dir, 'work'),
    saveDir: () => save,
    savePlace: () => setting.place,
    canWrite,
    temporary,
    cleared,
    look: async () => null,
    trash: async () => assert.fail('nothing is trashed'),
  });
  const quick = new QuickRuns({
    queue,
    chains: runner,
    ready: () => true,
    launchOf,
    visible: () => true,
    changed: () => {},
    notify: () => {},
  });
  // A kept recipe, as the store would give it, for files of `kind`.
  const recipe = (
    end: Recipe['end'],
    kind: 'video' | 'image' = 'video',
  ): Recipe => ({
    v: 1,
    id: RECIPE_ID,
    name: 'Small Files',
    accepts: [kind],
    steps: [
      {
        toolId: kind === 'video' ? 'compress-video' : 'compress-images',
        values: {},
      },
    ],
    end,
  });
  // The methods a page calls, with saved files by token and a download
  // that saved a file in the save folder.
  const tokens = new Map<string, string>();
  const file = (folder: string, name: string) => {
    const at = path.join(folder, name);
    writeFileSync(at, name);
    return at;
  };
  const downloaded = file(save, 'clip.mov');
  const registry = new Registry();
  addToolMethods(registry, {
    queue,
    catalog: {
      about: () => undefined,
      macReason: () => null,
      missingToolkit: () => null,
    },
    fileOfToken: (token) => tokens.get(token) ?? null,
    download: (id) =>
      id === DOWNLOAD_ID
        ? ({ status: 'completed', outputPath: downloaded } as Job)
        : undefined,
    renameInfo: async () => ({ files: [], folders: [] }) as never,
  });
  const call = async <T>(method: string, params: unknown): Promise<T> => {
    const outcome: CallOutcome = await registry.call(method, app, params);
    if ('error' in outcome) assert.fail(outcome.error.message);
    return outcome.result as T;
  };
  // What is held in the launcher, and where its rows would save.
  let next = 0;
  const held = new Held({
    toolsFor,
    launchOf,
    push: () => {},
    newId: () => `h${++next}`,
    recipesFor: () => [],
    stat: async () => {},
  });
  const heldDeps: HeldSavesDeps = {
    held,
    elsewhere: 'beside',
    toolSavesTo: (paths, toolId, at) =>
      queue.savesTo(paths, toolId, at && { place: at }),
    recipeSavesTo: async () => assert.fail('no recipe row is asked of'),
  };
  return {
    dir,
    save,
    inbox,
    other,
    temp,
    captures,
    locked,
    own,
    setting,
    queue,
    runner,
    quick,
    recipe,
    tokens,
    file,
    call,
    held,
    heldDeps,
  };
}
type World = ReturnType<typeof world>;

/** A finished job, once it has ended. */
const jobEnded = (w: World, id: string) =>
  until(() =>
    w.queue.list().find((job) => job.id === id && job.status === 'done'),
  );

/** A recipe's run, once it has ended. */
const runEnded = (w: World, id: string): Promise<RecipeRunView> =>
  until(() => {
    const run = w.runner.get(id);
    return run && run.state !== 'running' ? run : null;
  });

/** What a job says of where it saved. */
const placeOf = (job: Pick<ToolJob, 'savedTo' | 'savedWhy'>) => ({
  ...(job.savedTo && { savedTo: job.savedTo }),
  ...(job.savedWhy && { savedWhy: job.savedWhy }),
});

/** An answer given before a run, item by item, as places. */
const before = (answer: SaveTargets<unknown>): SavedPlace[] =>
  answer.items.map(({ to, why }) => ({
    savedTo: to,
    ...(why && { savedWhy: why }),
  }));

describe('the line said of a result saved away from its original', () => {
  test('one plain sentence for each reason worth saying', () => {
    const said = (savedWhy: SaveWhy) =>
      savedAwayLine({ savedTo: 'download-folder', savedWhy });
    assert.equal(
      said('pasted'),
      'Saved in your Download Folder: the original is in a temporary folder.',
    );
    assert.equal(
      said('link'),
      'Saved in your Download Folder: a link has no folder.',
    );
    for (const why of [
      'link',
      'download',
      'pasted',
      'capture',
      'recording',
      'unwritable',
      'split',
    ] as const) {
      assert.match(said(why) ?? '', /^Saved in your Download Folder: .+\.$/);
    }
  });

  test('none where the person chose it, or where it is beside', () => {
    assert.equal(savedAwayLine({ savedTo: 'download-folder' }), null);
    assert.equal(
      savedAwayLine({ savedTo: 'download-folder', savedWhy: 'setting' }),
      null,
    );
    assert.equal(savedAwayLine({ savedTo: 'beside' }), null);
    assert.equal(
      savedAwayLine({ savedTo: 'beside', savedWhy: 'in-place' }),
      null,
    );
    assert.equal(savedAwayLine({ savedTo: 'recipe-folder' }), null);
  });
});

describe('a tool’s finished run', () => {
  /** Asks tools.saveTargets of `params`, runs tools.run on the same, and
   *  gives what each said: the one input's place before, and after. */
  async function both(w: World, params: Record<string, unknown>) {
    const asked = await w.call<SaveTargets<unknown>>(
      'tools.saveTargets',
      params,
    );
    const jobs = await w.call<ToolJob[]>('tools.run', {
      values: {},
      ...params,
    });
    const done = await Promise.all(jobs.map((job) => jobEnded(w, job.id)));
    return { before: before(asked), after: done.map(placeOf) };
  }

  const cases: {
    name: string;
    place: SavePlace;
    tool?: string;
    input: (w: World) => Record<string, unknown>;
    said: SavedPlace;
  }[] = [
    {
      name: 'beside its original',
      place: 'beside',
      input: (w) => ({ files: [w.file(w.inbox, 'a.mov')] }),
      said: { savedTo: 'beside' },
    },
    {
      name: 'in the Download Folder, as Save Results says',
      place: 'folder',
      input: (w) => ({ files: [w.file(w.inbox, 'a.mov')] }),
      said: { savedTo: 'download-folder', savedWhy: 'setting' },
    },
    {
      name: 'a pasted file',
      place: 'beside',
      input: (w) => ({ files: [w.file(w.temp, 'Pasted.png')] }),
      said: { savedTo: 'download-folder', savedWhy: 'pasted' },
    },
    {
      name: 'a recording kept a while',
      place: 'beside',
      input: (w) => ({ files: [w.file(w.temp, 'Recording.m4a')] }),
      said: { savedTo: 'download-folder', savedWhy: 'recording' },
    },
    {
      name: 'a capture',
      place: 'beside',
      input: (w) => ({ files: [w.file(w.captures, 'Screenshot.png')] }),
      said: { savedTo: 'download-folder', savedWhy: 'capture' },
    },
    {
      name: 'a screen recording',
      place: 'beside',
      input: (w) => ({ files: [w.file(w.captures, 'Screen Recording.mov')] }),
      said: { savedTo: 'download-folder', savedWhy: 'recording' },
    },
    {
      name: 'a folder that can’t be saved in',
      place: 'beside',
      input: (w) => ({ files: [w.file(w.locked, 'a.mov')] }),
      said: { savedTo: 'download-folder', savedWhy: 'unwritable' },
    },
    {
      name: 'a link',
      place: 'beside',
      input: () => ({ files: [], links: ['https://a.test/video'] }),
      said: { savedTo: 'download-folder', savedWhy: 'link' },
    },
    {
      name: 'files in different folders, taken together',
      place: 'beside',
      tool: 'join',
      input: (w) => ({
        files: [w.file(w.inbox, 'a.txt'), w.file(w.other, 'b.txt')],
      }),
      said: { savedTo: 'download-folder', savedWhy: 'split' },
    },
    {
      name: 'a tool that changes its files where they are',
      place: 'folder',
      tool: 'rename',
      input: (w) => ({ files: [w.file(w.inbox, 'a.txt')] }),
      said: { savedTo: 'beside', savedWhy: 'in-place' },
    },
  ];

  for (const { name, place, tool = 'compress-video', input, said } of cases) {
    test(`${name}: says where, as was said before it ran`, async () => {
      const w = world(place);
      const { files = [], links = [] } = input(w) as {
        files?: string[];
        links?: string[];
      };
      // Named as the app names them: by token.
      const named = files.map((file, at) => {
        w.tokens.set(`t${at}`, file);
        return { token: `t${at}` };
      });
      const { before, after } = await both(w, {
        toolId: tool,
        files: named,
        links,
      });
      assert.deepEqual(after, [said]);
      // Each input before, the one job after: they agree.
      for (const one of before) assert.deepEqual(one, said);
    });
  }

  test('a download: its results are where it is, and said to be', async () => {
    const w = world('beside');
    const download = { source: 'download', jobId: DOWNLOAD_ID, index: 0 };
    const { before, after } = await both(w, {
      toolId: 'compress-video',
      outputs: [download],
    });
    const said = { savedTo: 'download-folder', savedWhy: 'download' };
    assert.deepEqual(before, [said]);
    assert.deepEqual(after, [said]);
  });

  test('a file the person picked in the Download Folder has nothing to explain', async () => {
    const w = world('beside');
    w.tokens.set('mine', path.join(w.save, 'clip.mov'));
    const { before, after } = await both(w, {
      toolId: 'compress-video',
      files: [{ token: 'mine' }],
    });
    assert.deepEqual(before, [{ savedTo: 'download-folder' }]);
    assert.deepEqual(after, [{ savedTo: 'download-folder' }]);
  });

  test('each of several, in order, as each was said', async () => {
    const w = world('beside');
    const files = [
      w.file(w.inbox, 'a.mov'),
      w.file(w.temp, 'b.png'),
      w.file(w.captures, 'c.png'),
    ];
    files.forEach((file, at) => w.tokens.set(`t${at}`, file));
    const { before, after } = await both(w, {
      toolId: 'compress-video',
      files: files.map((_, at) => ({ token: `t${at}` })),
    });
    assert.deepEqual(after, before);
    assert.deepEqual(
      after.map(({ savedWhy }) => savedWhy),
      [undefined, 'pasted', 'capture'],
    );
  });

  test('a run saving in a folder chosen for it says nothing of either', async () => {
    const w = world('beside');
    const [job] = w.queue.run('compress-video', {
      files: [w.file(w.inbox, 'a.mov')],
      links: [],
      values: {},
      saveDir: w.own,
    });
    const done = await jobEnded(w, job.id);
    assert.equal(done.savedTo, undefined);
    assert.equal(done.savedWhy, undefined);
  });

  test('a run not yet done says nothing of where', () => {
    const w = world('beside');
    const [job] = w.queue.run('compress-video', {
      files: [w.file(w.temp, 'a.png')],
      links: [],
      values: {},
    });
    assert.equal(job.savedTo, undefined);
  });
});

describe('a recipe’s finished run', () => {
  const cases: {
    name: string;
    place: SavePlace;
    end: (w: World) => Recipe['end'];
    input: (w: World) => string;
    said: SavedPlace;
  }[] = [
    {
      name: 'beside its original',
      place: 'beside',
      end: () => ({ save: 'settings' }),
      input: (w) => w.file(w.inbox, 'a.mov'),
      said: { savedTo: 'beside' },
    },
    {
      name: 'in the Download Folder, as Save Results says',
      place: 'folder',
      end: () => ({ save: 'settings' }),
      input: (w) => w.file(w.inbox, 'a.mov'),
      said: { savedTo: 'download-folder', savedWhy: 'setting' },
    },
    {
      name: 'in the recipe’s own folder',
      place: 'beside',
      end: (w) => ({ save: { folder: w.own } }),
      input: (w) => w.file(w.inbox, 'a.mov'),
      said: { savedTo: 'recipe-folder' },
    },
    {
      name: 'a pasted file',
      place: 'beside',
      end: () => ({ save: 'beside' }),
      input: (w) => w.file(w.temp, 'Pasted.png'),
      said: { savedTo: 'download-folder', savedWhy: 'pasted' },
    },
    {
      name: 'a recording kept a while',
      place: 'folder',
      end: () => ({ save: 'beside' }),
      input: (w) => w.file(w.temp, 'Recording.mov'),
      said: { savedTo: 'download-folder', savedWhy: 'recording' },
    },
    {
      name: 'a capture',
      place: 'beside',
      end: () => ({ save: 'settings' }),
      input: (w) => w.file(w.captures, 'Screenshot.png'),
      said: { savedTo: 'download-folder', savedWhy: 'capture' },
    },
    {
      name: 'a folder that can’t be saved in',
      place: 'beside',
      end: () => ({ save: 'settings' }),
      input: (w) => w.file(w.locked, 'a.mov'),
      said: { savedTo: 'download-folder', savedWhy: 'unwritable' },
    },
  ];

  for (const { name, place, end, input, said } of cases) {
    test(`${name}: says where, as was said before it ran`, async () => {
      const w = world(place);
      const file = input(w);
      const recipe = w.recipe(
        end(w),
        file.endsWith('.png') ? 'image' : 'video',
      );
      // As recipes.saveTargets answers.
      const asked = w.runner
        .savesTo(recipe, [file])
        .map((answer) => savedPlaceOf(answer, file));
      const run = await runEnded(w, w.runner.start(recipe, { paths: [file] }));
      assert.equal(run.state, 'done');
      assert.equal(run.results.length, 1);
      assert.deepEqual(run.saved, [said]);
      assert.deepEqual(asked, [said]);
    });
  }

  test('a run that saved nothing says nothing of where', async () => {
    const w = world('beside');
    const recipe = w.recipe({ save: 'settings' });
    const run = w.runner.get(
      w.runner.start(recipe, { paths: [w.file(w.inbox, 'a.mov')] }),
    );
    assert.equal(run?.saved, undefined);
    await runEnded(w, run!.id);
  });
});
