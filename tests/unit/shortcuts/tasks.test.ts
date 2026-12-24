// SPDX-License-Identifier: GPL-3.0-or-later
// Offlane's actions in Shortcuts, as the core serves them: files handed
// over as bytes, a recipe or a tool run on them as any run is, and the
// results read back, with a real recipe runner on a fake queue and real
// temporary folders.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addShortcutMethods,
  shortcutMethods,
} from '../../../src/methods/shortcuts';
import { RecipeRunner, type RunnerQueue } from '../../../src/recipes/runner';
import { ShortcutTasks } from '../../../src/shortcuts/tasks';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, scopes } from '../../../shared/core/scopes';
import type { Recipe, RecipeSummary } from '../../../shared/recipes/types';
import {
  isTaskId,
  joinTexts,
  MAX_SHORTCUT_FILES,
  MAX_SHORTCUT_FILE_BYTES,
  MAX_SHORTCUT_TASKS,
  READ_PIECE_BYTES,
  SHORTCUT_IDLE_MS,
  shortcutFileName,
  TEXT_TOOL,
  toolRecipe,
  WRITE_PIECE_BYTES,
} from '../../../shared/shortcuts/files';
import type { ToolJob } from '../../../shared/tools';
import { realTools } from '../recipes/tools';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'shortcuts-')));
after(() => rmSync(root, { recursive: true, force: true }));
let made = 0;
const newDir = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir, { recursive: true });
  return dir;
};

/** A queue whose jobs write one file for each input, as the tool would,
 *  unless held. Extract Text writes the text it is told to. */
function fakeQueue() {
  const events = new EventEmitter();
  const jobs = new Map<string, ToolJob & { files: string[]; dir: string }>();
  const outputs = new Map<string, string[]>();
  const state = { hold: false, text: 'Hello from a picture', next: 0 };
  const emit = (id: string, change: Partial<ToolJob>) => {
    const job = { ...jobs.get(id)!, ...change };
    jobs.set(id, job);
    events.emit('job-updated', job);
  };
  const finish = (id: string) => {
    const job = jobs.get(id);
    if (!job || (job.status !== 'queued' && job.status !== 'running')) return;
    const [file] = job.files;
    const stem = path.parse(file).name;
    const extension = job.toolId === TEXT_TOOL ? '.txt' : path.extname(file);
    const base = job.toolId === TEXT_TOOL ? stem : `${stem} small`;
    // A name that is taken gets a number, as the queue's tools do.
    let out = path.join(job.dir, `${base}${extension}`);
    for (let n = 2; existsSync(out); n += 1) {
      out = path.join(job.dir, `${base} ${n}${extension}`);
    }
    writeFileSync(
      out,
      job.toolId === TEXT_TOOL
        ? state.text
        : `${job.toolId}:${readFileSync(file, 'utf8')}`,
    );
    outputs.set(id, [out]);
    emit(id, { status: 'done', progress: 100, outputs: [path.basename(out)] });
  };
  const queue: RunnerQueue = {
    run(toolId, { files, saveDir }) {
      const id = `job${(state.next += 1)}`;
      const job = {
        id,
        toolId,
        input: path.basename(files[0]),
        status: 'queued' as const,
        progress: null,
        outputs: [],
        createdAt: 0,
        files: [...files],
        dir: saveDir!,
      };
      jobs.set(id, job);
      setImmediate(() => {
        if (jobs.get(id)?.status !== 'queued') return;
        emit(id, { status: 'running', progress: 50 });
        if (!state.hold) setImmediate(() => finish(id));
      });
      return [job];
    },
    cancel(id) {
      const job = jobs.get(id);
      if (job && (job.status === 'queued' || job.status === 'running')) {
        emit(id, { status: 'cancelled' });
      }
    },
    remove() {},
    outputsOf: (id) => outputs.get(id) ?? [],
    on: (event, listener) => events.on(event, listener),
  };
  const release = () => {
    state.hold = false;
    for (const [id, job] of jobs) if (job.status === 'running') finish(id);
  };
  return { queue, state, release };
}

