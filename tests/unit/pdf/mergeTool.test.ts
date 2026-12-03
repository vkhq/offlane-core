// Merge PDFs from end to end: what its page makes of the files, their
// ranges and their order, and the file the queue saves through the real
// job worker, run in this process over the real engine. Documents and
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
import { type EngineDocument, openPdf } from '../../../src/pdf/worker/engine';
import { SIGNATURES_LEFT } from '../../../src/pdf/worker/joinFields';
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { localOwner } from '../../../shared/core/owner';
import { MAX_PLAN_PAGES } from '../../../shared/pdf/plan';
import {
  type ToolJob,
  onlyTickets,
  parseValues,
  summarizeOptions,
  withoutSecrets,
} from '../../../shared/tools';
import handler from '../../../tools/pdf/merge-pdfs/handler';
import { options } from '../../../tools/pdf/merge-pdfs/options';
import type { BoardPage } from '../../../shared/pdf/board';
import {
  CANT_SAVE,
  NO_PAGES,
  NO_PAGES_LEFT,
  ONE_FILE,
  ONE_FILE_LEFT,
  ONE_ONLY,
  TOO_MANY_PAGES,
  type MergeFile,
  boardBytes,
  boardPagesOf,
  boardReason,
  boardRunOf,
  canSortByDate,
  filesOfBoard,
  filesOnBoard,
  keptOf,
  orderWith,
  tintsOf,
  chosenPages,
  estimateBytes,
  keepRange,
  mergeLabel,
  mergeReason,
  moveFile,
  nameFor,
  nudgeFile,
  pageCount,
  planFor,
  rangesFor,
  runOf,
  sortFiles,
} from '../../../tools/pdf/merge-pdfs/work';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'merge-pdfs-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPdfJobs(null));

/** An open file of `count` pages, A4 upright unless told, numbered unless
 *  given labels. */
function file(
  key: string,
  count: number,
  {
    bytes = 1_000,
    labels,
    size = [595, 842],
  }: { bytes?: number; labels?: string[]; size?: [number, number] } = {},
): MergeFile {
  return {
    key,
    id: `${key}-id-00000000000000`,
    name: `${key}.pdf`,
    bytes,
    pages: Array.from({ length: count }, (_, page) => ({
      width: size[0],
      height: size[1],
      label: labels?.[page] ?? String(page + 1),
    })),
  };
}

const pagesOf = (plan: string) =>
  (JSON.parse(plan) as { parts: { pages: unknown[] }[] }).parts[0].pages;

describe('the pages each file gives', () => {
  test('every page when nothing is typed, else those typed, in that order', () => {
    const lease = file('Lease', 5);
    assert.deepEqual(chosenPages('', lease), {
      ok: true,
      pages: [0, 1, 2, 3, 4],
    });
    assert.deepEqual(chosenPages('  ', lease), {
      ok: true,
      pages: [0, 1, 2, 3, 4],
    });
    assert.deepEqual(chosenPages('3, 1', lease), { ok: true, pages: [2, 0] });
    assert.deepEqual(chosenPages('4-', lease), { ok: true, pages: [3, 4] });
    assert.deepEqual(chosenPages('last', lease), { ok: true, pages: [4] });
  });

  test('a file’s own labels are read first, and #n is always the nth page', () => {
    const book = file('Book', 4, { labels: made.labels });
    assert.deepEqual(chosenPages('1', book), { ok: true, pages: [2] });
    assert.deepEqual(chosenPages('i-ii', book), { ok: true, pages: [0, 1] });
    assert.deepEqual(chosenPages('#1', book), { ok: true, pages: [0] });
  });

  test('a range that can’t be read, or names none, says why', () => {
    const lease = file('Lease', 3);
    for (const text of ['x', '9', '0', '2-x']) {
      const chosen = chosenPages(text, lease);
      assert.equal(chosen.ok, false, text);
      if (!chosen.ok) assert.ok(chosen.message.length > 0, text);
    }
    assert.deepEqual(chosenPages(',', lease), { ok: false, message: NO_PAGES });
    assert.deepEqual(chosenPages('', file('Empty', 0)), {
      ok: false,
      message: NO_PAGES,
    });
  });
});

