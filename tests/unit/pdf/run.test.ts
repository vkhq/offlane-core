import assert from 'node:assert/strict';
import { type ChildProcess, fork } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { CANCELLED, type PdfJobResult } from '../../../src/pdf/messages';
import {
  type JobOptions,
  PdfJobs,
  type WorkerHandle,
  setPdfJobs,
} from '../../../src/pdf/pool';
import {
  PLAN_EMPTY,
  PLAN_TOO_BIG,
  PLAN_UNREADABLE,
  readPlan,
  resultNames,
  runPdf,
} from '../../../src/pdf/run';
import { workFolderPrefix } from '../../../src/tools/output';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { rememberable } from '../../../shared/launcher/launch';
import { type Fingerprint, undoPlan } from '../../../shared/launcher/undo';
import type { PdfJob } from '../../../shared/pdf/jobs';
import type { PagePlan } from '../../../shared/pdf/plan';
import {
  MAX_PLAN_BYTES,
  type ToolJob,
  defineOptions,
  inBar,
  parseValues,
  plan,
  summarizeOptions,
  text as textOption,
} from '../../../shared/tools';
import { text as textPdf } from './documents';
import { tick } from './fakeWorker';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-run-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPdfJobs(null));

const options = defineOptions({
  plan: plan(),
  name: textOption('Save As', ''),
});

let places = 0;
/** A folder holding Lease.pdf, and an empty save folder. */
function setup() {
  const at = path.join(root, `case-${places++}`);
  const files = path.join(at, 'files');
  const save = path.join(at, 'save');
  mkdirSync(files, { recursive: true });
  mkdirSync(save);
  const input = path.join(files, 'Lease.pdf');
  writeFileSync(input, '%PDF-1.7 made up');
  return { files, save, input };
}

/** What is in a folder, sorted. */
const listed = (dir: string) => readdirSync(dir).sort();