const KEPT = 'c'.repeat(32);
const keptRecipe: Recipe = {
  v: 1,
  id: KEPT,
  name: 'Quiet Clips',
  accepts: ['video'],
  steps: [{ toolId: 'mute-video', values: {} }],
  end: { save: 'settings' },
};

function setUp(waitMs = 2_000) {
  const dir = newDir();
  const save = path.join(dir, 'Saved');
  mkdirSync(save);
  const fake = fakeQueue();
  /** What was noted as saved for the person. */
  const noted: string[] = [];
  const runner = new RecipeRunner({
    queue: fake.queue,
    tools: realTools,
    workDir: path.join(dir, 'runs'),
    saveDir: () => save,
    noteSaved: (file) => noted.push(file),
  });
  const clock = { now: 1_000_000 };
  const used: string[] = [];
  const recipes = {
    runnable: async (id: string) => {
      if (id !== KEPT) throw new Error('That recipe isn’t kept any more');
      return keptRecipe;
    },
    noteUsed: async (id: string) => {
      used.push(id);
    },
    list: async (): Promise<RecipeSummary[]> => [
      {
        id: KEPT,
        name: 'Quiet Clips',
        accepts: ['video'],
        tools: ['mute-video'],
        problem: null,
      } as unknown as RecipeSummary,
      {
        id: 'd'.repeat(32),
        name: 'Broken',
        accepts: ['video'],
        tools: ['gone'],
        problem: { step: 1, message: 'Step 1 uses a tool that isn’t here' },
      } as unknown as RecipeSummary,
    ],
  };
  const folder = path.join(dir, 'shortcuts');
  const tasks = new ShortcutTasks({
    dir: folder,
    runs: runner,
    recipes,
    now: () => clock.now,
    waitMs,
  });
  return {
    dir,
    folder,
    save,
    fake,
    runner,
    tasks,
    clock,
    used,
    recipes,
    noted,
  };
}

/** Hands a file over in pieces of `piece` bytes; its place. */
async function hand(
  tasks: ShortcutTasks,
  task: string,
  name: string,
  text: string,
  piece = 3,
) {
  const bytes = Buffer.from(text);
  const at = await tasks.give(task, name, bytes.length);
  for (let offset = 0; offset < bytes.length; offset += piece) {
    await tasks.write(task, at, offset, bytes.subarray(offset, offset + piece));
  }
  return at;
}

/** Waits for the task's run to end, asking again as Shortcuts would. */
async function finished(tasks: ShortcutTasks, task: string) {
  for (let tries = 0; tries < 100; tries += 1) {
    const state = await tasks.wait(task);
    if (state.state !== 'running') return state;
  }
  throw new Error('The run never ended');
}

describe('a file handed over', () => {
  test('keeps its name, but never as a path', () => {
    assert.equal(shortcutFileName('Holiday 🎬.mov'), 'Holiday 🎬.mov');
    assert.equal(shortcutFileName('../../etc/passwd'), '-..-etc-passwd');
    assert.equal(shortcutFileName('a:b\\c'), 'a-b-c');
    assert.equal(shortcutFileName('.hidden.png'), 'hidden.png');
    assert.equal(shortcutFileName('line\nbreak‮.png'), 'line-break-.png');
    assert.equal(shortcutFileName('   '), 'File');
    assert.equal(shortcutFileName('...'), 'File');
    const long = shortcutFileName(`${'x'.repeat(500)}.mov`);
    assert.ok([...long].length <= 200);
    assert.ok(long.endsWith('.mov'));
    for (const name of ['/', '../x', 'a/../../b', '\0']) {
      assert.ok(!shortcutFileName(name).includes('/'), name);
    }
  });

  test('text given back is cut whole characters at a time', () => {
    assert.deepEqual(joinTexts(['one\n', 'two']), {
      text: 'one\n\ntwo',
      cut: false,
    });
    assert.deepEqual(joinTexts(['ab€'], 4), { text: 'ab', cut: true });
    assert.deepEqual(joinTexts(['😀😀'], 5), { text: '😀', cut: true });
  });

  test('a run of one tool keeps its results in the task alone', () => {
    const recipe = toolRecipe('mute-video', { a: 1 }, '/x/out');
    assert.deepEqual(recipe.steps, [
      { toolId: 'mute-video', values: { a: 1 } },
    ]);
    assert.deepEqual(recipe.end, { save: { folder: '/x/out' } });
    assert.ok(isTaskId('a'.repeat(32)));
    assert.ok(!isTaskId('../'.repeat(11)));
  });
});