describe('what the page makes of its files', () => {
  const a = file('A', 3, { bytes: 3_000 });
  const b = file('B', 2, { bytes: 1_000, size: [842, 595] });
  const c = file('C', 1, { bytes: 500 });

  test('the plan is each file’s pages in turn, as its range says', () => {
    const plan = planFor([a, b], ['3, 1', '']);
    assert.ok(plan);
    assert.deepEqual(plan.parts[0].pages, [
      ['p', 0, 2, 0],
      ['p', 0, 0, 0],
      ['p', 1, 0, 0],
      ['p', 1, 1, 0],
    ]);
    assert.equal(pageCount([a, b], ['3, 1', '']), 4);
    // A range that can't be read makes none.
    assert.equal(planFor([a, b], ['x', '']), null);
  });

  test('starting each file on an odd page puts a blank page in, after the file before', () => {
    // A ends on page 3: a blank page the size of its last page follows, so
    // B starts on page 5. B ends on page 6, so C follows at once. Nothing
    // follows the last file.
    const plan = planFor([a, b, c], ['', '', ''], true);
    assert.ok(plan);
    assert.deepEqual(plan.parts[0].pages, [
      ['p', 0, 0, 0],
      ['p', 0, 1, 0],
      ['p', 0, 2, 0],
      ['b', 595, 842],
      ['p', 1, 0, 0],
      ['p', 1, 1, 0],
      ['p', 2, 0, 0],
    ]);
    assert.equal(pageCount([a, b, c], ['', '', ''], true), 7);
    // The blank page is the shape of the last page the file gives.
    const sideways = planFor([b, a], ['1', ''], true);
    assert.deepEqual(sideways?.parts[0].pages[1], ['b', 842, 595]);
    // Without it, none.
    assert.equal(pageCount([a, b, c], ['', '', '']), 6);
  });

  test('about how big: each file’s size in the share of its pages chosen', () => {
    assert.equal(estimateBytes([a, b], ['', '']), 4_000);
    assert.equal(estimateBytes([a, b], ['1', '']), 2_000);
    // A range that can't be read counts the whole file until it is fixed.
    assert.equal(estimateBytes([a, b], ['x', '1']), 3_500);
  });

  test('the main button says why it can’t be pressed', () => {
    assert.equal(mergeReason([a], ['']), ONE_ONLY);
    assert.equal(mergeReason([], []), ONE_ONLY);
    assert.equal(mergeReason([a, b], ['', '9']), 'Check the pages of B.pdf.');
    assert.equal(mergeReason([a, b], ['', '']), '');
    const big = file('Big', MAX_PLAN_PAGES / 2 + 1);
    assert.equal(mergeReason([big, big], ['', '']), TOO_MANY_PAGES);
    assert.equal(runOf([big, big], ['', '']), null);
    assert.equal(mergeLabel(3), 'Merge 3 PDFs');
    assert.equal(mergeLabel(1), 'Merge');
    assert.ok(CANT_SAVE.length > 0);
  });

  test('a run reads every file, in order, with the panel’s choices', () => {
    const run = runOf([b, a], ['', '2'], {
      name: '  Both  ',
      perFile: false,
    });
    assert.ok(run);
    assert.deepEqual(run.keys, ['B', 'A']);
    assert.equal(run.values.name, 'Both');
    assert.equal(run.values.perFile, false);
    assert.deepEqual(pagesOf(run.values.plan), [
      ['p', 0, 0, 0],
      ['p', 0, 1, 0],
      ['p', 1, 1, 0],
    ]);
    assert.equal(runOf([a], ['']), null);
    assert.equal(runOf([a, b], ['', '0']), null);
  });

  test('names after the first file', () => {
    assert.equal(nameFor('Lease.pdf'), 'Lease-merged');
    assert.equal(nameFor('Lease.PDF'), 'Lease-merged');
    assert.equal(nameFor(undefined), 'PDF-merged');
  });

  test('its plan and password are never summed up or kept', () => {
    const values = parseValues(options, {
      plan: '{"v":1}',
      name: 'Mine',
      perFile: true,
      password: 'made-up password',
    });
    // A password typed by mistake never reaches a run.
    assert.equal(onlyTickets(options, values).password, '');
    const summary = summarizeOptions(options, values).join(' ');
    assert.ok(!summary.includes('"v"'), summary);
    assert.ok(!summary.includes('made-up'), summary);
    assert.equal('password' in withoutSecrets(options, values), false);
  });
});