/** A queue whose one tool saves the plan it is given as a pages job. */
function queueFor(save: string, keep?: (job: PdfJob) => void) {
  const handler: ToolHandler = {
    options,
    combines: true,
    run: async (context) => {
      const values = context.values as { plan: string };
      const job: PdfJob = {
        kind: 'pages',
        inputs: context.inputs,
        plan: readPlan(values.plan, context.inputs.length),
        keep: { outline: true, perFile: false, fields: true },
      };
      keep?.(job);
      await runPdf(context, job);
    },
  };
  return new ToolQueue({
    handlers: new Map([['organize-pdf', handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
}

/** The job's end, however it ends. */
function ended(queue: ToolQueue, id: string): Promise<ToolJob> {
  return new Promise((resolve) => {
    const look = (job: ToolJob) => {
      if (job.id !== id) return;
      if (['done', 'failed', 'cancelled'].includes(job.status)) {
        queue.off('job-updated', look);
        resolve(job);
      }
    };
    queue.on('job-updated', look);
  });
}

/** A plan of `parts` parts, each of the first page of the first file. */
const planText = (...names: string[]) =>
  JSON.stringify({
    v: 1,
    parts: names.map((name) => ({ name, pages: [['p', 0, 0, 0]] })),
  } satisfies PagePlan);

/** A runner that writes one file per part in the job's folder, after
 *  `before` has had its say. */
function writer(
  before: (options: JobOptions) => Promise<void> = async () => {},
  seen: { dirs: string[] } = { dirs: [] },
) {
  return {
    seen,
    run: async (job: PdfJob, options: JobOptions): Promise<PdfJobResult> => {
      seen.dirs.push(options.dir);
      options.onProgress?.(50);
      await before(options);
      if (options.signal.aborted) throw new Error(CANCELLED);
      const parts = job.kind === 'pages' ? job.plan.parts.length : 1;
      const files: string[] = [];
      for (let i = 0; i < parts; i++) {
        const file = path.join(options.dir, `out-${i}.pdf`);
        writeFileSync(file, `part ${i}`);
        files.push(file);
      }
      return { files };
    },
  };
}

describe('the plan a PDF screen sends', () => {
  test('is an option of its own, never shown, summed up or remembered', () => {
    assert.deepEqual(plan(), { kind: 'plan', label: 'Pages', value: '' });
    const values = parseValues(options, { plan: planText('a'), name: 'x' });
    assert.equal(values.plan, planText('a'));
    assert.equal(inBar(options, 'plan', values), false);
    assert.deepEqual(summarizeOptions(options, values), ['x']);
    assert.equal(rememberable(options, 'plan'), false);
  });

  test('is kept whole or not at all', () => {
    const whole = `"${'a'.repeat(MAX_PLAN_BYTES - 2)}"`;
    assert.equal(parseValues(options, { plan: whole }).plan, whole);
    const over = `"${'a'.repeat(MAX_PLAN_BYTES - 1)}"`;
    assert.equal(parseValues(options, { plan: over }).plan, '');
    // Counted in bytes: three-byte letters fill it three times as fast.
    const wide = '€'.repeat(Math.floor(MAX_PLAN_BYTES / 3) + 1);
    assert.equal(parseValues(options, { plan: wide }).plan, '');
    assert.equal(parseValues(options, { plan: 42 }).plan, '');
  });

  test('is read by the handler as the files given allow', () => {
    assert.deepEqual(readPlan(planText('a'), 1).parts[0].name, 'a');
    // A page of a second file, when the job has one.
    const second = JSON.stringify({
      v: 1,
      parts: [{ name: 'a', pages: [['p', 1, 0, 0]] }],
    });
    assert.throws(() => readPlan(second, 1), { message: PLAN_UNREADABLE });
    assert.equal(readPlan(second, 2).parts[0].pages[0][1], 1);
    assert.throws(() => readPlan('', 1), { message: PLAN_EMPTY });
    assert.throws(() => readPlan(undefined, 1), { message: PLAN_EMPTY });
    assert.throws(() => readPlan('{nope', 1), { message: PLAN_UNREADABLE });
    assert.throws(() => readPlan('{"v":2,"parts":[]}', 1), {
      message: PLAN_UNREADABLE,
    });
    assert.throws(() => readPlan(`"${'a'.repeat(MAX_PLAN_BYTES)}"`, 1), {
      message: PLAN_TOO_BIG,
    });
  });
});

describe('naming what a job makes', () => {
  const pages = (...names: string[]): PdfJob => ({
    kind: 'pages',
    inputs: ['/f/Lease.pdf'],
    plan: JSON.parse(planText(...names)),
    keep: { outline: true, perFile: false, fields: true },
  });

  test('from the names the person gave, made safe', () => {
    assert.deepEqual(
      resultNames(
        pages('../x', 'a/b', '.hidden', 'back‮wards', 'A', 'a', ''),
        ['1', '2', '3', '4', '5', '6', '7'].map((n) => `/w/${n}.pdf`),
        '/f/Lease.pdf',
      ),
      ['-x', 'a-b', 'hidden', 'backwards', 'A', 'a 2', 'Lease 7'],
    );
    const long = resultNames(pages('é'.repeat(200)), ['/w/1.pdf'], '/f/a.pdf');
    assert.ok(new TextEncoder().encode(long[0]).length <= 120);
  });

  test('after the input when nothing else names it', () => {
    assert.deepEqual(
      resultNames(pages(''), ['/w/1.pdf'], '/f/Lease.pdf', '-organized'),
      ['Lease-organized'],
    );
    // A single result of any other job takes the name the person typed,
    // made safe, or the input's when that comes to nothing.
    const lock: PdfJob = {
      kind: 'lock',
      input: '/f/Lease.pdf',
      limits: { print: true, copy: true, edit: true },
    };
    const one = ['/w/locked.pdf'];
    assert.deepEqual(
      resultNames(lock, one, '/f/Lease.pdf', '-locked', 'Lease for Sam'),
      ['Lease for Sam'],
    );
    assert.deepEqual(
      resultNames(lock, one, '/f/Lease.pdf', '-locked', '../a/b'),
      ['-a-b'],
    );
    assert.deepEqual(
      resultNames(lock, one, '/f/Lease.pdf', '-locked', ' \u202e '),
      ['Lease-locked'],
    );
    assert.deepEqual(resultNames(lock, one, '/f/Lease.pdf', '-locked'), [
      'Lease-locked',
    ]);
    assert.deepEqual(
      resultNames(
        {
          kind: 'pictures',
          input: '/f/Lease.pdf',
          pages: [0, 1],
          format: 'png',
          dpi: 72,
          quality: 80,
        },
        ['/w/Lease 1.png', '/w/Lease 2.png'],
        '/f/Lease.pdf',
      ),
      ['Lease 1', 'Lease 2'],
    );
  });
});

describe('saving through the queue', () => {
  test('one file goes in the save folder, named as the person said', async () => {
    const { save, input } = setup();
    const runner = writer();
    setPdfJobs(runner);
    const queue = queueFor(save);
    const progress: (number | null)[] = [];
    queue.on('job-updated', (job) => progress.push(job.progress));
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('Lease-organized') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done');
    assert.deepEqual(done.outputs, ['Lease-organized.pdf']);
    assert.deepEqual(listed(save), ['Lease-organized.pdf']);
    assert.equal(
      readFileSync(path.join(save, 'Lease-organized.pdf'), 'utf8'),
      'part 0',
    );
    assert.ok(progress.includes(50), 'the worker’s progress is shown');
    // Its work folder was beside the result, and is gone.
    assert.equal(path.dirname(runner.seen.dirs[0]), save);
    assert.ok(path.basename(runner.seen.dirs[0]).startsWith(workFolderPrefix));
    assert.ok(!existsSync(runner.seen.dirs[0]));
    // The original is as it was.
    assert.equal(readFileSync(input, 'utf8'), '%PDF-1.7 made up');
  });

  test('several go in a folder made for them, never one already there', async () => {
    const { save, input } = setup();
    setPdfJobs(writer());
    mkdirSync(path.join(save, 'Lease pages'));
    writeFileSync(path.join(save, 'Lease pages', 'mine.txt'), 'kept');
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('Part 1', 'Part 2', '') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done');
    const folder = path.join(save, 'Lease pages (2)');
    assert.deepEqual(listed(folder), [
      'Lease 3.pdf',
      'Part 1.pdf',
      'Part 2.pdf',
    ]);
    assert.deepEqual(queue.outputsOf(job.id), [
      path.join(folder, 'Part 1.pdf'),
      path.join(folder, 'Part 2.pdf'),
      path.join(folder, 'Lease 3.pdf'),
    ]);
    assert.deepEqual(listed(path.join(save, 'Lease pages')), ['mine.txt']);
  });

  test('a name of ../x stays in the save folder', async () => {
    const { save, input, files } = setup();
    setPdfJobs(writer());
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('../x') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done');
    assert.deepEqual(listed(save), ['-x.pdf']);
    assert.deepEqual(listed(path.dirname(save)), ['files', 'save']);
    assert.deepEqual(listed(files), ['Lease.pdf']);
  });

  test('the queue takes no name with a folder in it, nor a folder not the job’s', async () => {
    const { save, input } = setup();
    const tried: string[] = [];
    const handler: ToolHandler = {
      options,
      run: async (context) => {
        for (const attempt of [
          () => context.namedPath!('../x', 'pdf'),
          () => context.namedPath!('a/b', 'pdf'),
          () => context.namedPath!('.hidden', 'pdf'),
          () => context.namedPath!('ok', 'pdf/../../x'),
          () => context.namedPath!('ok', 'pdf', save),
          () => context.outputFolder!('../up'),
          () => context.outputFolder!(''),
        ]) {
          assert.throws(attempt);
          tried.push('refused');
        }
      },
    };
    const queue = new ToolQueue({
      handlers: new Map([['t', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
    });
    const [job] = queue.run('t', { files: [input], links: [], values: {} });
    assert.equal((await ended(queue, job.id)).status, 'done');
    assert.equal(tried.length, 7);
    assert.deepEqual(listed(save), []);
  });

  test('a plan naming a file that isn’t there fails, and writes nothing', async () => {
    const { save, input } = setup();
    const runner = writer();
    setPdfJobs(runner);
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: {
        plan: JSON.stringify({
          v: 1,
          parts: [{ name: 'a', pages: [['p', 3, 0, 0]] }],
        }),
      },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, PLAN_UNREADABLE);
    assert.deepEqual(runner.seen.dirs, []);
    assert.deepEqual(listed(save), []);
  });

  test('a job may only read the files it was run on', async () => {
    const { save, input, files } = setup();
    const other = path.join(files, 'Other.pdf');
    writeFileSync(other, '%PDF-1.7 not given');
    const runner = writer();
    setPdfJobs(runner);
    const queue = queueFor(save, (job) => {
      if (job.kind === 'pages') job.inputs = [other];
    });
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('a') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'failed');
    assert.deepEqual(runner.seen.dirs, []);
    assert.deepEqual(listed(save), []);
  });

  test('cancelled while it works, it leaves nothing behind', async () => {
    const { save, input } = setup();
    let started!: () => void;
    const working = new Promise<void>((resolve) => (started = resolve));
    const runner = writer(
      (options) =>
        new Promise((resolve) => {
          started();
          options.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        }),
    );
    setPdfJobs(runner);
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('a', 'b') },
    });
    await working;
    queue.cancel(job.id);
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'cancelled');
    assert.deepEqual(listed(save), []);
  });

  test('cancelled as its files are put in place, its folder goes too', async () => {
    const { save, input } = setup();
    setPdfJobs(writer());
    let id = '';
    let placed = 0;
    let stopped = '';
    const handler: ToolHandler = {
      options,
      run: async (context) => {
        const job: PdfJob = {
          kind: 'pages',
          inputs: context.inputs,
          plan: readPlan(planText('a', 'b', 'c'), 1),
          keep: { outline: true, perFile: false, fields: true },
        };
        // Stopped once the first file is named: as the files are moved.
        const namedPath: typeof context.namedPath = (...args) => {
          if (++placed === 2) {
            stopped = path.dirname(args[2] ?? '');
            queue.cancel(id);
          }
          return context.namedPath!(...args);
        };
        await runPdf({ ...context, namedPath }, job);
      },
    };
    const queue = new ToolQueue({
      handlers: new Map([['t', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
    });
    const [job] = queue.run('t', { files: [input], links: [], values: {} });
    id = job.id;
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'cancelled');
    assert.equal(placed, 2, 'it stops before the third');
    assert.equal(stopped, save);
    assert.deepEqual(listed(save), []);
  });

  test('a failed job leaves nothing, but keeps what someone else put in its folder', async () => {
    const { save, input } = setup();
    setPdfJobs(writer());
    // A handler that fails after its files are in place.
    const handler: ToolHandler = {
      options,
      run: async (context) => {
        const job: PdfJob = {
          kind: 'pages',
          inputs: context.inputs,
          plan: readPlan(planText('a', 'b'), 1),
          keep: { outline: true, perFile: false, fields: true },
        };
        const placed = await runPdf(context, job);
        if (context.values.name === 'intruder') {
          writeFileSync(path.join(path.dirname(placed[0]), 'theirs.txt'), '!');
        } else {
          // Finder's own file doesn't keep a folder.
          writeFileSync(path.join(path.dirname(placed[0]), '.DS_Store'), '');
        }
        throw new Error('Then it failed.');
      },
    };
    const queue = new ToolQueue({
      handlers: new Map([['t', handler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
    });
    const [first] = queue.run('t', { files: [input], links: [], values: {} });
    assert.equal((await ended(queue, first.id)).status, 'failed');
    assert.deepEqual(listed(save), []);

    const [second] = queue.run('t', {
      files: [input],
      links: [],
      values: { name: 'intruder' },
    });
    assert.equal((await ended(queue, second.id)).status, 'failed');
    assert.deepEqual(listed(save), ['Lease pages']);
    assert.deepEqual(listed(path.join(save, 'Lease pages')), ['theirs.txt']);
  });

  test('a worker that fails leaves no folder and no work', async () => {
    const { save, input } = setup();
    setPdfJobs({
      run: async (_job, options) => {
        writeFileSync(path.join(options.dir, 'half.pdf'), 'half');
        throw new Error('This PDF couldn’t be worked on.');
      },
    });
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('a', 'b') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'failed');
    assert.equal(done.error, 'This PDF couldn’t be worked on.');
    assert.deepEqual(listed(save), []);
  });

  test('an answer naming a file outside the job’s folder is turned away', async () => {
    const { save, input, files } = setup();
    const outside = path.join(files, 'Lease.pdf');
    // A worker that does the job, then claims a file that isn't its own.
    const worker = (): WorkerHandle => {
      const listeners: Record<string, ((value: never) => void)[]> = {};
      return {
        postMessage: (message) => {
          const { id, dir } = message as { id: string; dir: string };
          writeFileSync(path.join(dir, 'ok.pdf'), 'ok');
          queueMicrotask(() =>
            listeners.message?.forEach((listen) =>
              listen({
                type: 'done',
                id,
                result: { files: [path.join(dir, 'ok.pdf'), outside] },
              } as never),
            ),
          );
        },
        kill: () => {
          // Electron's process reports its end a moment later.
          queueMicrotask(() =>
            listeners.exit?.forEach((listen) => listen(15 as never)),
          );
          return true;
        },
        on: ((event: string, listener: (value: never) => void) => {
          (listeners[event] ??= []).push(listener);
        }) as WorkerHandle['on'],
      };
    };
    setPdfJobs(new PdfJobs({ fork: worker }));
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('a', 'b') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'failed');
    assert.deepEqual(listed(save), []);
    assert.equal(readFileSync(outside, 'utf8'), '%PDF-1.7 made up');
  });

  /**
   * A worker that says nothing, and when stopped writes in its job's folder
   * a while after, as a process does before it has ended, then ends; or,
   * with `never`, doesn't end at all.
   */
  function late(never = false) {
    const made: { dir: string; ended: boolean }[] = [];
    const fork = (): WorkerHandle => {
      const listeners: ((code: number) => void)[] = [];
      const seen = { dir: '', ended: false };
      made.push(seen);
      return {
        postMessage: (message) => {
          const { type, dir } = message as { type: string; dir: string };
          if (type === 'run') seen.dir = dir;
        },
        kill: () => {
          if (never) return true;
          setTimeout(() => {
            writeFileSync(path.join(seen.dir, 'out-0.pdf'), 'half');
            seen.ended = true;
            for (const take of listeners) take(15);
          }, 30);
          return true;
        },
        on: ((event: string, listener: (code: number) => void) => {
          if (event === 'exit') listeners.push(listener);
        }) as WorkerHandle['on'],
      };
    };
    return { made, fork };
  }

  for (const how of ['cancelled', 'too long'] as const) {
    test(`${how}, its worker is waited for, and no work folder is left`, async () => {
      const { save, input } = setup();
      const { made, fork } = late();
      setPdfJobs(
        new PdfJobs({ fork, ...(how === 'too long' && { timeoutMs: 20 }) }),
      );
      const queue = queueFor(save);
      const [job] = queue.run('organize-pdf', {
        files: [input],
        links: [],
        values: { plan: planText('a') },
      });
      if (how === 'cancelled') {
        while (made.length === 0 || !made[0].dir) await tick();
        queue.cancel(job.id);
      }
      const done = await ended(queue, job.id);
      assert.equal(done.status, how === 'cancelled' ? 'cancelled' : 'failed');
      // It was answered only once the worker had ended.
      assert.equal(made[0].ended, true);
      assert.deepEqual(
        listed(save).filter((name) => name.startsWith(workFolderPrefix)),
        [],
      );
      assert.deepEqual(listed(save), []);
    });
  }

  test('a worker that won’t end is waited for only so long', async () => {
    const { fork } = late(true);
    const controller = new AbortController();
    const running = new PdfJobs({ fork, exitWaitMs: 20 }).run(
      { kind: 'unlock', input: '/files/a.pdf' },
      { dir: '/tmp/pdf-job', signal: controller.signal },
    );
    await tick();
    controller.abort();
    await assert.rejects(running, /Cancelled/);
  });

  test('two runs at once each get their own folder', async () => {
    const { save, input } = setup();
    setPdfJobs(
      writer(async () => {
        await tick();
      }),
    );
    const queue = queueFor(save);
    const runs = [0, 1].map(
      () =>
        queue.run('organize-pdf', {
          files: [input],
          links: [],
          values: { plan: planText('a', 'b') },
        })[0],
    );
    const done = await Promise.all(runs.map((job) => ended(queue, job.id)));
    assert.ok(done.every((job) => job.status === 'done'));
    assert.deepEqual(listed(save), ['Lease pages', 'Lease pages (2)']);
    for (const folder of listed(save)) {
      assert.deepEqual(listed(path.join(save, folder)), ['a.pdf', 'b.pdf']);
    }
  });

  test('undo moves only what was made', async () => {
    const { save, input } = setup();
    setPdfJobs(writer());
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('a', 'b') },
    });
    assert.equal((await ended(queue, job.id)).status, 'done');
    const made = queue.outputsOf(job.id);
    const folder = path.join(save, 'Lease pages');
    assert.deepEqual(made, [
      path.join(folder, 'a.pdf'),
      path.join(folder, 'b.pdf'),
    ]);
    // The folder made for them is remembered, for Undo to take once empty.
    assert.deepEqual(queue.foldersOf(job.id), [folder]);
    // The person adds a file of their own to the folder afterwards.
    writeFileSync(path.join(folder, 'notes.txt'), 'mine');
    const look = (file: string): Fingerprint | null => {
      try {
        const facts = lstatSync(file);
        return {
          size: facts.size,
          mtimeMs: facts.mtimeMs,
          ino: facts.ino,
          file: facts.isFile(),
        };
      } catch {
        return null;
      }
    };
    const recorded = new Map(made.map((file) => [file, look(file)]));
    const plan = undoPlan({
      made,
      recorded,
      now: new Map(made.map((file) => [file, look(file)])),
      originals: new Set([input]),
      others: new Set(),
    });
    assert.deepEqual(plan, { trash: made, left: [], theirs: [] });
    assert.ok(!plan.trash.includes(folder));
    assert.ok(!plan.trash.includes(input));
    assert.ok(statSync(input).isFile());
  });
});

/** The worker's own entry, as the app starts it, run under plain Node. */
const entry = path.resolve(__dirname, '../../../src/pdf/worker/index.ts');
const started: ChildProcess[] = [];
after(() => {
  for (const child of started) child.kill();
});

describe('with a real worker process', () => {
  test('two parts are saved in a folder named after the PDF', async () => {
    const { save, files } = setup();
    const input = path.join(files, 'Three.pdf');
    const bytes = await textPdf(3);
    writeFileSync(input, bytes);
    setPdfJobs(
      new PdfJobs({
        fork: () => {
          const child = fork(entry, ['job'], {
            execArgv: ['--import', 'tsx'],
            serialization: 'advanced',
            stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
          });
          started.push(child);
          return {
            postMessage: (message) => child.send(message as never),
            kill: () => child.kill(),
            on: child.on.bind(child) as WorkerHandle['on'],
          };
        },
      }),
    );
    const queue = queueFor(save);
    const [job] = queue.run('organize-pdf', {
      files: [input],
      links: [],
      values: { plan: planText('a', 'b') },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Three pages']);
    const made = path.join(save, 'Three pages');
    assert.deepEqual(listed(made), ['a.pdf', 'b.pdf']);
    // The person's own file is as it was.
    assert.deepEqual(readFileSync(input), Buffer.from(bytes));
  });
});