describe('Shortcuts’ actions', () => {
  test('Run Tool: handed over in pieces, run, read back, and gone once ended', async () => {
    const { tasks, folder, save, noted } = setUp();
    const task = await tasks.begin();
    assert.ok(isTaskId(task));
    await hand(tasks, task, 'Clip.mov', 'moving pictures');
    await tasks.runTool(task, 'mute-video', {});
    const state = await finished(tasks, task);
    assert.equal(state.state, 'done');
    assert.deepEqual(state.results, [
      { name: 'Clip small.mov', size: 'mute-video:moving pictures'.length },
    ]);
    const piece = await tasks.read(task, 0, 0, READ_PIECE_BYTES);
    assert.equal(
      Buffer.from(piece.bytes).toString(),
      'mute-video:moving pictures',
    );
    assert.equal(piece.size, piece.bytes.byteLength);
    // Read on from the middle, a little at a time.
    const rest = await tasks.read(task, 0, 11, 4);
    assert.equal(Buffer.from(rest.bytes).toString(), 'movi');
    // Nothing was saved in the person's folders: Shortcuts decides where.
    assert.deepEqual(readdirSync(save), []);
    // Nor is what the task holds, and deletes, taken for the person's.
    assert.deepEqual(noted, []);
    await tasks.end(task);
    assert.deepEqual(readdirSync(folder), []);
    await assert.rejects(tasks.wait(task), /has ended/);
  });

  test('Get Text from File: the text is in the answer, and in the file', async () => {
    const { tasks, fake } = setUp();
    fake.state.text = 'Ünïcode text, from a scan.';
    const task = await tasks.begin();
    await hand(tasks, task, 'Scan.png', 'pixels');
    await tasks.getText(task);
    const state = await finished(tasks, task);
    assert.equal(state.state, 'done');
    assert.equal(state.text, 'Ünïcode text, from a scan.');
    assert.equal(state.cut, false);
    assert.deepEqual(
      state.results?.map(({ name }) => name),
      ['Scan.txt'],
    );
    await tasks.end(task);
  });

  test('Run Recipe: a kept recipe, saved where it saves, and noted as used', async () => {
    const { tasks, save, folder, used, noted } = setUp();
    const task = await tasks.begin();
    await hand(tasks, task, 'One.mov', 'one');
    await hand(tasks, task, 'One.mov', 'two');
    await tasks.runRecipe(task, KEPT, []);
    const state = await finished(tasks, task);
    assert.equal(state.state, 'done');
    // Two files of one name keep it, each in a place of its own.
    assert.equal(state.results?.length, 2);
    assert.deepEqual(used, [KEPT]);
    assert.deepEqual(noted, []);
    // Shortcuts is handed them, so none is left where results are saved.
    assert.deepEqual(readdirSync(save), []);
    const both = await Promise.all(
      [0, 1].map((at) => tasks.read(task, at, 0, 64)),
    );
    assert.deepEqual(
      both.map(({ bytes }) => Buffer.from(bytes).toString()).sort(),
      ['mute-video:one', 'mute-video:two'],
    );
    await tasks.end(task);
    assert.deepEqual(readdirSync(folder), []);
    assert.deepEqual(readdirSync(save), []);
  });

  test('a recipe with a folder of its own still saves there', async () => {
    const { tasks, dir, folder, save, recipes, noted } = setUp();
    const chosen = path.join(dir, 'Chosen');
    mkdirSync(chosen);
    recipes.runnable = async () => ({
      ...keptRecipe,
      end: { save: { folder: chosen } },
    });
    const task = await tasks.begin();
    await hand(tasks, task, 'One.mov', 'one');
    await tasks.runRecipe(task, KEPT, []);
    const state = await finished(tasks, task);
    assert.equal(state.results?.length, 1);
    const { bytes } = await tasks.read(task, 0, 0, 64);
    assert.equal(Buffer.from(bytes).toString(), 'mute-video:one');
    // Ending the task takes its own files; what the recipe saved stays.
    await tasks.end(task);
    assert.deepEqual(readdirSync(folder), []);
    assert.equal(readdirSync(chosen).length, 1);
    assert.deepEqual(
      noted,
      readdirSync(chosen).map((name) => path.join(chosen, name)),
    );
    assert.deepEqual(readdirSync(save), []);
  });

  test('a run that takes ten minutes is followed to its end', async () => {
    const { tasks, fake, clock } = setUp(10);
    fake.state.hold = true;
    const task = await tasks.begin();
    await hand(tasks, task, 'Long.mov', 'a long film');
    await tasks.runTool(task, 'mute-video', {});
    // Each wait is answered while it runs, so nothing gives up on a silent
    // call; a minute at a time, for ten.
    for (let minute = 0; minute < 10; minute += 1) {
      const state = await tasks.wait(task);
      assert.equal(state.state, 'running');
      clock.now += 60_000;
    }
    // Hours on, a sweep never takes a task whose run goes on.
    clock.now += SHORTCUT_IDLE_MS * 2;
    const other = await tasks.begin();
    assert.equal((await tasks.wait(task)).state, 'running');
    fake.release();
    const state = await finished(tasks, task);
    assert.equal(state.state, 'done');
    assert.equal(state.results?.length, 1);
    await tasks.end(task);
    await tasks.end(other);
  });

  test('a wait cancelled with its connection ends; the run goes on', async () => {
    const { tasks, fake } = setUp(60_000);
    fake.state.hold = true;
    const task = await tasks.begin();
    await hand(tasks, task, 'Clip.mov', 'clip');
    await tasks.runTool(task, 'mute-video', {});
    const closing = new AbortController();
    const waiting = tasks.wait(task, closing.signal);
    closing.abort();
    assert.equal((await waiting).state, 'running');
    fake.release();
    assert.equal((await finished(tasks, task)).state, 'done');
    await tasks.end(task);
  });

  test('ending a task whose run goes on stops it, and its files go', async () => {
    const { tasks, fake, folder } = setUp();
    fake.state.hold = true;
    const task = await tasks.begin();
    await hand(tasks, task, 'Clip.mov', 'clip');
    await tasks.runTool(task, 'mute-video', {});
    await new Promise((resolve) => setImmediate(resolve));
    await tasks.end(task);
    for (
      let tries = 0;
      tries < 50 && readdirSync(folder).length > 0;
      tries += 1
    ) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.deepEqual(readdirSync(folder), []);
  });

  test('a task nothing asked about for an hour is cleared', async () => {
    const { tasks, folder, clock } = setUp();
    const idle = await tasks.begin();
    await hand(tasks, idle, 'Clip.mov', 'clip');
    clock.now += SHORTCUT_IDLE_MS + 1;
    const fresh = await tasks.begin();
    assert.deepEqual(readdirSync(folder), [fresh]);
    await assert.rejects(tasks.wait(idle), /has ended/);
  });

  test('what a core that stopped left behind is cleared at start', async () => {
    const dir = newDir();
    const folder = path.join(dir, 'shortcuts');
    mkdirSync(path.join(folder, 'old', 'in'), { recursive: true });
    writeFileSync(path.join(folder, 'old', 'in', 'x.mov'), 'x');
    const fake = fakeQueue();
    const runner = new RecipeRunner({
      queue: fake.queue,
      tools: realTools,
      workDir: path.join(dir, 'runs'),
      saveDir: () => dir,
    });
    const tasks = new ShortcutTasks({
      dir: folder,
      runs: runner,
      recipes: { runnable: async () => keptRecipe, noteUsed: async () => {} },
    });
    const task = await tasks.begin();
    assert.deepEqual(readdirSync(folder), [task]);
    tasks.stop();
  });
});

