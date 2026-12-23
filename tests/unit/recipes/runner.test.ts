// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import { RECIPE_KEPT_OUT } from '../../../shared/folder/keptOut';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import {
  LIMIT_REACHED,
  RecipeRunner,
  type RecipeRunnerDeps,
  type RunnerQueue,
} from '../../../src/recipes/runner';
import { CLEARED_NOTE } from '../../../src/tools/outputFolder';
import type { RecipeRunView } from '../../../shared/recipes/run';
import type { Recipe, RecipeStep } from '../../../shared/recipes/types';
import type { ToolJob } from '../../../shared/tools';
import { realTools } from './tools';

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A folder of its own, as the Mac names it. */
function tempDir(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'recipe-run-')));
  folders.push(dir);
  return dir;
}

/** Every file under `dir`, by path from it. */
function filesIn(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)))
    .sort();
}

const stemOf = (file: string) => path.parse(file).name;

/** What each fake tool makes of its files, in `dir`. */
const makes: Record<string, (files: string[], dir: string) => string[]> = {
  'pdf-to-images': ([file], dir) =>
    [1, 2, 3].map((page) => path.join(dir, `${stemOf(file)}-${page}.png`)),
  'merge-pdfs': (_files, dir) => [path.join(dir, 'Merged.pdf')],
  'images-to-pdf': (_files, dir) => [path.join(dir, 'Images.pdf')],
};

/** A queue whose jobs write a file for each output, one after the other,
 *  unless held, or told to fail. */
