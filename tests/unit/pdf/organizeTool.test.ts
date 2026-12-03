// Organize PDF from end to end: a Board changed as a person would change it,
// the run its page makes of it, and the file the queue saves through the
// real job worker, run in this process over the real engine. Documents and
// passwords are made up.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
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

import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../../src/pdf/pool';
import { TICKET_GONE, pdfSecrets } from '../../../src/pdf/secrets';
import { openPdf } from '../../../src/pdf/worker/engine';
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { localOwner } from '../../../shared/core/owner';
import {
  type Board,
  type BoardCommand,
  type BoardPage,
  apply,
  boardOf,
} from '../../../shared/pdf/board';
import type { PdfJob } from '../../../shared/pdf/jobs';
import {
  type ToolJob,
  onlyTickets,
  parseValues,
  summarizeOptions,
  withoutSecrets,
} from '../../../shared/tools';
import handler from '../../../tools/pdf/organize-pdf/handler';
import { options } from '../../../tools/pdf/organize-pdf/options';
import {
  CANT_SAVE,
  NOTHING_CHANGED,
  NO_PAGES,
  ONE_FILE,
  type OpenFile,
  TINT_COUNT,
  asOpened,
  filesUsed,
  nameFor,
  runOf,
  saveReason,
  tintsOf,
} from '../../../tools/pdf/organize-pdf/work';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'organize-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPdfJobs(null));

const LEASE = 'lease-id-0000000000';
const NOTES = 'notes-id-0000000000';

/** Every page of a file, as a Board starts with it. */
const pagesOf = (doc: string, count: number, key = doc): BoardPage[] =>
  Array.from({ length: count }, (_, page) => ({
    key: `${key}-${page}`,
    doc,
    page,
    turn: 0 as const,
    size: [595, 842] as [number, number],
  }));

const file = (key: string, id: string, pages: number): OpenFile => ({
  key,
  id,
  pages,
});

/** `board` after each command in turn. */
const changed = (board: Board, ...commands: BoardCommand[]) =>
  commands.reduce(apply, board);

describe('what the page makes of its Board', () => {
  const lease = file('a', LEASE, 4);
  const notes = file('b', NOTES, 2);

  test('a Board just as the file is has nothing to save', () => {
    const board = boardOf(pagesOf(LEASE, 4));
    assert.equal(asOpened(board.pages, [lease]), true);
    assert.equal(saveReason(board.pages, [lease]), NOTHING_CHANGED);
    // What is chosen isn't a change.
    const chosen = { ...board, selected: ['lease-id-0000000000-1'] };
    assert.equal(saveReason(chosen.pages, [lease]), NOTHING_CHANGED);
  });

  test('moving, turning, duplicating, a blank page or removing is', () => {
    const board = boardOf(pagesOf(LEASE, 4));
    const [first, second] = board.pages.map(({ key }) => key);
    const commands: BoardCommand[] = [
      { do: 'move', keys: [second], before: first },
      { do: 'turn', keys: [first], by: 90 },
      { do: 'duplicate', keys: [first] },
      { do: 'blank', before: second },
      { do: 'remove', keys: [first] },
    ];
    for (const command of commands) {
      const after = apply(board, command);
      assert.equal(asOpened(after.pages, [lease]), false, command.do);
      assert.equal(saveReason(after.pages, [lease]), '', command.do);
    }
    // Turned all the way round is as it was.
    const round = changed(
      board,
      { do: 'turn', keys: [first], by: 180 },
      { do: 'turn', keys: [first], by: 180 },
    );
    assert.equal(saveReason(round.pages, [lease]), NOTHING_CHANGED);
  });

  test('pages of two files are a change, even untouched', () => {
    const pages = [...pagesOf(LEASE, 4), ...pagesOf(NOTES, 2)];
    assert.equal(asOpened(pages, [lease, notes]), false);
    // With every page of the second file removed, it is the first again.
    assert.equal(asOpened(pagesOf(LEASE, 4), [lease, notes]), true);
    // Nor is a file's own pages a match for another file's count.
    assert.equal(asOpened(pagesOf(NOTES, 2), [lease]), false);
    assert.equal(asOpened([], [lease]), false);
  });

  test('a run reads only the files whose pages are on the Board', () => {
    const pages = [...pagesOf(NOTES, 2), ...pagesOf(LEASE, 1)];
    assert.deepEqual(
      filesUsed(pages, [lease, notes]).map(({ key }) => key),
      ['a', 'b'],
    );
    const run = runOf(pages, [lease, notes], '  Mine  ');
    assert.ok(run);
    assert.deepEqual(run.keys, ['a', 'b']);
    assert.equal(run.values.name, 'Mine');
    // Files by their place among those read, in the Desk's order.
    assert.deepEqual(JSON.parse(run.values.plan), {
      v: 1,
      parts: [
        {
          name: '',
          pages: [
            ['p', 1, 0, 0],
            ['p', 1, 1, 0],
            ['p', 0, 0, 0],
          ],
        },
      ],
    });
    assert.deepEqual(runOf(pagesOf(NOTES, 2), [lease, notes], '')?.keys, ['b']);
  });

  test('a Board that can’t be saved makes no run', () => {
    assert.equal(runOf([], [lease], ''), null);
    assert.equal(saveReason([], [lease]), NO_PAGES);
    // A page of a file no longer open.
    assert.equal(runOf(pagesOf(NOTES, 1), [lease], ''), null);
    assert.equal(CANT_SAVE.length > 0, true);
  });

  test('a blank page turned on its side swaps its sides', () => {
    const board = changed(boardOf(pagesOf(LEASE, 1)), {
      do: 'blank',
      before: null,
    });
    const blank = board.pages[1].key;
    const turned = apply(board, { do: 'turn', keys: [blank], by: 90 });
    const plan = JSON.parse(runOf(turned.pages, [lease], '')!.values.plan);
    assert.deepEqual(plan.parts[0].pages[1], ['b', 842, 595]);
  });

  test('names after the first file read, and tints only several', () => {
    assert.equal(nameFor('Lease.pdf'), 'Lease-organized');
    assert.equal(nameFor('Lease.PDF'), 'Lease-organized');
    assert.equal(nameFor(undefined), 'PDF-organized');
    assert.equal(tintsOf([lease]), undefined);
    const many = Array.from({ length: TINT_COUNT + 1 }, (_, i) =>
      file(`k${i}`, `id-${i}-000000000000000`, 1),
    );
    const tints = tintsOf(many);
    assert.ok(tints);
    assert.deepEqual(
      many.map(({ id }) => tints.get(id)),
      [0, 1, 2, 3, 4, 5, 0],
    );
  });

  test('its plan and password are never summed up or kept', () => {
    const values = parseValues(options, {
      plan: '{"v":1}',
      name: 'Mine',
      password: 'made-up password',
    });
    // A password typed by mistake never reaches a run.
    assert.equal(onlyTickets(options, values).password, '');
    assert.deepEqual(summarizeOptions(options, values), ['Mine']);
    assert.equal('password' in withoutSecrets(options, values), false);
  });
});