describe('what Shortcuts’ actions refuse', () => {
  test('pieces out of order, past the size, or too large', async () => {
    const { tasks } = setUp();
    const task = await tasks.begin();
    const at = await tasks.give(task, 'Clip.mov', 6);
    await assert.rejects(
      tasks.write(task, at, 3, Buffer.from('abc')),
      /next one/,
    );
    await tasks.write(task, at, 0, Buffer.from('abc'));
    await assert.rejects(
      tasks.write(task, at, 0, Buffer.from('abc')),
      /next one/,
    );
    await assert.rejects(
      tasks.write(task, at, 3, Buffer.from('abcd')),
      /larger than was said/,
    );
    await assert.rejects(
      tasks.write(task, at, 3, new Uint8Array(WRITE_PIECE_BYTES + 1)),
      /Invalid/,
    );
    await assert.rejects(
      tasks.write(task, at, 3, new Uint8Array(0)),
      /Invalid/,
    );
    await assert.rejects(tasks.write(task, 9, 0, Buffer.from('a')), /Invalid/);
    // Not whole yet: it can't be run.
    await assert.rejects(
      tasks.runTool(task, 'mute-video', {}),
      /wasn’t handed over whole/,
    );
    await assert.rejects(
      tasks.give(task, 'Huge.mov', MAX_SHORTCUT_FILE_BYTES + 1),
      /too large/,
    );
    await assert.rejects(tasks.give(task, 'Odd.mov', -1), /Invalid/);
    await tasks.end(task);
  });

  test('a name that tries to climb stays in the task', async () => {
    const { tasks, folder } = setUp();
    const task = await tasks.begin();
    await hand(tasks, task, '../../../escape.mov', 'x');
    const inside = readdirSync(path.join(folder, task), { recursive: true });
    assert.ok(
      inside.some((file) => String(file).endsWith('-..-..-escape.mov')),
    );
    assert.ok(!existsSync(path.join(root, 'escape.mov')));
    await tasks.end(task);
  });

  test('too many files, too many tasks, nothing to run, or a task begun twice', async () => {
    const { tasks } = setUp();
    const task = await tasks.begin();
    await assert.rejects(tasks.getText(task), /Nothing to work on/);
    for (let at = 0; at < MAX_SHORTCUT_FILES; at += 1) {
      await tasks.give(task, `${at}.png`, 0);
    }
    await assert.rejects(tasks.give(task, 'more.png', 0), /files at most/);
    await tasks.end(task);
    const begun: string[] = [];
    for (let at = 0; at < MAX_SHORTCUT_TASKS; at += 1)
      begun.push(await tasks.begin());
    await assert.rejects(tasks.begin(), /Too many/);
    for (const one of begun) await tasks.end(one);
    const again = await tasks.begin();
    await hand(tasks, again, 'Clip.mov', 'clip');
    await tasks.runTool(again, 'mute-video', {});
    // Started once only, and given nothing after.
    await assert.rejects(tasks.runTool(again, 'mute-video', {}), /has started/);
    await assert.rejects(tasks.give(again, 'late.mov', 1), /has started/);
    await finished(tasks, again);
    await tasks.end(again);
  });

  test('a task started twice at once runs once', async () => {
    const { tasks, fake } = setUp();
    for (const start of [
      (task: string) => tasks.runRecipe(task, KEPT, []),
      (task: string) => tasks.runTool(task, 'mute-video', {}),
    ]) {
      const before = fake.state.next;
      const task = await tasks.begin();
      await hand(tasks, task, 'Clip.mov', 'moving pictures');
      const [one, two] = await Promise.allSettled([start(task), start(task)]);
      assert.deepEqual([one.status, two.status].sort(), [
        'fulfilled',
        'rejected',
      ]);
      const refused = one.status === 'rejected' ? one : two;
      assert.match(
        String(refused.status === 'rejected' && refused.reason),
        /has started/,
      );
      assert.equal((await finished(tasks, task)).state, 'done');
      assert.equal(fake.state.next - before, 1);
      await tasks.end(task);
    }
  });

  test('a recipe that isn’t kept, a tool that isn’t one, or a file it doesn’t take', async () => {
    const { tasks } = setUp();
    const task = await tasks.begin();
    await hand(tasks, task, 'Notes.png', 'x');
    await assert.rejects(
      tasks.runRecipe(task, 'e'.repeat(32), []),
      /isn’t kept/,
    );
    await assert.rejects(
      tasks.runTool(task, 'no-such-tool', {}),
      /isn’t in this version/,
    );
    await assert.rejects(
      tasks.runTool(task, 'mute-video', {}),
      /doesn’t take Notes\.png/,
    );
    await assert.rejects(
      tasks.runTool(task, 'mute-video', { nonsense: 'yes' }),
      /./,
    );
    // Nothing has run, so nothing can be read.
    await assert.rejects(tasks.read(task, 0, 0, 10), /hasn’t finished/);
    await tasks.end(task);
  });

  test('a task id that isn’t one, or one ended, is refused', async () => {
    const { tasks } = setUp();
    await assert.rejects(tasks.wait('../x'), /has ended/);
    await assert.rejects(tasks.wait('f'.repeat(32)), /has ended/);
    // Ending one that isn't there does nothing.
    await tasks.end('f'.repeat(32));
  });
});