function fakeQueue() {
  const events = new EventEmitter();
  const jobs = new Map<string, ToolJob & { files: string[]; dir: string }>();
  const outputs = new Map<string, string[]>();
  const state = {
    hold: false,
    /** A job on these files fails with this. */
    fail: null as null | ((toolId: string, files: string[]) => string | null),
    /** A tool that makes nothing of these. */
    nothing: null as null | ((toolId: string) => boolean),
    started: [] as { toolId: string; files: string[]; values: unknown }[],
    cancelled: [] as string[],
    removed: [] as string[],
  };
  let next = 0;
  const emit = (id: string, change: Partial<ToolJob>) => {
    const job = { ...jobs.get(id)!, ...change };
    jobs.set(id, job);
    events.emit('job-updated', job);
  };
  const finish = (id: string) => {
    const job = jobs.get(id);
    if (!job || (job.status !== 'queued' && job.status !== 'running')) return;
    const why = state.fail?.(job.toolId, job.files) ?? null;
    if (why) return emit(id, { status: 'failed', error: why });
    if (state.nothing?.(job.toolId)) return emit(id, { status: 'done' });
    const made = (
      makes[job.toolId] ??
      (([file], dir) => [
        path.join(dir, `${stemOf(file)}-${job.toolId}${path.extname(file)}`),
      ])
    )(job.files, job.dir);
    for (const file of made) {
      writeFileSync(file, `${job.toolId} of ${job.files.length}`);
    }
    outputs.set(id, made);
    emit(id, {
      status: 'done',
      progress: 100,
      outputs: made.map((file) => path.basename(file)),
    });
  };
  const queue: RunnerQueue = {
    run(toolId, { files, values, saveDir }) {
      assert.ok(saveDir, 'a recipe’s step saves in its own folder');
      state.started.push({ toolId, files: [...files], values });
      const id = `job${next++}`;
      const job = {
        id,
        toolId,
        input: path.basename(files[0]),
        status: 'queued' as const,
        progress: null,
        outputs: [],
        createdAt: 0,
        files: [...files],
        dir: saveDir,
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
      state.cancelled.push(id);
      const job = jobs.get(id);
      if (job && (job.status === 'queued' || job.status === 'running')) {
        // A cancelled tool deletes what it half made, as the queue does.
        emit(id, { status: 'cancelled' });
      }
    },
    remove(id) {
      state.removed.push(id);
    },
    outputsOf: (id) => outputs.get(id) ?? [],
    on: (event, listener) => events.on(event, listener),
  };
  /** Lets held jobs end. */
  const release = () => {
    state.hold = false;
    for (const [id, job] of jobs) {
      if (job.status === 'running') finish(id);
    }
  };
  return { queue, state, release, jobs, emit, finish };
}

function setup(more: Partial<RecipeRunnerDeps> = {}) {
  const root = tempDir();
  const work = path.join(root, 'work');
  const save = path.join(root, 'Saved');
  const inbox = path.join(root, 'Inbox');
  mkdirSync(save);
  mkdirSync(inbox);
  const fake = fakeQueue();
  const recorded: RecipeRunView[] = [];
  const trashed: string[] = [];
  const runner = new RecipeRunner({
    queue: fake.queue,
    tools: realTools,
    workDir: work,
    saveDir: () => save,
    look: async (file) =>
      existsSync(file)
        ? {
            size: readFileSync(file).length,
            mtimeMs: 1,
            ino: 1,
            file: true,
          }
        : null,
    trash: async (file) => {
      trashed.push(file);
      rmSync(file);
    },
    record: (run) => recorded.push(run),
    ...more,
  });
  const given = (...names: string[]) =>
    names.map((name) => {
      const file = path.join(inbox, name);
      writeFileSync(file, name);
      return file;
    });
  const run = async (recipe: Recipe, paths: string[]) => {
    const id = runner.start(recipe, { paths });
    await runner.ended(id);
    return runner.get(id)!;
  };
  return { runner, fake, work, save, inbox, recorded, trashed, given, run };
}

const step = (toolId: string, values = {}): RecipeStep => ({
  toolId,
  values,
});

const recipe = (
  steps: RecipeStep[],
  end: Recipe['end'] = { save: 'settings' },
): Recipe => ({
  v: 1,
  id: '',
  name: 'Tidy Scans',
  accepts: ['pdf'],
  steps,
  end,
});

describe('a run', () => {
  test('one file, two steps: only the last step’s file is kept', async () => {
    const { run, given, save, work, recorded, inbox, fake } = setup();
    const ended = await run(
      recipe([
        step('compress-pdf'),
        step('remove-pdf-metadata', { author: false }),
      ]),
      given('Scan.pdf'),
    );
    assert.equal(ended.state, 'done');
    assert.equal(ended.progress, 100);
    assert.deepEqual(filesIn(save), [
      'Scan-compress-pdf-remove-pdf-metadata.pdf',
    ]);
    assert.deepEqual(ended.results, [
      path.join(save, 'Scan-compress-pdf-remove-pdf-metadata.pdf'),
    ]);
    // What was made along the way is gone, and the file run on is as it was.
    assert.deepEqual(filesIn(work), []);
    assert.deepEqual(filesIn(inbox), ['Scan.pdf']);
    assert.equal(
      readFileSync(path.join(inbox, 'Scan.pdf'), 'utf8'),
      'Scan.pdf',
    );
    // Each step ran with the values the recipe holds, and each job is the
    // run's, off the queue's list.
    assert.deepEqual(fake.state.started[1].values, { author: false });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.state.removed.length, 2);
    assert.equal(recorded.length, 1);
  });

  test('says what a run was started on, and which queue jobs are its steps', async () => {
    const { runner, given, fake } = setup();
    fake.state.hold = true;
    const paths = given('c.pdf');
    const id = runner.start(recipe([step('compress-pdf')]), { paths });
    assert.deepEqual(runner.inputsOf(id), paths);
    assert.deepEqual(runner.inputsOf('none'), []);
    await new Promise((resolve) => setImmediate(resolve));
    const [jobId] = fake.jobs.keys();
    assert.equal(runner.ownsJob(jobId), true);
    assert.equal(runner.ownsJob('another'), false);
    fake.release();
    await runner.ended(id);
    assert.equal(runner.ownsJob(jobId), false);
  });

  test('says how large each result is as it was saved', async () => {
    const { run, given } = setup();
    const ended = await run(recipe([step('compress-pdf')]), given('a.pdf'));
    assert.deepEqual(ended.sizes, [readFileSync(ended.results[0]).length]);
    // None where a result couldn't be looked at.
    const blind = setup({ look: async () => null });
    const unknown = await blind.run(
      recipe([step('compress-pdf')]),
      blind.given('b.pdf'),
    );
    assert.equal(unknown.results.length, 1);
    assert.equal(unknown.sizes, undefined);
  });

  test('fifty files go down the steps each on its own', async () => {
    const { run, given, save, work } = setup();
    const names = Array.from({ length: 50 }, (_, at) => `Page ${at + 1}.pdf`);
    const ended = await run(
      recipe([step('compress-pdf'), step('remove-pdf-metadata')]),
      given(...names),
    );
    assert.equal(ended.state, 'done');
    assert.equal(ended.files, 50);
    assert.equal(filesIn(save).length, 50);
    assert.deepEqual(filesIn(work), []);
  });

  test('a join in the middle takes every file together, once', async () => {
    const { run, given, save, fake } = setup();
    const ended = await run(
      recipe([step('compress-pdf'), step('merge-pdfs'), step('compress-pdf')]),
      given('a.pdf', 'b.pdf', 'c.pdf'),
    );
    assert.equal(ended.state, 'done');
    const merges = fake.state.started.filter(
      ({ toolId }) => toolId === 'merge-pdfs',
    );
    assert.equal(merges.length, 1);
    // In the order the files were given.
    assert.deepEqual(
      merges[0].files.map((file) => path.basename(file)),
      ['a-compress-pdf.pdf', 'b-compress-pdf.pdf', 'c-compress-pdf.pdf'],
    );
    assert.deepEqual(filesIn(save), ['Merged-compress-pdf.pdf']);
  });

  test('a step that makes many of one: each goes on, named as the recipe says', async () => {
    const { run, given, save } = setup();
    const ended = await run(
      recipe([step('pdf-to-images'), step('compress-images')], {
        save: 'settings',
        name: 'Page',
      }),
      given('Scan.pdf'),
    );
    assert.equal(ended.state, 'done');
    assert.deepEqual(filesIn(save), ['Page 1.png', 'Page 2.png', 'Page 3.png']);
  });

  test('a join at the end of a split: one file from many', async () => {
    const { run, given, save } = setup();
    await run(
      recipe([step('pdf-to-images'), step('images-to-pdf')]),
      given('a.pdf', 'b.pdf'),
    );
    assert.deepEqual(filesIn(save), ['Images.pdf']);
    assert.equal(
      readFileSync(path.join(save, 'Images.pdf'), 'utf8'),
      'images-to-pdf of 6',
    );
  });

  test('a file whose step had nothing to do goes on as it was, and is never moved', async () => {
    const { run, given, save, inbox, fake } = setup();
    fake.state.nothing = (toolId) => toolId === 'remove-pdf-metadata';
    const passed = await run(
      recipe([step('remove-pdf-metadata'), step('compress-pdf')]),
      given('a.pdf'),
    );
    assert.deepEqual(filesIn(save), ['a-compress-pdf.pdf']);
    assert.equal(passed.state, 'done');
    // The last step made nothing: there is nothing to save, and the file
    // run on stays where it was.
    const nothing = await run(
      recipe([step('remove-pdf-metadata')]),
      given('b.pdf'),
    );
    assert.equal(nothing.state, 'done');
    assert.deepEqual(nothing.results, []);
    assert.deepEqual(filesIn(inbox), ['a.pdf', 'b.pdf']);
  });

  test('never over a file that is there', async () => {
    const { run, given, save } = setup();
    writeFileSync(path.join(save, 'a-compress-pdf.pdf'), 'mine');
    await run(recipe([step('compress-pdf')]), given('a.pdf'));
    assert.deepEqual(filesIn(save), [
      'a-compress-pdf (2).pdf',
      'a-compress-pdf.pdf',
    ]);
    assert.equal(
      readFileSync(path.join(save, 'a-compress-pdf.pdf'), 'utf8'),
      'mine',
    );
  });

  test('beside each file, or in the recipe’s folder', async () => {
    const beside = setup();
    await beside.run(
      recipe([step('compress-pdf')], { save: 'beside' }),
      beside.given('a.pdf'),
    );
    assert.deepEqual(filesIn(beside.inbox), ['a-compress-pdf.pdf', 'a.pdf']);
    const chosen = setup();
    const folder = path.join(chosen.inbox, 'Out');
    mkdirSync(folder);
    await chosen.run(
      recipe([step('compress-pdf')], { save: { folder } }),
      chosen.given('a.pdf'),
    );
    assert.deepEqual(filesIn(folder), ['a-compress-pdf.pdf']);
  });

  test('never beside a capture, which would take it when deleted', async () => {
    // The inbox stands for the captures folder.
    for (const how of ['recipe', 'settings'] as const) {
      const { run, given, inbox, save } = setup({
        cleared: (dir) => path.basename(dir) === 'Inbox',
        savePlace: () => 'beside',
      });
      const ended = await run(
        recipe(
          [step('compress-pdf')],
          how === 'recipe' ? { save: 'beside' } : { save: 'settings' },
        ),
        given('a.pdf', 'b.pdf'),
      );
      assert.deepEqual(filesIn(inbox), ['a.pdf', 'b.pdf']);
      assert.deepEqual(filesIn(save), [
        'a-compress-pdf.pdf',
        'b-compress-pdf.pdf',
      ]);
      // Said once for the run, however many results it saved.
      assert.equal(ended.note, CLEARED_NOTE);
    }
  });

  test('says nothing of where it saved when that is where it was asked', async () => {
    const beside = setup({ cleared: () => false, savePlace: () => 'beside' });
    const ended = await beside.run(
      recipe([step('compress-pdf')], { save: 'beside' }),
      beside.given('a.pdf'),
    );
    assert.equal(ended.note, undefined);
    // In the save folder anyway, a capture's results need no word.
    const folder = setup({ cleared: () => true });
    const saved = await folder.run(
      recipe([step('compress-pdf')]),
      folder.given('a.pdf'),
    );
    assert.deepEqual(filesIn(folder.save), ['a-compress-pdf.pdf']);
    assert.equal(saved.note, undefined);
  });
});