describe('each file’s range, kept with the tab', () => {
  const lease = { name: 'Lease.pdf', size: 10 };
  const notes = { name: 'Notes.pdf', size: 20 };

  test('follows its file when files move, go, or come back from History', () => {
    let kept = keepRange([lease, notes], [], 1, '2-3');
    kept = keepRange([lease, notes], kept, 0, '1');
    assert.deepEqual(rangesFor([lease, notes], kept), ['1', '2-3']);
    // Moved.
    assert.deepEqual(rangesFor([notes, lease], kept), ['2-3', '1']);
    // One taken out: the other keeps its own.
    assert.deepEqual(rangesFor([notes], kept), ['2-3']);
    // A new file has none.
    assert.deepEqual(rangesFor([{ name: 'New.pdf', size: 1 }, lease], kept), [
      '',
      '1',
    ]);
  });

  test('the same file twice has a range each, and empty ones aren’t kept', () => {
    let kept = keepRange([lease, lease], [], 0, '1');
    kept = keepRange([lease, lease], kept, 1, '2');
    assert.deepEqual(rangesFor([lease, lease], kept), ['1', '2']);
    kept = keepRange([lease, lease], kept, 0, '');
    assert.deepEqual(kept, [{ name: 'Lease.pdf', size: 10, text: '2' }]);
    // A file of the same name but another size is another file.
    assert.deepEqual(rangesFor([{ name: 'Lease.pdf', size: 11 }], kept), ['']);
  });

  test('what comes back from History that isn’t a range is passed over', () => {
    const junk = [
      null,
      7,
      'x',
      { name: 'Lease.pdf', size: 10 },
      { name: 'Lease.pdf', size: 10, text: 5 },
    ];
    assert.deepEqual(rangesFor([lease], junk), ['']);
    assert.deepEqual(rangesFor([lease], 'not a list' as unknown as []), ['']);
    assert.deepEqual(keepRange([lease], junk, 0, '2'), [
      { name: 'Lease.pdf', size: 10, text: '2' },
    ]);
  });

  test('what is kept is bounded, and a place that isn’t there changes nothing', () => {
    const long = keepRange([lease], [], 0, '1,'.repeat(5_000));
    assert.ok(long[0].text.length <= 4_000);
    assert.deepEqual(keepRange([lease], [], 3, '1'), []);
  });
});

