// SPDX-License-Identifier: GPL-3.0-or-later
// A capture card sent on to a tool or a recipe follows the run on its
// capture: which tool it went to, once one is chosen, and how the run
// ended, with where its result was saved. Over a real capture store and
// the launcher's own runs, with a queue and a recipe runner in memory.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CardStack } from '../../../shared/capture/card';
import { type Capture, captureFileName } from '../../../shared/capture/types';
import type { RecipeRunView } from '../../../shared/recipes/run';
import type { Recipe } from '../../../shared/recipes/types';
import { CaptureCards } from '../../../src/capture/card';
import { CaptureStore } from '../../../src/capture/store';
import type {
  QuickChains,
  QuickRunEvent,
} from '../../../src/launcher/features/quickrun';
import { runs } from '../quickRunsFake';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'card-runs-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const AT = new Date(2026, 11, 13, 14, 5, 32).getTime();
const RECIPE = 'b'.repeat(32);

const capture = (n: number): Capture => ({
  id: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`,
  kind: 'picture',
  width: 800,
  height: 600,
  scale: 2,
  at: AT + n * 1000,
});

const recipe: Recipe = {
  v: 1,
  id: RECIPE,
  name: 'Pictures for the Web',
  accepts: ['image'],
  steps: [{ toolId: 'compress-images', values: {} }],
  end: { save: 'settings' },
};

/**
 * Cards over a real store, sent on through the launcher's own runs: a
 * capture sent to a tool is only held, as the launcher holds it, and a
 * recipe starts its run at once. The launcher's panel is closed and no
 * face has asked for the cards, unless a test says so.
 */
async function setUp() {
  const dir = path.join(root, `store-${++dirs}`);
  const store = new CaptureStore(dir);
  await store.folder();
  const chainEvents = new EventEmitter();
  let chainIds = 0;
  /** The files each recipe's run was started on, as the runner keeps them,
   *  and the queue jobs that are steps of one. */
  const recipeInputs = new Map<string, readonly string[]>();
  const steps = new Set<string>();
  const chains: QuickChains = {
    start: (_recipe, { paths }) => {
      const id = `chain-${++chainIds}`;
      recipeInputs.set(id, paths);
      return id;
    },
    cancel: (id) =>
      chainEvents.emit('run-updated', chainView(id, { state: 'cancelled' })),
    on: (event, listener) => chainEvents.on(event, listener),
  };
  const told: QuickRunEvent[] = [];
  const published: CardStack[] = [];
  const trashed: string[] = [];
  /** Done while a recipe is sent on from a card, as its run starts. */
  const hooks: { duringRecipe?: () => void } = {};
  let cards: CaptureCards | null = null;
  const launcher = runs({
    chains,
    titleOf: (id) => (id === 'mute-video' ? 'Mute Video' : undefined),
    told: (event) => {
      told.push(event);
      cards?.ran(event);
    },
    // What a run made, as Undo finds it unchanged.
    look: async () => ({ size: 1, mtimeMs: 1, ino: 1, file: true }),
    trash: async (file) => void trashed.push(file),
  });
  launcher.state.open = false;
  cards = new CaptureCards({
    captures: {
      namedPathOf: (id) => store.namedPathOf(id),
      remove: async (id) => {
        await store.remove(id);
      },
    },
    publish: (stack) => published.push(stack),
    launcher: () => ({
      send: async (how, file) => {
        if (how.to !== 'recipe') return { value: undefined, effects: [] };
        const job = launcher.quick.startRecipe(recipe, { paths: [file] });
        hooks.duringRecipe?.();
        return { value: { kind: 'done', hide: false, job }, effects: [] };
      },
    }),
    readText: async () => ({ ok: true, text: '', engine: 'macos' }),
    saveFolder: async () => path.join(root, 'Desktop'),
    runs: {
      job: (id) => launcher.jobs.get(id),
      outputsOf: (id) => launcher.queue.outputsOf(id),
      recipe: () => undefined,
      inputsOf: (id) => launcher.inputs.get(id) ?? [],
      recipeInputsOf: (id) => recipeInputs.get(id) ?? [],
      stepOfRecipe: (id) => steps.has(id),
      tool: (id) =>
        id === 'mute-video'
          ? { title: 'Mute Video', smaller: false }
          : undefined,
    },
  });
  // Where the runs go on: the queue and the recipe runner tell the cards
  // themselves, as the core wires them.
  launcher.events.on('job-updated', (job) => cards?.jobUpdated(job));
  chainEvents.on('run-updated', (run) => cards?.recipeUpdated(run));
  const add = async (n: number) => {
    const one = capture(n);
    writeFileSync(path.join(dir, captureFileName(one.id)), `picture ${n}`);
    await store.add({ ...one, file: captureFileName(one.id) });
    cards?.taken(one);
    return { one, file: (await store.namedPathOf(one.id)) as string };
  };
  /** The card's `sent` as the faces were last told it. */
  const sentOf = (n: number) =>
    published.at(-1)?.cards.find(({ id }) => id === capture(n).id)?.sent;
  /** The newest recipe run ends, as the runner says. */
  const endChain = (change: Partial<RecipeRunView>) =>
    chainEvents.emit('run-updated', chainView(`chain-${chainIds}`, change));
  return {
    cards,
    launcher,
    add,
    sentOf,
    told,
    endChain,
    trashed,
    published,
    hooks,
    chainEvents,
    recipeInputs,
    steps,
  };
}

const chainView = (
  id: string,
  change: Partial<RecipeRunView>,
): RecipeRunView => ({
  id,
  recipeId: RECIPE,
  name: 'Pictures for the Web',
  state: 'done',
  step: 1,
  steps: 1,
  progress: 100,
  files: 1,
  results: [],
  failed: [],
  then: [],
  startedAt: 0,
  ...change,
});

describe('sent to a tool', () => {
  test('the tool is recorded as the run on the capture starts', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    assert.deepEqual(sentOf(1), { to: 'tool' });
    // Chosen later in the launcher, on the capture held there.
    const job = launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    assert.deepEqual(sentOf(1), {
      to: 'tool',
      job,
      tool: { id: 'mute-video', title: 'Mute Video' },
    });
  });

  test('finished, it says where the result went and how large it is', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    const job = launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    const name = `${path.parse(path.basename(file)).name}-muted.mov`;
    launcher.end('0', {
      status: 'done',
      outputs: [name],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      outputSize: 254_000,
    });
    assert.deepEqual(sentOf(1), {
      to: 'tool',
      job,
      tool: { id: 'mute-video', title: 'Mute Video' },
      outcome: 'done',
      results: [name],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      note: `Saved as ${name} (254 KB) in the Download Folder.`,
    });
    // It names no folder of the person's: only the file's name.
    assert.ok(!JSON.stringify(sentOf(1)).includes(root));
  });

  test('failed, it says why', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'failed', error: 'It has no video.' });
    const sent = sentOf(1);
    assert.equal(sent?.outcome, 'failed');
    assert.equal(sent?.results, undefined);
    assert.match(sent?.note ?? '', /It has no video\./);
  });

  test('cancelled, it says so', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'cancelled' });
    assert.equal(sentOf(1)?.outcome, 'cancelled');
    assert.equal(sentOf(1)?.tool?.title, 'Mute Video');
  });

  test('a run on another file, or on a capture not sent on, isn’t its', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one } = await add(1);
    const other = await add(2);
    await cards.act(one.id, 'tool');
    launcher.quick.start({ toolId: 'mute-video', paths: ['/v/clip.mov'] });
    launcher.quick.start({ toolId: 'mute-video', paths: [other.file] });
    assert.deepEqual(sentOf(1), { to: 'tool' });
    assert.equal(sentOf(2), undefined);
  });

  test('a newer run takes the place of one that ended', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'done' });
    const again = launcher.quick.start({
      toolId: 'mute-video',
      paths: [file],
    });
    assert.deepEqual(sentOf(1), {
      to: 'tool',
      job: again,
      tool: { id: 'mute-video', title: 'Mute Video' },
    });
  });

  test('a card closed or pinned follows its run no more', async () => {
    const { cards, launcher, add, sentOf, told } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    await cards.act(one.id, 'pin');
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'done' });
    assert.equal(told.length, 1);
    assert.equal(sentOf(1), undefined);
    assert.deepEqual(cards.state().cards, []);
  });
});

describe('sent to a recipe', () => {
  test('finished, it says where the results went and how large', async () => {
    const { cards, add, sentOf, endChain } = await setUp();
    const { one } = await add(1);
    await cards.act(one.id, 'recipe', RECIPE);
    const job = sentOf(1)?.job;
    assert.ok(job);
    assert.deepEqual(sentOf(1), { to: 'recipe', job });
    endChain({
      results: ['/Downloads/Capture small.jpg'],
      saved: [{ savedTo: 'download-folder', savedWhy: 'setting' }],
      sizes: [254_000],
    });
    assert.deepEqual(sentOf(1), {
      to: 'recipe',
      job,
      outcome: 'done',
      results: ['Capture small.jpg'],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      note: 'Saved as Capture small.jpg (254 KB) in the Download Folder.',
    });
  });

  test('failed, it says why', async () => {
    const { cards, add, sentOf, endChain } = await setUp();
    const { one } = await add(1);
    await cards.act(one.id, 'recipe', RECIPE);
    endChain({
      state: 'failed',
      failed: [{ file: 'Capture.png', step: 1, error: 'Not a picture.' }],
    });
    assert.equal(sentOf(1)?.outcome, 'failed');
    assert.match(sentOf(1)?.note ?? '', /Not a picture\./);
  });

  test('cancelled, it says so', async () => {
    const { cards, add, sentOf, launcher } = await setUp();
    const { one } = await add(1);
    await cards.act(one.id, 'recipe', RECIPE);
    // Cancelled from its card in the launcher, which shows then.
    launcher.state.open = true;
    launcher.quick.list();
    launcher.quick.act(sentOf(1)?.job, 'cancel');
    assert.equal(sentOf(1)?.outcome, 'cancelled');
  });

  test('one run on a capture held for a tool takes its card, naming no tool', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    // A recipe offered for the capture held, chosen in place of a tool.
    const job = launcher.quick.startRecipe(recipe, { paths: [file] });
    assert.deepEqual(sentOf(1), { to: 'tool', job });
  });
});

describe('whoever watches', () => {
  test('a run that ends is on the card though nothing showed either', async () => {
    const { cards, launcher, add, sentOf, told } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    // No face asked for the cards, and the launcher's panel is closed.
    assert.equal(cards.drawn, false);
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'running', progress: 50 });
    assert.equal(sentOf(1)?.outcome, undefined);
    launcher.end('0', { status: 'done' });
    assert.equal(sentOf(1)?.outcome, 'done');
    assert.deepEqual(
      told.map(({ kind }) => kind),
      ['started'],
    );
    // And the card stays, for Delete.
    assert.equal(cards.state().cards[0].until, null);
  });

  test('a listener’s mistake changes nothing of the run', async () => {
    const launcher = runs({
      told: () => {
        throw new Error('broken');
      },
    });
    const logged = console.error;
    console.error = () => {};
    try {
      const id = launcher.quick.start({
        toolId: 'mute-video',
        paths: ['/v/clip.mov'],
      });
      launcher.end('0', { status: 'done' });
      assert.equal(launcher.quick.job(id)?.state, 'done');
    } finally {
      console.error = logged;
    }
  });
});

describe('whatever the launcher forgets', () => {
  test('turned off, then reset, during a tool’s run: the card still learns how it ended', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    const job = launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'running', progress: 10 });
    // The launcher turned off, then reset: it shows the run no more.
    launcher.quick.forget();
    launcher.quick.forget();
    assert.equal(launcher.quick.job(job), null);
    const name = `${path.parse(path.basename(file)).name}-muted.mov`;
    launcher.end('0', {
      status: 'done',
      outputs: [name],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      outputSize: 254_000,
    });
    assert.deepEqual(sentOf(1), {
      to: 'tool',
      job,
      tool: { id: 'mute-video', title: 'Mute Video' },
      outcome: 'done',
      results: [name],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      note: `Saved as ${name} (254 KB) in the Download Folder.`,
    });
  });

  test('turned off, then reset, during a recipe’s run: the same', async () => {
    const { cards, launcher, add, sentOf, endChain } = await setUp();
    const { one } = await add(1);
    await cards.act(one.id, 'recipe', RECIPE);
    launcher.quick.forget();
    launcher.quick.forget();
    endChain({
      results: ['/Downloads/Capture small.jpg'],
      saved: [{ savedTo: 'download-folder', savedWhy: 'setting' }],
      sizes: [254_000],
    });
    assert.equal(sentOf(1)?.outcome, 'done');
    assert.equal(
      sentOf(1)?.note,
      'Saved as Capture small.jpg (254 KB) in the Download Folder.',
    );
  });

  test('a run that ended before it was followed is said to have', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    // The queue's job is done already as the card first looks at it.
    const job = launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.jobs.set('0', { ...launcher.jobs.get('0')!, status: 'failed' });
    cards.ran({
      kind: 'started',
      id: job,
      paths: [file],
      follow: { jobs: ['0'], smaller: false },
    });
    assert.equal(sentOf(1)?.outcome, 'failed');
  });
});

describe('undone', () => {
  test('Undo moving its results to the Trash says so on the card', async () => {
    const { cards, launcher, add, sentOf, trashed } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    const name = `${path.parse(path.basename(file)).name}-muted.mov`;
    launcher.end('0', { status: 'done', outputs: [name] });
    assert.match(sentOf(1)?.note ?? '', /^Saved as/);
    launcher.state.open = true;
    await launcher.quick.undoLatest();
    assert.equal(trashed.length, 1);
    assert.equal(sentOf(1)?.undone, true);
    assert.equal(sentOf(1)?.note, 'Undone: moved to the Trash');
    assert.equal(sentOf(1)?.outcome, 'done');
  });

  test('another run’s Undo, or one that moved nothing, leaves it be', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    const job = launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'done' });
    const before = sentOf(1);
    cards.ran({ kind: 'undone', id: 'another', moved: 1, left: 0 });
    cards.ran({ kind: 'undone', id: job, moved: 0, left: 1 });
    assert.deepEqual(sentOf(1), before);
  });
});

/** Lets what waits for the current task to end run: a card takes up a run
 *  started elsewhere once what started it has had its say. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A run on the capture started in the tool queue directly, as a tool's
 *  page in the app starts one. */
const fromPage = (launcher: ReturnType<typeof runs>, file: string): string => {
  const [job] = launcher.queue.run('mute-video', {
    files: [file],
    links: [],
    values: {},
  });
  return job.id;
};

describe('a run started elsewhere', () => {
  test('from a tool’s page in the app, on the capture held: the card takes it up', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    const job = fromPage(launcher, file);
    await settle();
    assert.deepEqual(sentOf(1), {
      to: 'tool',
      job,
      tool: { id: 'mute-video', title: 'Mute Video' },
    });
    const name = `${path.parse(path.basename(file)).name}-muted.mov`;
    launcher.end(job, {
      status: 'done',
      outputs: [name],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      outputSize: 254_000,
    });
    assert.equal(sentOf(1)?.outcome, 'done');
    assert.equal(
      sentOf(1)?.note,
      `Saved as ${name} (254 KB) in the Download Folder.`,
    );
  });

  test('named through a link to the capture, the same', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    const link = path.join(root, `link-${++dirs}.png`);
    symlinkSync(file, link);
    const job = fromPage(launcher, link);
    await settle();
    assert.equal(sentOf(1)?.job, job);
    launcher.end(job, { status: 'failed', error: 'It has no video.' });
    assert.equal(sentOf(1)?.outcome, 'failed');
  });

  test('a job on another file, or a recipe’s own step, isn’t taken up', async () => {
    const { cards, launcher, add, sentOf, steps } = await setUp();
    const { one, file } = await add(1);
    const other = await add(2);
    await cards.act(one.id, 'tool');
    const elsewhere = fromPage(launcher, '/v/clip.mov');
    const notSent = fromPage(launcher, other.file);
    steps.add(String(launcher.jobs.size));
    const step = fromPage(launcher, file);
    await settle();
    for (const job of [elsewhere, notSent, step]) {
      launcher.end(job, { status: 'done' });
    }
    assert.deepEqual(sentOf(1), { to: 'tool' });
    assert.equal(sentOf(2), undefined);
  });

  test('a recipe run from the app on the capture held: the card takes it up', async () => {
    const { cards, add, sentOf, chainEvents, recipeInputs } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    recipeInputs.set('app-run', [file]);
    chainEvents.emit('run-updated', chainView('app-run', { state: 'running' }));
    await settle();
    assert.deepEqual(sentOf(1), { to: 'tool', job: 'app-run' });
    chainEvents.emit(
      'run-updated',
      chainView('app-run', {
        results: ['/Downloads/Capture small.jpg'],
        saved: [{ savedTo: 'download-folder', savedWhy: 'setting' }],
        sizes: [254_000],
      }),
    );
    assert.equal(sentOf(1)?.outcome, 'done');
  });

  test('one the launcher started is its, by the launcher’s id, not taken up again', async () => {
    const { cards, launcher, add, sentOf } = await setUp();
    const { one, file } = await add(1);
    await cards.act(one.id, 'tool');
    const job = launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    await settle();
    assert.equal(sentOf(1)?.job, job);
  });
});

describe('sent again', () => {
  test('with the new run ending as it is sent: never the old `to`, never back to running', async () => {
    const { cards, launcher, add, sentOf, published, hooks, endChain } =
      await setUp();
    const { one, file } = await add(1);
    // Sent to a tool, run, and done.
    await cards.act(one.id, 'tool');
    launcher.quick.start({ toolId: 'mute-video', paths: [file] });
    launcher.end('0', { status: 'done' });
    assert.equal(sentOf(1)?.outcome, 'done');
    const told = published.length;
    // Sent again, to a recipe, whose run ends before the send is done.
    hooks.duringRecipe = () =>
      endChain({
        results: ['/Downloads/Capture small.jpg'],
        saved: [{ savedTo: 'download-folder', savedWhy: 'setting' }],
        sizes: [254_000],
      });
    await cards.act(one.id, 'recipe', RECIPE);
    const job = sentOf(1)?.job;
    assert.ok(job);
    // The faces were never told the tool's `to` with the recipe's run, nor
    // the recipe's run as running once it had ended.
    for (const stack of published.slice(told)) {
      const sent = stack.cards.find(({ id }) => id === one.id)?.sent;
      if (sent?.job === job) {
        assert.equal(sent.to, 'recipe');
        assert.equal(sent.outcome, 'done');
      }
    }
    assert.deepEqual(sentOf(1), {
      to: 'recipe',
      job,
      outcome: 'done',
      results: ['Capture small.jpg'],
      savedTo: 'download-folder',
      savedWhy: 'setting',
      note: 'Saved as Capture small.jpg (254 KB) in the Download Folder.',
    });
  });
});
