// SPDX-License-Identifier: GPL-3.0-or-later
// Convert Spreadsheet as the core runs it: through the queue, with a worker
// for each job whose word is checked, results named after the file or its
// sheets, and nothing left behind when a job fails or is cancelled. The
// launcher offers it for spreadsheets alone.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import { type HeldFacts, checkLaunch } from '../../../shared/launcher/launch';
import { toolsForKinds } from '../../../shared/launcher/fileTools';
import { fileKindOf } from '../../../shared/fileKinds';
import { SHEET_WORDS } from '../../../shared/sheets/formats';
import type { ToolJob } from '../../../shared/tools';
import { catalog } from '../../../shared/tools/catalog';
import {
  checkFromWorker,
  checkToWorker,
  type SheetJob,
} from '../../../src/sheets/messages';
import {
  CONFUSED,
  CRASHED,
  SheetProcesses,
  TOO_LONG,
  type WorkerHandle,
  setSheetRunner,
  sheetFileNames,
} from '../../../src/sheets/run';
import { convertSheets, workbookOf } from '../../../src/sheets/work';
import { workFolderPrefix } from '../../../src/tools/output';
import { ToolQueue } from '../../../src/tools/queue';
import { bundledTools } from '../../../src/tools/registry';
import handler from '../../../tools/documents/convert-spreadsheet/handler';
import launch from '../../../tools/documents/convert-spreadsheet/launch';
import { options } from '../../../tools/documents/convert-spreadsheet/options';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'sheets-run-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setSheetRunner(null));

let places = 0;
/** A folder holding `name` with `bytes`, and an empty save folder. */
function setup(name: string, bytes: Buffer | string) {
  const at = path.join(root, `case-${places++}`);
  const files = path.join(at, 'files');
  const save = path.join(at, 'save');
  mkdirSync(files, { recursive: true });
  mkdirSync(save);
  const input = path.join(files, name);
  writeFileSync(input, bytes);
  return { files, save, input };
}

/** What is in a folder, sorted. */
const listed = (dir: string) => readdirSync(dir).sort();

/** Lets what is ready run. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** The work as the worker does it, in this process. */
const inProcess = { run: (job: SheetJob) => convertSheets(job) };