describe('the order of the files', () => {
  const order = ['a', 'b', 'c', 'd'];

  test('a file moves to before another, or to the end', () => {
    assert.deepEqual(moveFile(order, 'd', 'a'), ['d', 'a', 'b', 'c']);
    assert.deepEqual(moveFile(order, 'a', 'c'), ['b', 'a', 'c', 'd']);
    assert.deepEqual(moveFile(order, 'a', null), ['b', 'c', 'd', 'a']);
    // Where it is already, or to before a file that isn't there, is no move.
    assert.equal(moveFile(order, 'b', 'c'), order);
    assert.equal(moveFile(order, 'b', 'b'), order);
    assert.equal(moveFile(order, 'd', null), order);
    assert.equal(moveFile(order, 'x', 'a'), order);
    assert.equal(moveFile(order, 'a', 'x'), order);
  });

  test('by the keys, a place back or on, or to either end', () => {
    assert.deepEqual(nudgeFile(order, 'b', 'back'), ['b', 'a', 'c', 'd']);
    assert.deepEqual(nudgeFile(order, 'b', 'on'), ['a', 'c', 'b', 'd']);
    assert.deepEqual(nudgeFile(order, 'c', 'on'), ['a', 'b', 'd', 'c']);
    assert.deepEqual(nudgeFile(order, 'c', 'start'), ['c', 'a', 'b', 'd']);
    assert.deepEqual(nudgeFile(order, 'b', 'end'), ['a', 'c', 'd', 'b']);
    // At the end already, it goes no further.
    assert.equal(nudgeFile(order, 'a', 'back'), order);
    assert.equal(nudgeFile(order, 'd', 'on'), order);
    assert.equal(nudgeFile(order, 'a', 'start'), order);
    assert.equal(nudgeFile(order, 'd', 'end'), order);
  });

  test('sorted by name as Finder sorts, and again the other way', () => {
    const files = [
      { key: '10', name: 'Scan 10.pdf' },
      { key: '2', name: 'Scan 2.pdf' },
      { key: 'b', name: 'b.pdf' },
      { key: 'A', name: 'A.pdf' },
    ];
    const sorted = sortFiles(files, 'name');
    assert.deepEqual(sorted, ['A', 'b', '2', '10']);
    const again = sortFiles(
      sorted.map((key) => files.find((each) => each.key === key)!),
      'name',
    );
    assert.deepEqual(again, ['10', '2', 'b', 'A']);
  });

  test('sorted by date, oldest first; those without one keep their place after', () => {
    const files = [
      { key: 'new', name: 'New.pdf', date: 300 },
      { key: 'kept', name: 'Kept.pdf' },
      { key: 'old', name: 'Old.pdf', date: 100 },
      { key: 'mid', name: 'Mid.pdf', date: 200 },
    ];
    assert.deepEqual(sortFiles(files, 'date'), ['old', 'mid', 'new', 'kept']);
    assert.equal(canSortByDate(files), true);
    assert.equal(canSortByDate(files.slice(0, 2)), false);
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

/** The real job runner, in this process. */
function useWorker() {
  const runner = new PdfJobs({ fork: inProcess });
  setPdfJobs({ run: (job, jobOptions) => runner.run(job, jobOptions) });
}

let places = 0;
/** Files saved in a folder of their own, and an empty folder to save in. */
function setup(files: [string, Uint8Array][]) {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const paths = files.map(([name, bytes]) => {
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
    handlers: new Map([['merge-pdfs', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const jobs = queue.run('merge-pdfs', { files, links: [], values });
  assert.equal(jobs.length, 1, 'one run is one job, whatever the files');
  return ended(queue, jobs[0].id);
}

type PDFDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;
type PDFPage = Extract<
  ReturnType<EngineDocument['loadPage']>,
  { getWidgets: unknown }
>;
type Outline = ReturnType<PDFDocument['loadOutline']>;

/** A saved file, opened. */
async function opened(file: string, password = ''): Promise<PDFDocument> {
  const document = await openPdf(readFileSync(file));
  if (document.needsPassword()) {
    assert.ok(document.authenticatePassword(password));
  }
  const pdf = document.asPDF();
  assert.ok(pdf);
  return pdf;
}

const textOf = (pdf: PDFDocument, index: number) =>
  pdf.loadPage(index).toStructuredText('').asText().trim();

const textsOf = (pdf: PDFDocument) =>
  Array.from({ length: pdf.countPages() }, (_, i) => textOf(pdf, i));

/** Each bookmark's title, the text of the page it goes to, and those under
 *  it. */
interface Seen {
  title: string;
  page: string;
  down: Seen[];
}
function marksOf(pdf: PDFDocument): Seen[] {
  const walk = (items: Outline): Seen[] =>
    (items ?? []).map((item) => ({
      title: item.title ?? '',
      page: item.page === undefined ? '' : textOf(pdf, item.page),
      down: walk(item.down ?? null),
    }));
  return walk(pdf.loadOutline());
}

const hash = (file: string) =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/** Every page of each of `counts` files, as the page's run gives them. */
const every = (...counts: number[]) =>
  counts.map((count, i) => file(`f${i}`, count));

describe('merging through the queue', () => {
  test('three files with links, bookmarks and a form keep all three', async () => {
    useWorker();
    const { save, paths } = setup([
      ['Outline.pdf', await made.withOutline()],
      ['Links.pdf', await made.withLinks()],
      ['Form.pdf', await made.withForm('A')],
    ]);
    const hashes = paths.map(hash);
    const run = runOf(every(4, 3, 1), ['', '', '']);
    assert.ok(run);
    const done = await runTool(paths, save, run.values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(save), ['Outline-merged.pdf']);
    const pdf = await opened(path.join(save, 'Outline-merged.pdf'));
    const words = (k: number) => made.pageWords(k);
    assert.deepEqual(textsOf(pdf).slice(0, 7), [
      words(1),
      words(2),
      words(3),
      words(4),
      words(1),
      words(2),
      words(3),
    ]);
    assert.equal(pdf.countPages(), 8);

    // Links: the one to its file's third page goes to that page's new
    // place; those to the web and to email are as they were.
    const links = (pdf.loadPage(4) as PDFPage).getLinks();
    const inside = links.filter((link) => !link.isExternal());
    assert.equal(inside.length, 1);
    assert.equal(pdf.resolveLink(inside[0]), 6);
    const uris = links.map((link) => link.getURI());
    assert.ok(uris.includes(made.links.web));
    assert.ok(uris.includes(made.links.mail));

    // Bookmarks: one for each file, named after it, its own under it.
    const marks = marksOf(pdf);
    assert.deepEqual(
      marks.map(({ title, page }) => [title, page]),
      [
        ['Outline', words(1)],
        ['Links', words(1)],
        ['Form', textOf(pdf, 7)],
      ],
    );
    const strip = (list: made.Mark[]): Seen[] =>
      list.map((mark) => ({
        title: mark.title,
        page: words(mark.page + 1),
        down: strip(mark.down ?? []),
      }));
    assert.deepEqual(marks[0].down, strip(made.outline));

    // The form: every field, filled in as it was.
    const fields = (pdf.loadPage(7) as PDFPage)
      .getWidgets()
      .map((widget) => [widget.getName(), widget.getValue()]);
    const names = made.formFields('A');
    assert.deepEqual(fields, [
      [names.text, 'Typed before'],
      [names.tick, 'Yes'],
      [names.choice, made.formChosen],
      [names.signature, ''],
    ]);

    // The files given are as they were.
    assert.deepEqual(paths.map(hash), hashes);
  });

  test('what couldn’t be kept is said in the job’s note, as the strip shows it', async () => {
    useWorker();
    const { save, paths } = setup([
      ['Plain.pdf', await made.text(1)],
      ['Signed.pdf', await made.signedLooking()],
    ]);
    const run = runOf(every(1, 1), ['', '']);
    assert.ok(run);
    const done = await runTool(paths, save, run.values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal(done.note, SIGNATURES_LEFT);
  });

  test('ranges, an odd start and no bookmark of each file’s own', async () => {
    useWorker();
    const { save, paths } = setup([
      ['First.pdf', await made.text(4)],
      ['Second.pdf', await made.withOutline()],
    ]);
    const run = runOf(every(4, 4), ['3, 1, 4', '2-'], {
      name: 'Both',
      perFile: false,
      oddStart: true,
    });
    assert.ok(run);
    const done = await runTool(paths, save, run.values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(save), ['Both.pdf']);
    const pdf = await opened(path.join(save, 'Both.pdf'));
    const words = (k: number) => made.pageWords(k);
    assert.deepEqual(textsOf(pdf), [
      words(3),
      words(1),
      words(4),
      // The second file starts on page 5.
      '',
      words(2),
      words(3),
      words(4),
    ]);
    // Only the second file's own bookmarks to pages that came along, with
    // no bookmark named after either file.
    const titles = (list: Seen[]): string[] =>
      list.flatMap((mark) => [mark.title, ...titles(mark.down)]);
    const all = titles(marksOf(pdf));
    assert.ok(!all.includes('First') && !all.includes('Second'), all.join());
    assert.ok(all.includes('Chapter 2'), all.join());
    assert.ok(!all.includes('Chapter 1'), all.join());
  });

  test('a locked file opens with the password its ticket names', async () => {
    useWorker();
    const password = 'made-up, “quoted” é';
    const { save, paths } = setup([
      ['Open.pdf', await made.text(1)],
      ['Locked.pdf', await made.locked(password)],
    ]);
    const count = (await opened(paths[1], password)).countPages();
    const run = runOf(every(1, count), ['', '']);
    assert.ok(run);
    const secrets = pdfSecrets();
    const ticket = secrets.ticketForFiles(localOwner(7), [
      { path: paths[0], password: '' },
      { path: paths[1], password },
    ]);
    assert.ok(secrets.claim(localOwner(7), ticket));
    const done = await runTool(paths, save, {
      ...run.values,
      password: ticket,
    });
    assert.equal(done.status, 'done', done.error ?? '');
    // The password is in nothing the run kept.
    assert.ok(!JSON.stringify(done).includes(password));
    const pdf = await opened(path.join(save, 'Open-merged.pdf'));
    assert.equal(pdf.countPages(), 1 + count);
    // The ticket was good once.
    const again = await runTool(paths, save, {
      ...run.values,
      password: ticket,
    });
    assert.equal(again.status, 'failed');
    assert.equal(again.error, TICKET_GONE);
  });

  test('a plan of two files, or of a file not given, saves nothing', async () => {
    useWorker();
    const { save, paths } = setup([
      ['A.pdf', await made.text(2)],
      ['B.pdf', await made.text(1)],
    ]);
    const two = JSON.stringify({
      v: 1,
      parts: [
        { name: 'a', pages: [['p', 0, 0, 0]] },
        { name: 'b', pages: [['p', 1, 0, 0]] },
      ],
    });
    const split = await runTool(paths, save, { plan: two, name: '' });
    assert.equal(split.status, 'failed');
    assert.equal(split.error, ONE_FILE);
    const other = JSON.stringify({
      v: 1,
      parts: [{ name: '', pages: [['p', 2, 0, 0]] }],
    });
    const foreign = await runTool(paths, save, { plan: other, name: '' });
    assert.equal(foreign.status, 'failed');
    const past = JSON.stringify({
      v: 1,
      parts: [{ name: '', pages: [['p', 1, 5, 0]] }],
    });
    const beyond = await runTool(paths, save, { plan: past, name: '' });
    assert.equal(beyond.status, 'failed');
    assert.deepEqual(readdirSync(save), []);
  });
});

// Pages: every page of every file on one Board.

/** The Board pages for `file`, as Pages first puts them. */
const onBoard = (one: MergeFile, range = '') => boardPagesOf(one, range);

/** A page of `one`'s, as the Board has it: its key, page and turn. */
const pageFrom = (
  one: MergeFile,
  page: number,
  turn: BoardPage['turn'] = 0,
  key = `${one.key}-${page}`,
): BoardPage => ({
  key,
  doc: one.id,
  page,
  turn,
  size: [one.pages[page].width, one.pages[page].height],
});

describe('Pages: going there from Files', () => {
  test('each file puts the pages its range names, in that order, keyed after it', () => {
    const lease = file('Lease', 4, { size: [842, 595] });
    assert.deepEqual(onBoard(lease, '3, 1'), [
      pageFrom(lease, 2),
      pageFrom(lease, 0),
    ]);
    assert.deepEqual(
      onBoard(lease).map(({ page }) => page),
      [0, 1, 2, 3],
    );
    // The page's own size, before any turn.
    assert.deepEqual(onBoard(lease)[0].size, [842, 595]);
    // A range that can't be read puts every page, as nothing is lost.
    assert.equal(onBoard(lease, 'x').length, 4);
    // Keys are each a page's own: none twice.
    const keys = onBoard(lease).map(({ key }) => key);
    assert.equal(new Set(keys).size, keys.length);
  });

  test('files then ranges then back to Files gives the same order and ranges', () => {
    const a = file('A', 5);
    const b = file('B', 3);
    const c = file('C', 2);
    const files = [a, b, c];
    for (const ranges of [
      ['', '', ''],
      ['2-4', 'last', ''],
      ['5, 1-2', '3, 1', '2'],
    ]) {
      const pages = files.flatMap((one, i) => onBoard(one, ranges[i]));
      const back = filesOfBoard(pages, files);
      assert.ok(back, ranges.join('|'));
      assert.deepEqual(back.order, ['A', 'B', 'C']);
      for (const [i, one] of files.entries()) {
        // Written perhaps another way, it names the same pages.
        const text: string = back.ranges.get(one.key) ?? 'missing';
        assert.deepEqual(
          chosenPages(text, one),
          chosenPages(ranges[i], one),
          `${one.key}: ${text}`,
        );
      }
    }
  });
});

describe('Pages: going back to Files', () => {
  const a = file('A', 4);
  const b = file('B', 3);
  const files = [a, b];

  test('files moved whole come back in their new order, with their ranges', () => {
    const pages = [
      pageFrom(b, 2),
      pageFrom(b, 0),
      pageFrom(a, 0),
      pageFrom(a, 1),
      pageFrom(a, 2),
      pageFrom(a, 3),
    ];
    const back = filesOfBoard(pages, files);
    assert.ok(back);
    assert.deepEqual(back.order, ['B', 'A']);
    assert.equal(back.ranges.get('B'), '3, 1');
    // All of a file, in order, is every page: nothing typed.
    assert.equal(back.ranges.get('A'), '');
  });

  test('runs going up are joined, in the order they come', () => {
    const pages = [
      pageFrom(a, 2),
      pageFrom(a, 3),
      pageFrom(a, 0),
      pageFrom(a, 1),
      pageFrom(b, 1),
    ];
    const back = filesOfBoard(pages, files);
    assert.ok(back);
    assert.equal(back.ranges.get('A'), '3-4, 1-2');
    assert.equal(back.ranges.get('B'), '2');
  });

  test('a file’s own labels are written when they read back the same', () => {
    const book = file('Book', 4, { labels: made.labels });
    const back = filesOfBoard(
      [pageFrom(book, 0), pageFrom(book, 1), pageFrom(book, 3), pageFrom(b, 0)],
      [book, b],
    );
    assert.ok(back);
    const text = back.ranges.get('Book') ?? '';
    assert.deepEqual(chosenPages(text, book), { ok: true, pages: [0, 1, 3] });
  });

  test('pages Files can’t show make it ask first', () => {
    const whole = [...onBoard(a), ...onBoard(b)];
    // Mixed across files.
    assert.equal(
      filesOfBoard(
        [pageFrom(a, 0), pageFrom(b, 0), pageFrom(a, 1), pageFrom(b, 1)],
        files,
      ),
      null,
    );
    // Turned.
    assert.equal(
      filesOfBoard([pageFrom(a, 0, 90), ...onBoard(b)], files),
      null,
    );
    // A blank page.
    const blank: BoardPage = {
      key: 'blank',
      doc: null,
      page: 0,
      turn: 0,
      size: [595, 842],
    };
    assert.equal(filesOfBoard([...whole, blank], files), null);
    // A page twice, which a range can't name.
    assert.equal(
      filesOfBoard([...whole, pageFrom(b, 2, 0, 'copy')], files),
      null,
    );
    // A file with none of its pages left.
    assert.equal(filesOfBoard(onBoard(a), files), null);
    // A page from a file not open.
    const gone = file('Gone', 1);
    assert.equal(filesOfBoard([...whole, pageFrom(gone, 0)], files), null);
    // As it was: it can.
    assert.ok(filesOfBoard(whole, files));
  });

  test('files not open keep their places among the rest', () => {
    assert.deepEqual(orderWith(['A', 'locked', 'B', 'C'], ['C', 'A', 'B']), [
      'C',
      'locked',
      'A',
      'B',
    ]);
    assert.deepEqual(orderWith(['A', 'B'], ['A', 'B']), ['A', 'B']);
    assert.deepEqual(orderWith([], []), []);
  });

  test('ranges are kept by file, those left empty not at all', () => {
    assert.deepEqual(
      keptOf(
        [
          { name: 'A.pdf', size: 10 },
          { name: 'B.pdf', size: 20 },
        ],
        ['', '2-3'],
      ),
      [{ name: 'B.pdf', size: 20, text: '2-3' }],
    );
  });
});

describe('Pages: what the page makes of the Board', () => {
  const a = file('A', 4, { bytes: 4_000 });
  const b = file('B', 2, { bytes: 1_000 });
  const c = file('C', 1, { bytes: 500 });
  const files = [a, b, c];

  test('the plan is the Board as it is, reading only files with pages on it', () => {
    const pages: BoardPage[] = [
      pageFrom(c, 0),
      pageFrom(a, 3, 90),
      { key: 'blank', doc: null, page: 0, turn: 0, size: [400, 600] },
      pageFrom(a, 0),
      pageFrom(c, 0, 0, 'again'),
    ];
    const run = boardRunOf(pages, files, { name: ' Mixed ', perFile: false });
    assert.ok(run);
    // B gives no page, so isn't read.
    assert.deepEqual(run.keys, ['A', 'C']);
    assert.deepEqual(pagesOf(run.values.plan), [
      ['p', 1, 0, 0],
      ['p', 0, 3, 90],
      ['b', 400, 600],
      ['p', 0, 0, 0],
      ['p', 1, 0, 0],
    ]);
    assert.equal(run.values.name, 'Mixed');
    assert.equal(run.values.perFile, false);
    assert.deepEqual(filesOnBoard(pages, files), [a, c]);
    // As main checks it.
    assert.ok(parseValues(options, run.values));
  });

  test('the main button says why it can’t be pressed', () => {
    const whole = files.flatMap((one) => onBoard(one));
    assert.equal(boardReason(whole, files), '');
    assert.equal(boardReason(onBoard(a), [a]), ONE_ONLY);
    assert.equal(boardReason([], files), NO_PAGES_LEFT);
    assert.equal(boardReason(onBoard(a), files), ONE_FILE_LEFT);
    assert.equal(boardRunOf(onBoard(a), files), null);
    const big = file('Big', MAX_PLAN_PAGES / 2 + 1);
    const many = [
      ...onBoard(big),
      ...onBoard({ ...big, key: 'Big2', id: 'Big2-id-0000000000000' }),
    ];
    assert.equal(
      boardReason(many, [
        big,
        { ...big, key: 'Big2', id: 'Big2-id-0000000000000' },
      ]),
      TOO_MANY_PAGES,
    );
  });

  test('about how big: each file’s size in the share of its pages on the Board', () => {
    assert.equal(
      boardBytes(
        files.flatMap((one) => onBoard(one)),
        files,
      ),
      5_500,
    );
    // Half of A, all of B, a page of C twice: a page given twice shares
    // what is on it, so counts once.
    const pages = [
      pageFrom(a, 0),
      pageFrom(a, 1),
      ...onBoard(b),
      pageFrom(c, 0),
      pageFrom(c, 0, 0, 'again'),
    ];
    assert.equal(boardBytes(pages, files), 3_500);
  });

  test('each file has a tint by its place, past six round again', () => {
    const seven = Array.from({ length: 7 }, (_, i) => file(`T${i}`, 1));
    const tints = tintsOf(seven);
    assert.deepEqual(
      seven.map(({ id }) => tints.get(id)),
      [0, 1, 2, 3, 4, 5, 0],
    );
  });
});

describe('Pages: merging through the queue', () => {
  test('pages mixed across files, turned and with a blank page, save as the Board shows', async () => {
    useWorker();
    const { save, paths } = setup([
      ['Words.pdf', await made.text(3)],
      ['Sizes.pdf', await made.mixedSizes()],
    ]);
    const hashes = paths.map(hash);
    const words = file('Words', 3);
    const sizes = file('Sizes', made.mixedSizesPages.length, {
      size: [1, 1],
    });
    sizes.pages = made.mixedSizesPages.map(([width, height], page) => ({
      width,
      height,
      label: String(page + 1),
    }));
    const pages: BoardPage[] = [
      pageFrom(sizes, 3),
      pageFrom(words, 1),
      pageFrom(sizes, 2, 90),
      { key: 'blank', doc: null, page: 0, turn: 0, size: [300, 400] },
      pageFrom(words, 0),
      pageFrom(sizes, 0),
    ];
    const run = boardRunOf(pages, [words, sizes]);
    assert.ok(run);
    const done = await runTool(paths, save, run.values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(save), ['Words-merged.pdf']);
    const pdf = await opened(path.join(save, 'Words-merged.pdf'));
    const said = made.pageWords;
    assert.deepEqual(textsOf(pdf), [
      said(4),
      said(2),
      said(3),
      '',
      said(1),
      said(1),
    ]);
    // Each page is the size it was, the turned one on its side.
    const shapes = Array.from({ length: pdf.countPages() }, (_, i) => {
      const [x0, y0, x1, y1] = pdf.loadPage(i).getBounds();
      return [Math.round(x1 - x0), Math.round(y1 - y0)];
    });
    const [a4, , a5Landscape, a3] = made.mixedSizesPages;
    assert.deepEqual(shapes, [
      [...a3],
      [595, 842],
      [a5Landscape[1], a5Landscape[0]],
      [300, 400],
      [595, 842],
      [...a4],
    ]);
    // A bookmark for each file, at the first of its pages, in the order
    // those come.
    assert.deepEqual(
      marksOf(pdf).map(({ title, page }) => [title, page]),
      [
        ['Sizes', said(4)],
        ['Words', said(2)],
      ],
    );
    assert.deepEqual(paths.map(hash), hashes);
  });
});