describe('what fails', () => {
  // What b.pdf is called as it reaches each step.
  const atStep = [
    'b.pdf',
    'b-compress-pdf.pdf',
    'b-compress-pdf-remove-pdf-metadata.pdf',
  ];
  for (const [index, name] of atStep.entries()) {
    test(`one file failing at step ${index + 1} leaves the others be`, async () => {
      const { run, given, save, work, fake } = setup();
      fake.state.fail = (_toolId, files) =>
        path.basename(files[0]) === name ? 'That file is broken.' : null;
      const ended = await run(
        recipe([
          step('compress-pdf'),
          step('remove-pdf-metadata'),
          step('compress-pdf'),
        ]),
        given('a.pdf', 'b.pdf'),
      );
      assert.equal(ended.state, 'done');
      assert.deepEqual(filesIn(save), [
        'a-compress-pdf-remove-pdf-metadata-compress-pdf.pdf',
      ]);
      assert.deepEqual(ended.failed, [
        { file: name, step: index + 1, error: 'That file is broken.' },
      ]);
      assert.deepEqual(filesIn(work), []);
    });
  }

  test('every file failing: the run failed, and nothing is left', async () => {
    const { run, given, save, work, fake } = setup();
    fake.state.fail = (toolId) =>
      toolId === 'remove-pdf-metadata'
        ? 'There isn’t enough space on the disk.'
        : null;
    const ended = await run(
      recipe([step('compress-pdf'), step('remove-pdf-metadata')]),
      given('a.pdf', 'b.pdf'),
    );
    assert.equal(ended.state, 'failed');
    assert.deepEqual(
      ended.failed.map(({ step: at, error }) => [at, error]),
      [
        [2, 'There isn’t enough space on the disk.'],
        [2, 'There isn’t enough space on the disk.'],
      ],
    );
    assert.deepEqual(filesIn(save), []);
    assert.deepEqual(filesIn(work), []);
  });

  test('a disk full as results are saved: said plainly, nothing half saved', async () => {
    const { run, given, save, work } = setup({
      place: async () => {
        throw Object.assign(new Error(`ENOSPC: no space, write '/x'`), {
          code: 'ENOSPC',
        });
      },
    });
    const ended = await run(recipe([step('compress-pdf')]), given('a.pdf'));
    assert.equal(ended.state, 'failed');
    assert.equal(
      ended.failed[0].error,
      'There isn’t enough space on the disk.',
    );
    assert.ok(!ended.failed[0].error.includes('/'));
    assert.deepEqual(filesIn(save), []);
    assert.deepEqual(filesIn(work), []);
  });

  test('a join whose files all failed before it never runs', async () => {
    const { run, given, fake } = setup();
    fake.state.fail = (toolId) =>
      toolId === 'compress-pdf' ? 'Broken.' : null;
    const ended = await run(
      recipe([step('compress-pdf'), step('merge-pdfs')]),
      given('a.pdf', 'b.pdf'),
    );
    assert.equal(ended.state, 'failed');
    assert.ok(
      !fake.state.started.some(({ toolId }) => toolId === 'merge-pdfs'),
    );
  });

  test('today’s free uses running out half-way: the files past it stop there', async () => {
    let left = 3;
    const { run, given, save } = setup({
      take: (toolId) => (toolId === 'remove-pdf-metadata' ? left-- > 0 : true),
    });
    const ended = await run(
      recipe([step('compress-pdf'), step('remove-pdf-metadata')]),
      given('a.pdf', 'b.pdf', 'c.pdf', 'd.pdf', 'e.pdf'),
    );
    assert.equal(filesIn(save).length, 3);
    assert.equal(ended.failed.length, 2);
    assert.ok(ended.failed.every(({ step: at }) => at === 2));
    assert.ok(ended.failed.every(({ error }) => error === LIMIT_REACHED));
  });
});