function queueFor(save: string) {
  return new ToolQueue({
    handlers: new Map([['convert-spreadsheet', handler]]),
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

async function runOn(input: string, save: string, format: string) {
  const queue = queueFor(save);
  const [job] = queue.run('convert-spreadsheet', {
    files: [input],
    links: [],
    values: { format },
  });
  return { queue, done: await ended(queue, job.id) };
}

const year = () =>
  workbookOf(
    [
      { name: 'January', rows: [['a', 1]] },
      { name: 'February', rows: [['b', 2]] },
    ],
    'Excel',
  );

describe('a run', () => {
  test('one sheet is one file, named after the workbook, with its note', async () => {
    setSheetRunner(inProcess);
    const { save, input } = setup(
      'Budget.xlsx',
      workbookOf([{ name: 'S', rows: [['x', 1]] }], 'Excel'),
    );
    const { done } = await runOn(input, save, 'CSV');
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Budget.csv']);
    assert.equal(done.note, SHEET_WORDS.valuesOnly);
    // Saved directly in the save folder: no folder of its own to tell of.
    assert.equal(done.folder, undefined);
  });

  test('several sheets as CSV are a file each, in a folder named after the workbook', async () => {
    setSheetRunner(inProcess);
    const { save, input } = setup('Year.xlsx', year());
    const { done } = await runOn(input, save, 'CSV');
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Year']);
    assert.deepEqual(listed(path.join(save, 'Year')), [
      'February.csv',
      'January.csv',
    ]);
    assert.equal(done.outputs.length, 2);
    assert.match(
      readFileSync(path.join(save, 'Year', 'January.csv'), 'utf8'),
      /a,1/,
    );
  });

  test('several sheets: the job says which folder they went in, as named on disk', async () => {
    setSheetRunner(inProcess);
    const { save, input } = setup('Year.xlsx', year());
    const first = await runOn(input, save, 'CSV');
    assert.equal(first.done.folder, 'Year');
    // A second run can't have the same folder, and says the one it made.
    const second = await runOn(input, save, 'CSV');
    assert.equal(second.done.status, 'done', second.done.error ?? '');
    assert.deepEqual(listed(save), ['Year', 'Year (2)']);
    assert.equal(second.done.folder, 'Year (2)');
    assert.deepEqual(second.done.outputs.sort(), [
      'February.csv',
      'January.csv',
    ]);
  });

  test('several sheets into a workbook stay one file', async () => {
    setSheetRunner(inProcess);
    const { save, input } = setup('Year.xlsx', year());
    const { done } = await runOn(input, save, 'OpenDocument');
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Year.ods']);
    assert.equal(done.folder, undefined);
  });

  test('CSV to Excel, and the person’s file is as it was', async () => {
    setSheetRunner(inProcess);
    const { save, input } = setup('List.csv', 'a,b\n1,2024-03-01\n');
    const { done } = await runOn(input, save, 'Excel');
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['List.xlsx']);
    assert.equal(done.note ?? null, null);
    assert.equal(readFileSync(input, 'utf8'), 'a,b\n1,2024-03-01\n');
  });

  test('a damaged file fails in words, and leaves nothing behind', async () => {
    setSheetRunner(inProcess);
    const { save, input } = setup('Cut.xlsx', year().subarray(0, 300));
    const { done } = await runOn(input, save, 'CSV');
    assert.equal(done.status, 'failed');
    assert.equal(done.error, SHEET_WORDS.damaged);
    assert.deepEqual(listed(save), []);
  });

  test('a format it doesn’t make is refused before any work', async () => {
    let ran = false;
    setSheetRunner({
      run: async () => {
        ran = true;
        throw new Error('ran');
      },
    });
    const context = {
      input: '/a/List.csv',
      values: { format: 'Numbers' },
    } as unknown as Parameters<typeof handler.run>[0];
    await assert.rejects(handler.run(context), {
      message: SHEET_WORDS.unknownFormat,
    });
    assert.equal(ran, false);
  });

  test('a file the worker names outside its folder is never taken', async () => {
    const { save, input, files } = setup('List.csv', 'a\n');
    const outside = path.join(files, 'mine.csv');
    writeFileSync(outside, 'keep');
    setSheetRunner({
      run: async () => ({
        files: [{ file: outside, sheet: null }],
        note: null,
      }),
    });
    const { done } = await runOn(input, save, 'JSON');
    assert.equal(done.status, 'failed');
    assert.deepEqual(listed(save), []);
    assert.equal(readFileSync(outside, 'utf8'), 'keep');
  });

  test('a cancelled run leaves nothing behind', async () => {
    const { save, input } = setup('List.csv', 'a\n');
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    setSheetRunner({
      run: (_job, { signal }) =>
        new Promise((_, reject) => {
          started();
          signal.addEventListener('abort', () =>
            reject(new Error('Cancelled')),
          );
        }),
    });
    const queue = queueFor(save);
    const [job] = queue.run('convert-spreadsheet', {
      files: [input],
      links: [],
      values: { format: 'JSON' },
    });
    await begun;
    queue.cancel(job.id);
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'cancelled');
    assert.deepEqual(
      listed(save).filter((name) => name.startsWith(workFolderPrefix)),
      [],
    );
    assert.deepEqual(listed(save), []);
  });

  test('sheets are named as a Mac’s disk takes them, once each', () => {
    assert.deepEqual(sheetFileNames(['Q1/Q2', 'a', 'A', null, '  ']), [
      'Q1-Q2',
      'a',
      'A 2',
      'Sheet 4',
      'Sheet 5',
    ]);
  });
});

/** A worker started under plain Node, as the app starts it. */
const entry = path.resolve('src/sheets/worker.ts');
function realWorker(started: { kill: () => void }[] = []) {
  return () => {
    const child = fork(entry, [], {
      execArgv: ['--import', 'tsx'],
      serialization: 'advanced',
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    started.push(child);
    return {
      postMessage: (message: unknown) => child.send(message as never),
      kill: () => child.kill(),
      on: child.on.bind(child) as WorkerHandle['on'],
    };
  };
}

describe('the worker', () => {
  test('converts in a process of its own, and is ended after', async () => {
    const started: { kill: () => void; exitCode?: number | null }[] = [];
    setSheetRunner(new SheetProcesses({ fork: realWorker(started) }));
    const { save, input } = setup('Year.xlsx', year());
    const { done } = await runOn(input, save, 'JSON');
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(path.join(save, 'Year')), [
      'February.json',
      'January.json',
    ]);
    assert.equal(started.length, 1);
  });

  test('its own words reach the person; a job it can’t check is refused', async () => {
    const runner = new SheetProcesses({ fork: realWorker() });
    const dir = mkdtempSync(path.join(root, 'out-'));
    const { input } = setup('Bad.json', '{"a": 1}');
    await assert.rejects(
      runner.run(
        { input, dir, to: 'CSV' },
        { signal: new AbortController().signal },
      ),
      { message: SHEET_WORDS.badJson },
    );
    await assert.rejects(
      runner.run(
        { input: 'relative.csv', dir, to: 'CSV' },
        { signal: new AbortController().signal },
      ),
      { message: /couldn’t be converted/ },
    );
  });

  /** A worker that does as `act` says with what it is sent. */
  function fake(
    act: (message: { id: string; job: SheetJob }, worker: Fake) => void,
  ) {
    const made: Fake[] = [];
    return {
      made,
      fork: (): WorkerHandle => {
        const worker = new Fake(act);
        made.push(worker);
        return worker;
      },
    };
  }
  class Fake implements WorkerHandle {
    killed = 0;
    listeners: {
      message: ((m: unknown) => void)[];
      exit: ((c: number) => void)[];
    } = {
      message: [],
      exit: [],
    };
    constructor(
      private act: (
        message: { id: string; job: SheetJob },
        worker: Fake,
      ) => void,
    ) {}
    postMessage(message: unknown) {
      queueMicrotask(() =>
        this.act(message as { id: string; job: SheetJob }, this),
      );
    }
    kill() {
      this.killed += 1;
      // Electron's process reports its end a moment later.
      queueMicrotask(() => this.exit());
      return true;
    }
    on = ((event: 'message' | 'exit', listener: (value: never) => void) => {
      this.listeners[event].push(listener as never);
    }) as WorkerHandle['on'];
    say(message: unknown) {
      for (const take of this.listeners.message) take(message);
    }
    exit() {
      for (const take of this.listeners.exit) take(1);
    }
  }
  const job: SheetJob = { input: '/a/b.csv', dir: '/a/work', to: 'CSV' };
  const signal = () => new AbortController().signal;

  test('one that ends without answering fails its job, in words', async () => {
    const { fork: start, made } = fake((_, worker) => worker.exit());
    await assert.rejects(
      new SheetProcesses({ fork: start }).run(job, { signal: signal() }),
      {
        message: CRASHED,
      },
    );
    // Already gone, it isn't stopped again.
    assert.equal(made[0].killed, 0);
  });

  test('an answer for another job, or a file outside its folder, is refused', async () => {
    for (const answer of [
      (id: string) => ({
        type: 'done',
        id: `${id}x`,
        result: { files: [], note: null },
      }),
      (id: string) => ({
        type: 'done',
        id,
        result: {
          files: [{ file: '/a/elsewhere/x.csv', sheet: null }],
          note: null,
        },
      }),
      (id: string) => ({
        type: 'done',
        id,
        result: {
          files: [{ file: '/a/work/../x.csv', sheet: null }],
          note: null,
        },
      }),
    ]) {
      const { fork: start, made } = fake((message, worker) =>
        worker.say(answer(message.id)),
      );
      await assert.rejects(
        new SheetProcesses({ fork: start }).run(job, { signal: signal() }),
        {
          message: CONFUSED,
        },
      );
      assert.equal(made[0].killed, 1);
    }
  });

  test('one that takes too long is stopped', async () => {
    const { fork: start, made } = fake(() => {});
    await assert.rejects(
      new SheetProcesses({ fork: start, timeoutMs: 20 }).run(job, {
        signal: signal(),
      }),
      { message: TOO_LONG },
    );
    assert.equal(made[0].killed, 1);
  });

  test('cancelling a job stops its worker', async () => {
    const { fork: start, made } = fake(() => {});
    const controller = new AbortController();
    const running = new SheetProcesses({ fork: start }).run(job, {
      signal: controller.signal,
    });
    controller.abort();
    await assert.rejects(running, { message: 'Cancelled' });
    assert.equal(made[0].killed, 1);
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
          seen.dir = (message as { job: SheetJob }).job.dir;
        },
        kill: () => {
          if (never) return true;
          setTimeout(() => {
            writeFileSync(path.join(seen.dir, 'sheet-1.csv'), 'half');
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

  /** The job's work folders left in `save`. */
  const workLeft = (save: string) =>
    listed(save).filter((name) => name.startsWith(workFolderPrefix));

  for (const how of ['cancelled', 'too long'] as const) {
    test(`${how}, its worker is waited for, and no work folder is left`, async () => {
      const { made, fork: start } = late();
      setSheetRunner(
        new SheetProcesses({
          fork: start,
          ...(how === 'too long' && { timeoutMs: 20 }),
        }),
      );
      const { save, input } = setup('Budget.csv', 'a,1\n');
      const queue = queueFor(save);
      const [job] = queue.run('convert-spreadsheet', {
        files: [input],
        links: [],
        values: { format: 'Excel' },
      });
      if (how === 'cancelled') {
        while (made.length === 0 || !made[0].dir) await tick();
        queue.cancel(job.id);
      }
      const done = await ended(queue, job.id);
      assert.equal(done.status, how === 'cancelled' ? 'cancelled' : 'failed');
      // It was answered only once the worker had ended.
      assert.equal(made[0].ended, true);
      assert.deepEqual(workLeft(save), []);
      assert.deepEqual(listed(save), []);
    });
  }

  test('one that won’t end is waited for only so long', async () => {
    const { fork: start } = late(true);
    const controller = new AbortController();
    const running = new SheetProcesses({ fork: start, exitWaitMs: 20 }).run(
      job,
      { signal: controller.signal },
    );
    controller.abort();
    await assert.rejects(running, { message: 'Cancelled' });
  });

  test('what each side is told is checked', () => {
    assert.ok(checkToWorker({ type: 'run', id: 'x', job }));
    for (const bad of [
      { ...job, input: 'b.csv' },
      { ...job, dir: '/a/../etc' },
      { ...job, input: '/a/b\0.csv' },
      { ...job, to: 'Numbers' },
    ]) {
      assert.equal(checkToWorker({ type: 'run', id: 'x', job: bad }), null);
    }
    assert.equal(checkToWorker({ type: 'run', id: '../x', job }), null);
    assert.ok(
      checkFromWorker(
        {
          type: 'done',
          id: 'x',
          result: {
            files: [{ file: '/a/work/s.csv', sheet: 'S' }],
            note: null,
          },
        },
        'x',
        '/a/work',
      ),
    );
    assert.equal(
      checkFromWorker(
        { type: 'done', id: 'x', result: { files: [], note: null } },
        'x',
        '/a/work',
      ),
      null,
    );
    assert.equal(
      checkFromWorker(
        { type: 'failed', id: 'x', message: 'y'.repeat(2000) },
        'x',
        '/a/work',
      ),
      null,
    );
  });
});

describe('the launcher', () => {
  const tools = [...bundledTools().accepts.values()];
  const offered = (name: string) =>
    toolsForKinds([fileKindOf(name)], tools, [], {}, 0, [name]).some(
      ({ id }) => id === 'convert-spreadsheet',
    );

  test('offers it for spreadsheets and JSON, and for nothing else', () => {
    for (const name of [
      'a.xlsx',
      'a.XLSM',
      'a.xls',
      'a.ods',
      'a.csv',
      'a.tsv',
      'a.json',
    ]) {
      assert.ok(offered(name), name);
    }
    for (const name of ['a.docx', 'a.txt', 'a.mp4', 'a.pdf', 'a.zip', 'a']) {
      assert.ok(!offered(name), name);
    }
  });

  test('has a row for each format, found by each common pair', () => {
    assert.deepEqual(checkLaunch(options, launch), []);
    const titles = launch.choices!.map(({ title }) => title);
    assert.deepEqual(titles.slice(0, 3), [
      'Convert to CSV',
      'Convert to Excel',
      'Convert to JSON',
    ]);
    assert.equal(titles.length, 6);
    const foundBy = (words: string) =>
      launch
        .choices!.filter((choice) => choice.words?.includes(words))
        .map(({ title }) => title);
    assert.deepEqual(foundBy('excel to csv'), ['Convert to CSV']);
    assert.deepEqual(foundBy('csv to excel'), ['Convert to Excel']);
    assert.deepEqual(foundBy('excel to json'), ['Convert to JSON']);
    assert.deepEqual(foundBy('json to excel'), ['Convert to Excel']);
    assert.deepEqual(foundBy('csv to json'), ['Convert to JSON']);
    assert.deepEqual(foundBy('json to csv'), ['Convert to CSV']);
  });

  test('doesn’t offer to convert a file to its own format', () => {
    const facts = (ext: string) => ({ ext }) as HeldFacts;
    const pointless = (id: string, ext: string) =>
      launch.choices!.find((choice) => choice.id === id)!.pointless!(
        facts(ext),
      );
    assert.equal(pointless('csv', 'csv'), 'Already CSV');
    assert.equal(pointless('excel', 'xlsx'), 'Already Excel');
    assert.equal(pointless('excel', 'xlsm'), null);
    assert.equal(pointless('excel', 'xls'), null);
    assert.equal(pointless('json', 'csv'), null);
  });

  test('the search words find the tool itself', () => {
    const entry = catalog.find(
      ({ manifest }) => manifest.id === 'convert-spreadsheet',
    );
    assert.equal(entry?.group, 'documents');
    for (const words of [
      'excel to csv',
      'csv to excel',
      'excel to json',
      'json to excel',
    ]) {
      assert.ok(entry?.manifest.keywords?.includes(words), words);
    }
  });

  test('is drawn as a sheet', () => {
    const entry = catalog.find(
      ({ manifest }) => manifest.id === 'convert-spreadsheet',
    );
    assert.equal(entry?.manifest.icon, 'Sheet');
  });
});