/** A worker whose code runs in this process, every message copied as it
 *  would be between processes. */
function inProcess(): WorkerHandle {
  const events = new EventEmitter();
  const take = serveJob((message) =>
    setImmediate(() => events.emit('message', structuredClone(message))),
  );
  return {
    postMessage: (message) => take(structuredClone(message)),
    kill: () => {
      setImmediate(() => events.emit('exit', 0));
      return true;
    },
    on: events.on.bind(events) as WorkerHandle['on'],
  };
}

/** The real job runner, in this process; the jobs run are kept. */
function useWorker() {
  const jobs: PdfJob[] = [];
  const runner = new PdfJobs({ fork: inProcess });
  setPdfJobs({
    run: (job, jobOptions) => {
      jobs.push(job);
      return runner.run(job, jobOptions);
    },
  });
  return jobs;
}

let places = 0;
/** Files saved in a folder of their own, and an empty folder to save in. */
function setup(files: Record<string, Uint8Array>) {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const paths = Object.entries(files).map(([name, bytes]) => {
    const input = path.join(at, name);
    writeFileSync(input, bytes);
    return input;
  });
  return { save, paths };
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

/** Runs the tool on `files` with `values`, saving in `save`. */
async function runTool(
  files: string[],
  save: string,
  values: Record<string, unknown>,
) {
  const queue = new ToolQueue({
    handlers: new Map([['organize-pdf', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const jobs = queue.run('organize-pdf', { files, links: [], values });
  assert.equal(jobs.length, 1, 'one run is one job, whatever the files');
  return ended(queue, jobs[0].id);
}

/** Each page's words and turn, and its size as seen, of a saved file. */
async function read(file: string, password = '') {
  const document = await openPdf(readFileSync(file));
  if (document.needsPassword()) {
    assert.ok(document.authenticatePassword(password));
  }
  const pdf = document.asPDF();
  assert.ok(pdf);
  return Array.from({ length: pdf.countPages() }, (_, i) => {
    const page = pdf.loadPage(i);
    const [x0, y0, x1, y1] = page.getBounds();
    return {
      words: page.toStructuredText('').asText().trim(),
      turn: pdf.findPage(i).getInheritable('Rotate').asNumber() || 0,
      size: [Math.round(x1 - x0), Math.round(y1 - y0)],
    };
  });
}

const hash = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/** What a saved page should say: its file's words, or none when blank. */
function expected(
  board: Board,
  words: Record<string, (page: number) => string>,
) {
  return board.pages.map((page) => ({
    words: page.doc === null ? '' : words[page.doc](page.page),
    turn: page.turn,
  }));
}

describe('saving through the queue', () => {
  test('reorder, turn, duplicate, blank and remove match the Board', async () => {
    const jobs = useWorker();
    const { save, paths } = setup({ 'Lease.pdf': await made.text(6) });
    const [input] = paths;
    const before = hash(input);
    const keys = pagesOf(LEASE, 6).map(({ key }) => key);
    const board = changed(
      boardOf(pagesOf(LEASE, 6)),
      // Pages 5 and 6 to the start.
      { do: 'move', keys: [keys[4], keys[5]], before: keys[0] },
      { do: 'turn', keys: [keys[1]], by: 90 },
      { do: 'turn', keys: [keys[2]], by: -90 },
      { do: 'duplicate', keys: [keys[0]] },
      { do: 'blank', before: keys[3] },
      { do: 'remove', keys: [keys[4 - 1]] },
    );
    const lease = file('a', LEASE, 6);
    const run = runOf(board.pages, [lease], '');
    assert.ok(run);
    const done = await runTool(paths, save, run.values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(save), ['Lease-organized.pdf']);
    const saved = await read(path.join(save, 'Lease-organized.pdf'));
    assert.deepEqual(
      saved.map(({ words, turn }) => ({ words, turn })),
      expected(board, { [LEASE]: (page) => made.pageWords(page + 1) }),
    );
    // Its blank page is the size the Board gave it: the shape of the page
    // before it as seen, here turned on its side.
    const blank = board.pages.findIndex((page) => page.doc === null);
    assert.deepEqual(saved[blank].size, board.pages[blank].size);
    assert.deepEqual(board.pages[blank].size, [842, 595]);
    // The job read the one file, and the original is as it was.
    assert.equal(jobs.length, 1);
    assert.equal(hash(input), before);
  });

  test('pages of two files are joined into one, named as typed', async () => {
    useWorker();
    const { save, paths } = setup({
      'Lease.pdf': await made.text(3),
      'Notes.pdf': await made.text(5),
    });
    const hashes = paths.map(hash);
    const lease = file('a', LEASE, 3);
    const notes = file('b', NOTES, 5);
    // The last two of Notes (pages 4 and 5) between Lease's first two.
    const pages = [
      ...pagesOf(LEASE, 1),
      ...pagesOf(NOTES, 5).slice(3),
      ...pagesOf(LEASE, 3).slice(1),
    ];
    const board = changed(boardOf(pages), {
      do: 'turn',
      keys: [pages[1].key],
      by: 180,
    });
    const run = runOf(board.pages, [lease, notes], '  Lease and notes ');
    assert.ok(run);
    const done = await runTool(paths, save, run.values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(save), ['Lease and notes.pdf']);
    const saved = await read(path.join(save, 'Lease and notes.pdf'));
    const words = (page: number) => made.pageWords(page + 1);
    assert.deepEqual(
      saved.map(({ words, turn }) => ({ words, turn })),
      expected(board, { [LEASE]: words, [NOTES]: words }),
    );
    assert.deepEqual(paths.map(hash), hashes);
  });

  test('a locked file opens with the password its ticket names', async () => {
    useWorker();
    const password = 'made-up, “quoted” é';
    const { save, paths } = setup({
      'Locked.pdf': await made.locked(password),
    });
    const [input] = paths;
    const count = (await read(input, password)).length;
    const board = changed(boardOf(pagesOf(LEASE, count)), {
      do: 'remove',
      keys: [`${LEASE}-0`],
    });
    const run = runOf(board.pages, [file('a', LEASE, count)], '');
    assert.ok(run);
    const secrets = pdfSecrets();
    const ticket = secrets.ticketForFiles(localOwner(7), [
      { path: input, password },
    ]);
    assert.ok(secrets.claim(localOwner(7), ticket));
    const done = await runTool(paths, save, {
      ...run.values,
      password: ticket,
    });
    assert.equal(done.status, 'done', done.error ?? '');
    // The password is in nothing the run kept.
    assert.ok(!JSON.stringify(done).includes(password));
    // Still locked, with the same password.
    const saved = await read(path.join(save, 'Locked-organized.pdf'), password);
    assert.equal(saved.length, count - 1);
    assert.deepEqual(
      saved.map(({ words }) => words),
      [made.pageWords(2)],
    );
    // The ticket was good once.
    const again = await runTool(paths, save, {
      ...run.values,
      password: ticket,
    });
    assert.equal(again.status, 'failed');
    assert.equal(again.error, TICKET_GONE);
  });

  test('a plan of two files, or of a file not given, is refused', async () => {
    useWorker();
    const { save, paths } = setup({ 'Lease.pdf': await made.text(2) });
    const two = JSON.stringify({
      v: 1,
      parts: [
        { name: 'a', pages: [['p', 0, 0, 0]] },
        { name: 'b', pages: [['p', 0, 1, 0]] },
      ],
    });
    const split = await runTool(paths, save, { plan: two, name: '' });
    assert.equal(split.status, 'failed');
    assert.equal(split.error, ONE_FILE);
    const other = JSON.stringify({
      v: 1,
      parts: [{ name: '', pages: [['p', 1, 0, 0]] }],
    });
    const foreign = await runTool(paths, save, { plan: other, name: '' });
    assert.equal(foreign.status, 'failed');
    // A page past the file's end.
    const past = JSON.stringify({
      v: 1,
      parts: [{ name: '', pages: [['p', 0, 9, 0]] }],
    });
    const beyond = await runTool(paths, save, { plan: past, name: '' });
    assert.equal(beyond.status, 'failed');
    assert.deepEqual(readdirSync(save), []);
  });
});