describe('stopping it', () => {
  test('cancelled half-way: nothing saved, nothing left, not in History', async () => {
    const { runner, given, save, work, fake, recorded } = setup();
    fake.state.hold = true;
    const id = runner.start(
      recipe([step('compress-pdf'), step('remove-pdf-metadata')]),
      { paths: given('a.pdf', 'b.pdf') },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(runner.get(id)?.state, 'running');
    runner.cancel(id);
    await runner.ended(id);
    assert.equal(runner.get(id)?.state, 'cancelled');
    assert.equal(fake.state.cancelled.length, 2);
    assert.deepEqual(filesIn(save), []);
    assert.deepEqual(filesIn(work), []);
    assert.equal(recorded.length, 0);
    // Nothing more starts once it is cancelled.
    const count = fake.state.started.length;
    fake.release();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fake.state.started.length, count);
  });

  test('a core stopped half-way: the next deletes what the run had made', async () => {
    const { runner, work } = setup();
    const left = path.join(work, 'an-earlier-run', '1');
    mkdirSync(left, { recursive: true });
    writeFileSync(path.join(left, 'half.pdf'), 'half');
    await runner.clearLeftovers();
    assert.deepEqual(readdirSync(work), []);
  });

  test('a run under way keeps its folder as leftovers are cleared', async () => {
    const { runner, given, work, fake } = setup();
    fake.state.hold = true;
    const id = runner.start(recipe([step('compress-pdf')]), {
      paths: given('a.pdf'),
    });
    await runner.clearLeftovers();
    assert.deepEqual(readdirSync(work), [id]);
    fake.release();
    await runner.ended(id);
    assert.equal(runner.get(id)?.state, 'done');
  });

  test('Undo moves to the Trash only what the run saved, unchanged, once', async () => {
    const { runner, given, save, inbox, trashed } = setup();
    const id = runner.start(recipe([step('compress-pdf')]), {
      paths: given('a.pdf', 'b.pdf'),
    });
    await runner.ended(id);
    // One was changed since: it stays.
    writeFileSync(path.join(save, 'b-compress-pdf.pdf'), 'changed since');
    assert.deepEqual(await runner.undo(id), { moved: 1, left: 1 });
    assert.deepEqual(trashed, [path.join(save, 'a-compress-pdf.pdf')]);
    assert.deepEqual(filesIn(inbox), ['a.pdf', 'b.pdf']);
    assert.deepEqual(await runner.undo(id), { moved: 0, left: 0 });
  });

  /** A file as the disk has it, so that one put in another's place is
   *  told from it. */
  const onDisk: RecipeRunnerDeps['look'] = async (file) => {
    const info = lstatSync(file, { throwIfNoEntry: false });
    return info
      ? {
          size: info.size,
          mtimeMs: info.mtimeMs,
          ino: info.ino,
          file: info.isFile(),
        }
      : null;
  };
  /** Saves a result over whatever has its name, which a run never does:
   *  for two runs to save under one name with the first's result still
   *  there. */
  const over: RecipeRunnerDeps['place'] = async (from, to) =>
    renameSync(from, to);

  test('a run saved under the names of an earlier run’s results, gone since, is undone', async () => {
    const { runner, run, given, save, inbox, trashed } = setup({
      look: onDisk,
    });
    const paths = given('a.pdf', 'b.pdf');
    const results = ['a-compress-pdf.pdf', 'b-compress-pdf.pdf'].map((name) =>
      path.join(save, name),
    );
    const first = await run(recipe([step('compress-pdf')]), paths);
    assert.deepEqual(first.results, results);
    // Moved away as the Trash takes a file: each is still a file, elsewhere.
    for (const file of results) {
      renameSync(file, path.join(inbox, `binned-${path.basename(file)}`));
    }
    const second = await run(recipe([step('compress-pdf')]), paths);
    assert.deepEqual(second.results, results);
    assert.deepEqual(await runner.undo(second.id), { moved: 2, left: 0 });
    assert.deepEqual(trashed, results);
  });

  test('and with the earlier run’s results replaced since', async () => {
    const { runner, run, given, save, trashed } = setup({
      look: onDisk,
      place: over,
    });
    const paths = given('a.pdf', 'b.pdf');
    const first = await run(recipe([step('compress-pdf')]), paths);
    const second = await run(recipe([step('compress-pdf')]), paths);
    assert.deepEqual(second.results, first.results);
    // The earlier run's results are no longer its own: changed, and not
    // said to be another's.
    assert.deepEqual(await runner.undo(first.id), { moved: 0, left: 2 });
    assert.deepEqual(await runner.undo(second.id), { moved: 2, left: 0 });
    assert.deepEqual(trashed, [
      path.join(save, 'a-compress-pdf.pdf'),
      path.join(save, 'b-compress-pdf.pdf'),
    ]);
  });

  test('never a result another run recorded that is still as both left it', async () => {
    // Told apart by size alone here, so the second run's result, of the
    // same size under the same name, is the very file the first recorded.
    const { runner, run, given, trashed } = setup({ place: over });
    const paths = given('a.pdf');
    const first = await run(recipe([step('compress-pdf')]), paths);
    const second = await run(recipe([step('compress-pdf')]), paths);
    assert.deepEqual(second.results, first.results);
    for (const { id } of [second, first]) {
      assert.deepEqual(await runner.undo(id), {
        moved: 0,
        left: 1,
        theirs: 1,
      });
    }
    assert.deepEqual(trashed, []);
  });

  test('a result saved under the name of a file a run was run on, gone since, is undone', async () => {
    const { runner, run, given, save, inbox, trashed } = setup({
      look: onDisk,
    });
    const [file] = given('a.pdf');
    const result = path.join(save, 'a-compress-pdf.pdf');
    writeFileSync(result, 'there before');
    await run(recipe([step('compress-pdf')]), [result]);
    // Moved away as the Trash takes a file: it is still a file, elsewhere.
    renameSync(result, path.join(inbox, 'binned.pdf'));
    const second = await run(recipe([step('compress-pdf')]), [file]);
    assert.deepEqual(second.results, [result]);
    assert.deepEqual(await runner.undo(second.id), { moved: 1, left: 0 });
    assert.deepEqual(trashed, [result]);
  });

  test('never a result another run was run on that is still there, unchanged', async () => {
    const { runner, run, given, trashed } = setup({ look: onDisk });
    const first = await run(recipe([step('compress-pdf')]), given('a.pdf'));
    await run(recipe([step('compress-pdf')]), first.results);
    assert.deepEqual(await runner.undo(first.id), {
      moved: 0,
      left: 1,
      theirs: 1,
    });
    assert.deepEqual(trashed, []);
  });

  test('nor one replaced while a run on it waited its turn, during it or after', async () => {
    const { runner, run, fake, given, save, inbox, trashed } = setup({
      look: onDisk,
    });
    const [file] = given('a.pdf');
    const result = path.join(save, 'a-compress-pdf.pdf');
    writeFileSync(result, 'there before');
    const queue = fake.queue;
    // The run on it waits, as another is under way.
    const start = queue.run;
    let begin = () => {};
    queue.run = (toolId, request) => {
      queue.run = start;
      const [job] = start(toolId, request);
      fake.jobs.set(job.id, { ...fake.jobs.get(job.id)!, status: 'running' });
      begin = fake.release;
      return [job];
    };
    const waiting = runner.start(recipe([step('compress-pdf')]), {
      paths: [result],
    });
    await new Promise((resolve) => setImmediate(resolve));
    renameSync(result, path.join(inbox, 'binned.pdf'));
    const made = await run(recipe([step('compress-pdf')]), [file]);
    assert.deepEqual(made.results, [result]);
    const left = { moved: 0, left: 1, theirs: 1 };
    assert.equal(runner.get(waiting)?.state, 'running');
    assert.deepEqual(await runner.undo(made.id), left);
    begin();
    await runner.ended(waiting);
    assert.deepEqual(await runner.undo(made.id), left);
    assert.deepEqual(trashed, []);
  });

  test('nor one a run took that ends while Undo looks', async () => {
    let looking = async (_file: string) => {};
    const { runner, run, fake, given, save, inbox, trashed } = setup({
      look: async (file) => {
        const found = await onDisk(file);
        await looking(file);
        return found;
      },
    });
    const [file] = given('a.pdf');
    const result = path.join(save, 'a-compress-pdf.pdf');
    writeFileSync(result, 'there before');
    fake.state.hold = true;
    const waiting = runner.start(recipe([step('compress-pdf')]), {
      paths: [result],
    });
    // Its job is under way, and held there.
    for (let n = 0; n < 3; n += 1) {
      await new Promise((resolve) => setImmediate(resolve));
    }
    fake.state.hold = false;
    renameSync(result, path.join(inbox, 'binned.pdf'));
    const made = await run(recipe([step('compress-pdf')]), [file]);
    assert.deepEqual(made.results, [result]);
    // It ends as Undo looks at what the later run saved, and its own last
    // look comes back only after Undo is done.
    let undone = () => {};
    const after = new Promise<void>((resolve) => {
      undone = resolve;
    });
    looking = async () => {
      looking = async (asked) => {
        if (asked === result) await after;
      };
      fake.release();
      await runner.ended(waiting);
    };
    const said = await runner.undo(made.id);
    undone();
    assert.equal(runner.get(waiting)?.state, 'done');
    assert.deepEqual(said, { moved: 0, left: 1, theirs: 1 });
    assert.deepEqual(trashed, []);
  });

  test('nor one by its path alone, where that run’s file couldn’t be looked at', async () => {
    let blind = true;
    const { runner, run, given, save, inbox, trashed } = setup({
      look: async (file) => {
        if (blind) throw new Error('not now');
        return onDisk(file);
      },
    });
    const [file] = given('a.pdf');
    const result = path.join(save, 'a-compress-pdf.pdf');
    writeFileSync(result, 'there before');
    await run(recipe([step('compress-pdf')]), [result]);
    blind = false;
    renameSync(result, path.join(inbox, 'binned.pdf'));
    const second = await run(recipe([step('compress-pdf')]), [file]);
    assert.deepEqual(second.results, [result]);
    assert.deepEqual(await runner.undo(second.id), {
      moved: 0,
      left: 1,
      theirs: 1,
    });
    assert.deepEqual(trashed, []);
  });

  test('one progress across every step and file', async () => {
    const { runner, given, fake } = setup();
    const seen: number[] = [];
    runner.on('run-updated', (run) => seen.push(run.progress));
    const id = runner.start(
      recipe([step('compress-pdf'), step('remove-pdf-metadata')]),
      { paths: given('a.pdf', 'b.pdf') },
    );
    await runner.ended(id);
    assert.equal(seen.at(-1), 100);
    for (const [at, value] of seen.entries()) {
      if (at > 0) assert.ok(value >= seen[at - 1], `${seen}`);
    }
    assert.ok(seen.some((value) => value > 0 && value < 100));
    void fake;
  });
});