describe('Shortcuts’ actions as methods', () => {
  const context = (
    principal: Principal,
    binary?: (bytes: Uint8Array) => void,
  ): CallContext => ({
    principal,
    scopes: scopesFor(
      principal,
      principal.kind === 'grant' ? grantableScopes : [],
    ),
    owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
    signal: new AbortController().signal,
    ...(binary && { binary }),
    audit: () => {},
  });

  function served() {
    const parts = setUp();
    const registry = new Registry({ hidden: [] });
    addShortcutMethods(registry, {
      tasks: parts.tasks,
      recipes: parts.recipes,
    });
    const sent: Uint8Array[] = [];
    const extension = context({ kind: 'shortcuts' }, (bytes) =>
      sent.push(bytes),
    );
    const call = (name: string, params?: unknown, ctx = extension) =>
      registry.call(name, ctx, params);
    return { ...parts, registry, call, sent };
  }

  const names = [
    'shortcuts.recipes',
    'shortcuts.begin',
    'shortcuts.give',
    'shortcuts.write',
    'shortcuts.runRecipe',
    'shortcuts.runTool',
    'shortcuts.getText',
    'shortcuts.wait',
    'shortcuts.read',
    'shortcuts.end',
  ];

  test('every one needs the shortcuts scope, which only the extension holds', async () => {
    const { tasks, recipes, call } = served();
    const methods = shortcutMethods({ tasks, recipes });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods)
      assert.equal(scope, 'shortcuts', name);
    assert.equal(grantableScopes.includes('shortcuts'), false);
    // An AI app, the app and the launcher are each refused every one,
    // before its params are read.
    for (const principal of [
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      { kind: 'app' },
      { kind: 'launcher' },
    ] as Principal[]) {
      for (const name of names) {
        const outcome = await call(name, { junk: true }, context(principal));
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    // A grant told it holds every scope still holds none of these.
    const greedy: CallContext = {
      ...context({ kind: 'grant', grant: 'g1', name: 'Greedy' }),
      scopes: new Set(scopes),
    };
    const outcome = await call('shortcuts.begin', {}, greedy);
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.forbidden);
  });

  test('the extension reaches nothing of the launcher’s, nor runs tools as a grant does', async () => {
    const registry = new Registry({ hidden: [] });
    const { tasks, recipes } = setUp();
    addShortcutMethods(registry, { tasks, recipes });
    const ctx = context({ kind: 'shortcuts' });
    assert.deepEqual([...ctx.scopes].sort(), ['catalog.read', 'shortcuts']);
    for (const scope of [
      'launcher',
      'tools.run',
      'history',
      'files.tokens',
    ] as const) {
      assert.equal(ctx.scopes.has(scope), false, scope);
    }
  });

  test('the whole of Run Tool, as the extension calls it', async () => {
    const { call, sent } = served();
    const recipesListed = await call('shortcuts.recipes', {});
    assert.ok('result' in recipesListed);
    // Only those that can run, with nothing of their steps.
    assert.deepEqual(recipesListed.result, {
      recipes: [{ id: KEPT, name: 'Quiet Clips', accepts: ['video'] }],
    });
    const begun = await call('shortcuts.begin', {});
    assert.ok('result' in begun);
    const { task } = begun.result as { task: string };
    const given = await call('shortcuts.give', {
      task,
      name: 'Clip.mov',
      size: 4,
    });
    assert.ok('result' in given);
    assert.deepEqual(given.result, { file: 0 });
    const data = Buffer.from('clip').toString('base64');
    assert.ok(
      'result' in
        (await call('shortcuts.write', { task, file: 0, offset: 0, data })),
    );
    assert.ok(
      'result' in
        (await call('shortcuts.runTool', { task, tool: 'mute-video' })),
    );
    let state: { state: string; results?: { name: string; size: number }[] } = {
      state: 'running',
    };
    for (let tries = 0; tries < 50 && state.state === 'running'; tries += 1) {
      const waited = await call('shortcuts.wait', { task });
      assert.ok('result' in waited);
      state = waited.result as typeof state;
    }
    assert.equal(state.state, 'done');
    const read = await call('shortcuts.read', { task, result: 0 });
    assert.ok('result' in read);
    assert.deepEqual(read.result, {
      binary: true,
      size: 'mute-video:clip'.length,
      start: 0,
      length: 'mute-video:clip'.length,
    });
    assert.equal(Buffer.from(sent[0]).toString(), 'mute-video:clip');
    assert.ok('result' in (await call('shortcuts.end', { task })));
  });

  test('a request of the wrong shape is refused', async () => {
    const { call } = served();
    const begun = await call('shortcuts.begin', {});
    assert.ok('result' in begun);
    const { task } = begun.result as { task: string };
    await call('shortcuts.give', { task, name: 'a.png', size: 3 });
    const bad: [string, unknown][] = [
      ['shortcuts.begin', { more: 1 }],
      ['shortcuts.give', { task: '../x', name: 'a.png', size: 1 }],
      ['shortcuts.give', { task, name: '', size: 1 }],
      ['shortcuts.give', { task, name: 'x'.repeat(2000), size: 1 }],
      ['shortcuts.give', { task, name: 'a.png', size: 1.5 }],
      ['shortcuts.give', { task, name: 'a.png', size: '1' }],
      // Not base64, not as it would be written, or too much at once.
      ['shortcuts.write', { task, file: 0, offset: 0, data: 'not base64!' }],
      ['shortcuts.write', { task, file: 0, offset: 0, data: 'YWJ' }],
      ['shortcuts.write', { task, file: 0, offset: 0, data: 'YW==' }],
      ['shortcuts.write', { task, file: 0, offset: 0, data: '' }],
      [
        'shortcuts.write',
        { task, file: 0, offset: 0, data: 'A'.repeat(1024 * 1024) },
      ],
      ['shortcuts.write', { task, file: -1, offset: 0, data: 'YWJj' }],
      [
        'shortcuts.write',
        { task, file: 0, offset: 0, data: 'YWJj', path: '/' },
      ],
      ['shortcuts.runRecipe', { task, recipe: 'Quiet Clips' }],
      ['shortcuts.runRecipe', { task, recipe: KEPT, asked: 'all' }],
      ['shortcuts.runTool', { task, tool: '../mute-video' }],
      ['shortcuts.runTool', { task, tool: 'mute-video', values: [1] }],
      ['shortcuts.getText', { task, tool: 'mute-video' }],
      ['shortcuts.read', { task, result: 0, length: READ_PIECE_BYTES + 1 }],
      ['shortcuts.read', { task, result: 'first' }],
      ['shortcuts.end', { task: 7 }],
    ];
    for (const [name, params] of bad) {
      const outcome = await call(name, params);
      assert.ok(
        'error' in outcome,
        `${name} ${JSON.stringify(params).slice(0, 80)}`,
      );
    }
    // No error says where a file is kept.
    const outcome = await call('shortcuts.write', {
      task,
      file: 0,
      offset: 2,
      data: 'YWJj',
    });
    assert.ok('error' in outcome);
    assert.doesNotMatch(outcome.error.message, /\//);
  });
});