describe('what a step says it is doing', () => {
  const READY = 'Getting text recognition ready…';
  const turn = () => new Promise((resolve) => setImmediate(resolve));

  /** A run whose jobs are all held under way, and what it says now. */
  const held = async (names: string[], steps: RecipeStep[]) => {
    const made = setup();
    made.fake.state.hold = true;
    const id = made.runner.start(recipe(steps), {
      paths: made.given(...names),
    });
    await turn();
    return {
      ...made,
      id,
      says: () => made.runner.get(id)!.doing,
      jobs: () => [...made.fake.jobs.keys()],
    };
  };

  test('is said while the job says it, and again when it says it again', async () => {
    const { runner, fake, id, says, jobs } = await held(
      ['a.pdf'],
      [step('compress-pdf')],
    );
    const told: (string | undefined)[] = [];
    runner.on('run-updated', ({ doing }) => told.push(doing));
    assert.equal('doing' in runner.get(id)!, false);
    const [job] = jobs();
    fake.emit(job, { step: READY });
    assert.equal(says(), READY);
    // The words are beside the step's number, never in place of it.
    assert.equal(runner.get(id)!.step, 1);
    fake.emit(job, { progress: 60, step: undefined });
    assert.equal('doing' in runner.get(id)!, false);
    fake.emit(job, { step: READY });
    fake.emit(job, { progress: 80, step: undefined });
    assert.deepEqual(told, [READY, undefined, READY, undefined]);
    fake.release();
    await runner.ended(id);
  });

  test('goes as its step ends, though the job never took it back', async () => {
    const { runner, fake, id, says, jobs } = await held(
      ['a.pdf'],
      [step('compress-pdf'), step('remove-pdf-metadata')],
    );
    const [first] = jobs();
    fake.emit(first, { step: READY });
    fake.finish(first);
    assert.equal(runner.get(id)!.step, 2);
    assert.equal(says(), undefined);
    // The step after may say its own.
    await turn();
    const second = jobs()[1];
    fake.emit(second, { step: 'Working on it…' });
    assert.equal(says(), 'Working on it…');
    fake.finish(second);
    assert.equal(says(), undefined);
    await runner.ended(id);
    assert.equal(runner.get(id)!.state, 'done');
    assert.equal(says(), undefined);
  });

  test('goes as the job fails, or the run is cancelled', async () => {
    const failing = await held(['a.pdf'], [step('compress-pdf')]);
    failing.fake.emit(failing.jobs()[0], { step: READY });
    failing.fake.state.fail = () => 'Broken.';
    failing.fake.finish(failing.jobs()[0]);
    assert.equal(failing.says(), undefined);
    await failing.runner.ended(failing.id);
    assert.equal(failing.runner.get(failing.id)!.state, 'failed');
    assert.equal(failing.says(), undefined);

    const stopped = await held(['a.pdf'], [step('compress-pdf')]);
    stopped.fake.emit(stopped.jobs()[0], { step: READY });
    stopped.runner.cancel(stopped.id);
    assert.equal(stopped.says(), undefined);
    await stopped.runner.ended(stopped.id);
    assert.equal(stopped.runner.get(stopped.id)!.state, 'cancelled');
    assert.equal(stopped.says(), undefined);
  });

  test('of several files, is the first’s that says any, until none does', async () => {
    const { runner, fake, id, says, jobs } = await held(
      ['a.pdf', 'b.pdf', 'c.pdf'],
      [step('compress-pdf')],
    );
    const [a, b, c] = jobs();
    fake.emit(c, { step: 'Third' });
    assert.equal(says(), 'Third');
    fake.emit(b, { step: 'Second' });
    assert.equal(says(), 'Second');
    // One without any moving on takes nothing away.
    fake.emit(a, { progress: 70 });
    assert.equal(says(), 'Second');
    fake.finish(b);
    assert.equal(says(), 'Third');
    fake.emit(c, { step: undefined });
    assert.equal(says(), undefined);
    fake.release();
    await runner.ended(id);
    assert.equal(runner.get(id)!.results.length, 3);
  });
});

describe('what is refused before anything starts', () => {
  test('each, saying why', async () => {
    const { runner, given, work, inbox } = setup({
      canWrite: (dir) => !dir.endsWith('Locked'),
    });
    const [file] = given('a.pdf');
    const sound = recipe([step('compress-pdf')]);
    const refused = (made: Recipe, paths: string[], message: RegExp) =>
      assert.throws(() => runner.start(made, { paths }), message);
    refused(recipe([step('sign-pdf')]), [file], /can’t be in a recipe/);
    refused(recipe([step('no-such-tool')]), [file], /isn’t in this version/);
    refused(sound, [], /Nothing to work on/);
    refused(sound, ['a.pdf'], /Can’t read a\.pdf/);
    refused(sound, [path.join(inbox, 'gone.pdf')], /Can’t read gone\.pdf/);
    refused(sound, given('a.mov'), /doesn’t take a\.mov/);
    refused(sound, Array(1001).fill(file), /1,000 files at most/);
    refused(
      recipe([step('compress-pdf')], {
        save: { folder: path.join(inbox, 'Locked') },
      }),
      [file],
      /folder isn’t there/,
    );
    assert.throws(
      () => runner.start(sound, { paths: [file], asked: [{ quality: 'low' }] }),
      /isn’t asked for/,
    );
    assert.equal(existsSync(work), false);
  });

  test('a value asked at each run is checked like any other', () => {
    const { runner, given } = setup();
    const asking = recipe([{ ...step('compress-pdf'), ask: ['preset'] }]);
    assert.throws(
      () =>
        runner.start(asking, {
          paths: given('a.pdf'),
          asked: [{ preset: 'Sideways' }],
        }),
      /no longer offers that/,
    );
  });
});

describe('the Offlane folder’s own part', () => {
  /** A runner beside a made-up Offlane folder whose support folder is
   *  where its files come from. */
  async function withFolder() {
    const inUse = new OfflaneFolderInUse();
    const t = setup({ inOfflaneSupport: inUse.inSupport });
    const root = path.join(path.dirname(t.save), 'Offlane');
    const support = path.join(root, 'support');
    mkdirSync(path.join(support, 'scripts'), { recursive: true });
    await inUse.use(root, async () => {});
    return { ...t, inUse, support };
  }

  test('a recipe can’t save in it', async () => {
    const t = await withFolder();
    for (const folder of [t.support, path.join(t.support, 'scripts')]) {
      assert.throws(
        () =>
          t.runner.start(recipe([step('compress-pdf')], { save: { folder } }), {
            paths: t.given('a.pdf'),
          }),
        { message: RECIPE_KEPT_OUT },
      );
    }
    assert.deepEqual(t.fake.state.started, []);
    assert.deepEqual(filesIn(t.support), []);
  });

  test('beside a file in it, results go to the save folder instead', async () => {
    const t = await withFolder();
    const file = path.join(t.support, 'scripts', 'notes.pdf');
    writeFileSync(file, 'pdf');
    await t.run(recipe([step('compress-pdf')], { save: 'beside' }), [file]);
    assert.deepEqual(filesIn(t.support), ['scripts/notes.pdf']);
    assert.deepEqual(filesIn(t.save), ['notes-compress-pdf.pdf']);
  });

  test('chosen while a run works, its folder is passed over and nothing is lost', async () => {
    const inUse = new OfflaneFolderInUse();
    const t = setup({ inOfflaneSupport: inUse.inSupport });
    const root = path.join(path.dirname(t.save), 'Offlane');
    const folder = path.join(root, 'support', 'scripts');
    mkdirSync(folder, { recursive: true });
    t.fake.state.hold = true;
    const id = t.runner.start(
      recipe([step('compress-pdf')], { save: { folder } }),
      { paths: t.given('b.pdf') },
    );
    await inUse.use(root, async () => {});
    await new Promise((resolve) => setImmediate(resolve));
    t.fake.release();
    await t.runner.ended(id);
    assert.deepEqual(filesIn(folder), []);
    assert.deepEqual(filesIn(t.save), ['b-compress-pdf.pdf']);
  });
});

describe('where a run would save, asked before it starts', () => {
  test('as each Results choice says, and Save Results for Settings', () => {
    const { runner, given, save, inbox } = setup({
      savePlace: () => 'beside',
    });
    const [a] = given('a.pdf');
    const own = path.join(inbox, 'Out');
    mkdirSync(own);
    const asked = (end: Recipe['end']) =>
      runner.savesTo(recipe([step('compress-pdf')], end), [a]);
    assert.deepEqual(asked({ save: 'beside' }), [{ input: a, to: 'beside' }]);
    assert.deepEqual(asked({ save: 'settings' }), [{ input: a, to: 'beside' }]);
    assert.deepEqual(asked({ save: { folder: own } }), [
      { input: a, to: 'recipe-folder' },
    ]);
    // Settings saying the save folder.
    const folder = setup({ savePlace: () => 'folder' });
    const [b] = folder.given('b.pdf');
    assert.deepEqual(
      folder.runner.savesTo(recipe([step('compress-pdf')]), [b]),
      [{ input: b, to: 'download-folder', why: 'setting' }],
    );
    // The recipe's own choice of beside is kept whatever Settings says.
    assert.deepEqual(
      folder.runner.savesTo(
        recipe([step('compress-pdf')], { save: 'beside' }),
        [b],
      ),
      [{ input: b, to: 'beside' }],
    );
    assert.deepEqual(filesIn(save), []);
  });

  test('never beside a capture, nor where it can’t be written', () => {
    const { runner, given } = setup({
      cleared: (dir) => path.basename(dir) === 'Inbox',
      canWrite: (dir) => path.basename(dir) !== 'Locked',
    });
    const [capture] = given('a.pdf');
    const locked = path.join(path.dirname(path.dirname(capture)), 'Locked');
    const beside = recipe([step('compress-pdf')], { save: 'beside' });
    assert.deepEqual(
      runner.savesTo(beside, [capture, path.join(locked, 'b.pdf')]),
      [
        { input: capture, to: 'download-folder', why: 'cleared' },
        {
          input: path.join(locked, 'b.pdf'),
          to: 'download-folder',
          why: 'unwritable',
        },
      ],
    );
  });

  test('never beside what is pasted or recorded, there for a while', async () => {
    for (const end of [
      { save: 'beside' },
      { save: 'settings' },
    ] as Recipe['end'][]) {
      const t = setup({
        savePlace: () => 'beside',
        temporary: (dir) => path.basename(dir) === 'Inbox',
      });
      const [a] = t.given('a.pdf');
      const made = recipe([step('compress-pdf')], end);
      assert.deepEqual(t.runner.savesTo(made, [a]), [
        { input: a, to: 'download-folder', why: 'temporary' },
      ]);
      // And the run itself does as it was told.
      await t.run(made, [a]);
      assert.deepEqual(filesIn(t.inbox), ['a.pdf']);
      assert.deepEqual(filesIn(t.save), ['a-compress-pdf.pdf']);
    }
  });

  test('a recipe that joins its files saves them where the first one’s go', () => {
    const { runner, given, inbox } = setup({ cleared: () => false });
    const other = path.join(path.dirname(inbox), 'Other');
    mkdirSync(other);
    const [a] = given('a.pdf');
    const b = path.join(other, 'b.pdf');
    writeFileSync(b, 'b');
    const merge = recipe([step('merge-pdfs')], { save: 'beside' });
    assert.deepEqual(runner.savesTo(merge, [a, b]), [
      { input: a, to: 'beside' },
      { input: b, to: 'beside' },
    ]);
  });

  test('refused as a run would be, and nothing made either way', () => {
    const { runner, given, work, inbox } = setup({
      canWrite: (dir) => !dir.endsWith('Locked'),
    });
    const [a] = given('a.pdf');
    assert.throws(
      () =>
        runner.savesTo(
          recipe([step('compress-pdf')], {
            save: { folder: path.join(inbox, 'Locked') },
          }),
          [a],
        ),
      /folder isn’t there/,
    );
    assert.throws(
      () => runner.savesTo(recipe([step('compress-pdf')]), ['a.pdf']),
      /Can’t read a\.pdf/,
    );
    runner.savesTo(recipe([step('compress-pdf')], { save: 'beside' }), [a]);
    assert.equal(existsSync(work), false);
    assert.deepEqual(filesIn(inbox), ['a.pdf']);
  });

  test('says where a run then saves', async () => {
    for (const end of [
      { save: 'beside' },
      { save: 'settings' },
    ] as Recipe['end'][]) {
      const t = setup();
      const [a] = t.given('a.pdf');
      const made = recipe([step('compress-pdf')], end);
      const [said] = t.runner.savesTo(made, [a]);
      await t.run(made, [a]);
      const where = said.to === 'beside' ? t.inbox : t.save;
      assert.ok(filesIn(where).includes('a-compress-pdf.pdf'));
    }
  });
});
