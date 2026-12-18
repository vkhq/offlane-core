// How the launcher offers the PDF tools for PDFs it holds: what it learns of
// each (its pages, or that it is locked) from the real reader; the rows
// that run, run through each tool's own handler and the real job worker;
// and a locked PDF's rows dimmed, opening the tool where its password is
// given.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import {
  type Described,
  describeHeld,
  Facts,
} from '../../../src/launcher/facts';
import { Held } from '../../../src/launcher/held';
import { Intake } from '../../../src/launcher/intake';
import { pdfFound, SCAN_LOOK_MS } from '../../../src/pdf/facts';
import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../../src/pdf/pool';
import { PdfReader, setPdfReader } from '../../../src/pdf/reader';
import { serveJob, serveReader } from '../../../src/pdf/worker/serve';
import { type ToolHandler, ToolQueue } from '../../../src/tools/queue';
import type { FileKind } from '../../../shared/fileKinds';
import { rowsForFiles } from '../../../shared/launcher/fileRows';
import { toolsForKinds } from '../../../shared/launcher/fileTools';
import {
  factsDetails,
  type HeldFacts,
  heldItem,
  type HeldRow,
  type HeldState,
  repeatRow,
} from '../../../shared/launcher/held';
import {
  dimRows,
  heldRows,
  heldStep,
  NEVER_RUN,
  quickActions,
} from '../../../shared/launcher/heldRows';
import {
  launchValues,
  NEEDS_PASSWORD,
  runs,
} from '../../../shared/launcher/launch';
import { windowStep } from '../../../shared/launcher/window';
import { parsePlan } from '../../../shared/pdf/plan';
import type { PdfJob } from '../../../shared/pdf/jobs';
import type { ToolJob } from '../../../shared/tools';
import { loadTools, type ToolFiles } from '../toolLaunches';
import { scannedWords } from '../../../tools/documents/convert-pdf/handler';
import { scansWords } from '../../../tools/documents/convert-pdf/words';
import * as made from './documents';

const tools = loadTools();
const byId = new Map(tools.map((tool) => [tool.id, tool]));
const launches = new Map(
  tools.flatMap(({ id, launch }) => (launch ? [[id, launch] as const] : [])),
);
const launchOf = (id: string) => launches.get(id);
const ready = tools
  .filter(({ hasHandler }) => hasHandler)
  .map(({ id, name, accepts, oneFile }) => ({
    id,
    name,
    accepts: accepts as FileKind[],
    ...(oneFile && { oneFile }),
  }));
const pdfTools = tools.filter(({ group }) => group === 'pdf');

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-launch-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  setPdfJobs(null);
  setPdfReader(null);
});

/** A worker whose code runs in this process, with every message copied as
 *  it would be between processes. */
function inProcess(
  serve: (send: (message: unknown) => void) => (raw: unknown) => void,
): WorkerHandle {
  const events = new EventEmitter();
  const take = serve((message) =>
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

/** The real reader and job runner, in this process; the jobs run are kept. */
function useWorkers() {
  const reader = new PdfReader({
    fork: () => inProcess((send) => serveReader(send, () => 1)),
  });
  setPdfReader(reader);
  const jobs: PdfJob[] = [];
  const runner = new PdfJobs({ fork: () => inProcess(serveJob) });
  setPdfJobs({
    run: (job, jobOptions) => {
      jobs.push(job);
      return runner.run(job, jobOptions);
    },
  });
  return { reader, jobs };
}

let places = 0;
/** `bytes` saved as `name`, and an empty folder to save in. */
function setup(bytes: Uint8Array, name = 'Lease.pdf') {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, name);
  writeFileSync(input, bytes);
  return { save, input };
}

/** What the launcher learns of a held PDF, as it learns it. */
function learn(input: string): Promise<HeldFacts> {
  const facts = new Facts({ ffmpeg: () => null, pdf: pdfFound });
  return facts.of({ path: input, kind: 'pdf' }, new AbortController().signal);
}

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

/** Runs a tool's own handler on `input`, as the launcher's run does. */
async function runTool(
  tool: ToolFiles,
  input: string,
  save: string,
  values: Record<string, unknown>,
) {
  const handler = (
    require(path.join(tool.dir, 'handler.ts')) as { default: ToolHandler }
  ).default;
  const queue = new ToolQueue({
    handlers: new Map([[tool.id, handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const [job] = queue.run(tool.id, { files: [input], links: [], values });
  return ended(queue, job.id);
}

/** Every file under `dir`, by its path there, sorted. */
const listed = (dir: string): string[] =>
  readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((one) => statSync(path.join(dir, one)).isFile())
    .sort();

/** The rows for one PDF held, with what is known of it. */
function rowsFor(facts: HeldFacts[], kind: FileKind = 'pdf'): HeldRow[] {
  const kinds = facts.map(() => kind);
  return heldRows({
    holdId: 'h1',
    kind,
    count: facts.length,
    tools: toolsForKinds(kinds, ready, [], {}, 0),
    launchOf,
    facts,
  });
}

const pdfFacts = (extra: Partial<HeldFacts> = {}): HeldFacts => ({
  name: 'Lease.pdf',
  ext: 'pdf',
  kind: 'pdf',
  count: 1,
  size: 3_400_000,
  ...extra,
});

describe('what the launcher learns of a held PDF', () => {
  test('its pages and size, and the PDF let go of', async () => {
    const { reader } = useWorkers();
    const asked: string[] = [];
    const ask = reader.ask.bind(reader);
    reader.ask = ((one, askOptions) => {
      asked.push(one.do);
      return ask(one, askOptions);
    }) as typeof reader.ask;
    const { input } = setup(await made.text(12));
    const facts = await learn(input);
    assert.equal(facts.pages, 12);
    assert.equal(facts.locked, false);
    assert.match(factsDetails(facts) ?? '', /^12 pages · \d/);
    // Its first page has words, so it isn't a scan: no more is read.
    assert.equal(facts.scanned, false);
    assert.deepEqual(asked, ['open', 'text', 'close']);
  });

  test('that one whose pages are pictures with no text is a scan', async () => {
    const { reader } = useWorkers();
    const asked: string[] = [];
    const ask = reader.ask.bind(reader);
    reader.ask = ((one, askOptions) => {
      asked.push(one.do);
      return ask(one, askOptions);
    }) as typeof reader.ask;
    const { input } = setup(await made.scan(3), 'Scan.pdf');
    const facts = await learn(input);
    assert.equal(facts.pages, 3);
    assert.equal(facts.scanned, true);
    // Every page, as Convert PDF reads them to decide, and no more.
    assert.deepEqual(asked, ['open', 'text', 'text', 'text', 'close']);
  });

  test('that one with blank pages and text isn’t a scan', async () => {
    useWorkers();
    const { input } = setup(await made.blankPages());
    assert.equal((await learn(input)).scanned, false);
  });

  test('nothing of a scan, of one that is locked or won’t be copied', async () => {
    useWorkers();
    const locked = setup(await made.locked('Zanzibar'));
    assert.equal((await learn(locked.input)).scanned, undefined);
    const limited = setup(await made.limited('owner'));
    assert.equal((await learn(limited.input)).scanned, undefined);
  });

  test('that one is a scan only as the reader says, and only a yes or no', async () => {
    for (const [found, said] of [
      [{ pages: 2, scanned: true }, true],
      [{ pages: 2, scanned: false }, false],
      [{ pages: 2 }, undefined],
      [{ pages: 2, scanned: 'yes' }, undefined],
    ] as const) {
      const facts = new Facts({
        ffmpeg: () => null,
        stat: async () => ({ size: 10, mtimeMs: 1 }),
        pdf: async () => found as { pages: number; scanned?: boolean },
      });
      const one = await facts.of(
        { path: '/a/Scan.pdf', kind: 'pdf' },
        new AbortController().signal,
      );
      assert.equal(one.scanned, said, JSON.stringify(found));
      assert.equal(one.pages, 2);
    }
  });

  test('that one is locked, and nothing of its pages', async () => {
    useWorkers();
    const { input } = setup(await made.locked('Grüße, “friend”'));
    const facts = await learn(input);
    assert.equal(facts.locked, true);
    assert.equal(facts.pages, undefined);
    assert.match(factsDetails(facts) ?? '', /^Locked · \d/);
  });

  test('that one with limits only opens as any other', async () => {
    useWorkers();
    const { input } = setup(await made.limited('owner'));
    const facts = await learn(input);
    assert.equal(facts.locked, false);
    assert.equal(facts.pages, 2);
  });

  test('a long scan’s pages, when it can’t be read through in time', async () => {
    const { reader } = useWorkers();
    const ask = reader.ask.bind(reader);
    // Each page's text slower than the time given to read them all.
    reader.ask = (async (one, askOptions) => {
      if (one.do === 'text') {
        await new Promise((resolve) => setTimeout(resolve, SCAN_LOOK_MS / 2));
      }
      return ask(one, askOptions);
    }) as typeof reader.ask;
    const { input } = setup(await made.scan(4), 'Scan.pdf');
    const facts = await learn(input);
    assert.equal(facts.pages, 4);
    assert.equal(facts.scanned, undefined);
  });

  test('a slow scan’s pages, when opening it took most of the time', async () => {
    const { reader } = useWorkers();
    const ask = reader.ask.bind(reader);
    // Opened in more than the time given to read a scan, but well within
    // the time a file is looked at: its pages were always said of it.
    reader.ask = (async (one, askOptions) => {
      const wait =
        one.do === 'open'
          ? SCAN_LOOK_MS * 1.2
          : one.do === 'text'
            ? SCAN_LOOK_MS * 1.5
            : 0;
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      return ask(one, askOptions);
    }) as typeof reader.ask;
    const { input } = setup(await made.scan(2), 'Scan.pdf');
    const facts = await learn(input);
    assert.equal(facts.pages, 2);
    assert.equal(facts.scanned, undefined);
  });

  test('only its size, when it isn’t a PDF after all', async () => {
    useWorkers();
    const { input } = setup(made.notPdf(), 'Not.pdf');
    const facts = await learn(input);
    assert.equal(facts.pages, undefined);
    assert.equal(facts.locked, undefined);
    assert.ok(facts.size);
  });

  test('only its size, without a reader', async () => {
    const { input } = setup(await made.text(2));
    const facts = await new Facts({ ffmpeg: () => null }).of(
      { path: input, kind: 'pdf' },
      new AbortController().signal,
    );
    assert.deepEqual(Object.keys(facts).sort(), [
      'count',
      'ext',
      'kind',
      'name',
      'size',
    ]);
  });

  test('nothing more once the files are let go', async () => {
    let asked = 0;
    const stop = new AbortController();
    const facts = new Facts({
      ffmpeg: () => null,
      stat: async () => ({ size: 10, mtimeMs: 1 }),
      pdf: async () => {
        asked += 1;
        // Let go of while the reader is still looking, which then answers
        // all the same.
        if (asked === 1) stop.abort();
        return { pages: 3 };
      },
    });
    const looking = facts.of(
      { path: '/a/Lease.pdf', kind: 'pdf' },
      stop.signal,
    );
    assert.equal((await looking).pages, undefined);
    // Stopped part way, it is read again next time.
    const again = await facts.of(
      { path: '/a/Lease.pdf', kind: 'pdf' },
      new AbortController().signal,
    );
    assert.equal(again.pages, 3);
    assert.equal(asked, 2);
  });

  test('nothing of a reader that says something strange', async () => {
    for (const found of [
      { pages: 0 },
      { pages: -2 },
      { pages: 1.5 },
      { pages: Number.NaN },
    ]) {
      const facts = new Facts({
        ffmpeg: () => null,
        stat: async () => ({ size: 10, mtimeMs: 1 }),
        pdf: async () => found,
      });
      const one = await facts.of(
        { path: '/a/Lease.pdf', kind: 'pdf' },
        new AbortController().signal,
      );
      assert.equal(one.pages, undefined, String(found.pages));
    }
  });

  test('a page or many, as the footer says them', () => {
    assert.equal(
      factsDetails(pdfFacts({ pages: 1, size: 900 })),
      '1 page · 900 bytes',
    );
    assert.equal(
      factsDetails(pdfFacts({ pages: 1204, size: 3_400_000 })),
      '1,204 pages · 3.4 MB',
    );
  });
});

describe('each PDF tool', () => {
  const kinds: Record<string, string> = {
    'compress-pdf': 'instant',
    'pdf-to-images': 'choice',
    'split-pdf': 'choice',
    'merge-pdfs': 'combine',
    'images-to-pdf': 'combine',
    'organize-pdf': 'editor',
    'delete-pages': 'editor',
    'extract-pages': 'editor',
    'sign-pdf': 'editor',
    'add-password': 'editor',
    'remove-password': 'editor',
    'add-page-numbers': 'editor',
    'add-watermark': 'editor',
    'crop-pdf': 'editor',
    'remove-pdf-metadata': 'editor',
    'redact-pdf': 'editor',
  };

  test('is offered as it is meant to be', () => {
    assert.deepEqual(
      Object.fromEntries(pdfTools.map(({ id, launch }) => [id, launch?.kind])),
      kinds,
    );
  });

  test('that needs a password or a signature is never run from the launcher', () => {
    assert.deepEqual(NEVER_RUN, [
      'batch-rename',
      'add-password',
      'remove-password',
      'sign-pdf',
    ]);
  });

  test('that runs is held up by a locked PDF, and only those', () => {
    for (const { id, launch } of pdfTools) {
      assert.ok(launch, id);
      const asks = launch.needsPage?.(pdfFacts({ locked: true })) ?? null;
      assert.equal(asks, runs(launch.kind) ? NEEDS_PASSWORD : null, id);
      assert.equal(launch.needsPage?.(pdfFacts({ pages: 3 })) ?? null, null);
    }
  });

  test('that runs uses only values its options offer, without its page', () => {
    for (const { id, launch, options } of pdfTools) {
      if (!launch || !runs(launch.kind)) continue;
      for (const choice of launch.choices?.map((one) => one.id) ?? [
        undefined,
      ]) {
        const values = launchValues(options, launch, {
          choice,
          facts: pdfFacts({ pages: 4, locked: false }),
        });
        assert.ok(values, `${id} ${choice}`);
        assert.equal(values.password, '', id);
      }
    }
  });
});

describe('a row that runs', () => {
  test('Compress PDF makes a smaller copy, at the preset used last', async () => {
    const { jobs } = useWorkers();
    const tool = byId.get('compress-pdf');
    assert.ok(tool?.launch);
    const bytes = await made.scan(2);
    const { input, save } = setup(bytes, 'Scan.pdf');
    const facts = await learn(input);
    assert.equal(facts.pages, 2);
    const values = launchValues(tool.options, tool.launch, {
      facts,
      remembered: { preset: 'Smaller', target: '1 KB' },
    });
    assert.ok(values);
    // The size aimed at belongs to the file it was typed for.
    assert.equal(values.target, '');
    assert.equal(tool.launch.detail?.(values), 'Smaller');
    const done = await runTool(tool, input, save, values);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(listed(save), ['Scan-compressed.pdf']);
    assert.ok(
      statSync(path.join(save, 'Scan-compressed.pdf')).size < bytes.length,
    );
    assert.equal(jobs[0]?.kind, 'compress');
  });

  for (const [choice, extension] of [
    ['png', 'png'],
    ['jpeg', 'jpg'],
  ] as const) {
    test(`PDF to Images: ${choice} saves every page`, async () => {
      useWorkers();
      const tool = byId.get('pdf-to-images');
      assert.ok(tool?.launch);
      const { input, save } = setup(await made.text(3));
      const values = launchValues(tool.options, tool.launch, {
        choice,
        facts: await learn(input),
        remembered: { resolution: '72 dpi', pages: '2' },
      });
      assert.ok(values);
      // Pages typed belong to the file they were typed for.
      assert.equal(values.pages, '');
      assert.equal(tool.launch.detail?.(values), '72 dpi');
      const done = await runTool(tool, input, save, values);
      assert.equal(done.status, 'done', done.error ?? '');
      assert.deepEqual(
        listed(save),
        [1, 2, 3].map((n) => path.join('Lease', `Lease-${n}.${extension}`)),
      );
    });
  }

  test('Split PDF: Split into Single Pages saves each page as a PDF', async () => {
    const { jobs } = useWorkers();
    const tool = byId.get('split-pdf');
    assert.ok(tool?.launch);
    const { input, save } = setup(await made.text(3));
    const values = launchValues(tool.options, tool.launch, {
      choice: 'every-page',
      facts: await learn(input),
    });
    assert.ok(values);
    const plan = parsePlan(JSON.parse(String(values.plan)), 1);
    assert.deepEqual(
      plan?.parts.map((part) => part.pages),
      [0, 1, 2].map((page) => [['p', 0, page, 0]]),
    );
    const done = await runTool(tool, input, save, values);
    assert.equal(done.status, 'done', done.error ?? '');
    const saved = listed(save);
    assert.equal(saved.length, 3);
    assert.ok(
      saved.every((one) => one.startsWith('Lease parts/')),
      String(saved),
    );
    assert.equal(jobs.length, 1);
  });

  test('pressed before a PDF is found to be locked fails in plain words', async () => {
    useWorkers();
    const tool = byId.get('compress-pdf');
    assert.ok(tool?.launch);
    const { input, save } = setup(await made.locked('Zanzibar'), 'Locked.pdf');
    const values = launchValues(tool.options, tool.launch);
    assert.ok(values);
    const done = await runTool(tool, input, save, values);
    assert.equal(done.status, 'failed');
    assert.match(done.error ?? '', /password/i);
    assert.ok(!(done.error ?? '').includes(root), done.error ?? '');
    assert.deepEqual(listed(save), []);
  });

  test('Split PDF opens instead while its pages aren’t known, or are one', () => {
    const tool = byId.get('split-pdf');
    assert.ok(tool?.launch);
    for (const facts of [
      pdfFacts(),
      pdfFacts({ locked: true }),
      pdfFacts({ pages: 1, locked: false }),
      // More parts than one save makes: its page says so.
      pdfFacts({ pages: 5000, locked: false }),
    ]) {
      assert.equal(
        launchValues(tool.options, tool.launch, {
          choice: 'every-page',
          facts,
        }),
        null,
        String(facts.pages),
      );
    }
  });
});

describe('the rows for a PDF held', () => {
  const titles = (rows: HeldRow[]) =>
    rows.map((row) => `${row.section} ${row.does} ${row.title}`);

  test('run, choose or open as each tool says', () => {
    const rows = rowsFor([pdfFacts({ pages: 12, locked: false })]);
    const of = (id: string) => rows.filter((row) => row.toolId === id);
    assert.deepEqual(titles(of('compress-pdf')), ['now run Compress PDF']);
    assert.deepEqual(titles(of('pdf-to-images')), [
      'now run Export as PNG',
      'now run Export as JPEG',
      'adjust open PDF to Images…',
    ]);
    assert.deepEqual(titles(of('split-pdf')), [
      'now run Split into Single Pages',
      'adjust open Split PDF…',
    ]);
    for (const id of ['organize-pdf', 'sign-pdf', 'add-password']) {
      assert.deepEqual(
        of(id).map((row) => `${row.section} ${row.does}`),
        ['adjust open'],
        id,
      );
    }
    // Joining needs two.
    assert.deepEqual(of('merge-pdfs'), []);
  });

  test('of one page don’t offer splitting it into pages', () => {
    const rows = rowsFor([pdfFacts({ pages: 1, locked: false })]);
    assert.ok(!rows.some((row) => row.choice === 'every-page'));
  });

  test('of several offer to merge them, first, and open', () => {
    const rows = rowsFor([
      pdfFacts({ pages: 3, locked: false }),
      pdfFacts({ name: 'Annex.pdf', pages: 2, locked: false }),
    ]);
    const merge = rows.find((row) => row.toolId === 'merge-pdfs');
    assert.equal(merge?.does, 'open');
    assert.equal(rows.filter((row) => row.section === 'adjust')[0], merge);
    // Splitting into pages runs on one file only: its pages decide it.
    const split = rows.find((row) => row.choice === 'every-page');
    assert.equal(split?.does, 'open');
  });

  test('of several pictures offer to make one PDF of them', () => {
    const picture = (name: string): HeldFacts => ({
      name,
      ext: 'jpg',
      kind: 'image',
      count: 1,
    });
    const rows = rowsFor([picture('a.jpg'), picture('b.jpg')], 'image');
    const join = rows.find((row) => row.toolId === 'images-to-pdf');
    assert.equal(join?.does, 'open');
    assert.equal(join?.section, 'adjust');
  });

  test('of a locked PDF are dimmed, and open the tool for its password', () => {
    const locked = [pdfFacts({ locked: true })];
    const rows = rowsFor(locked);
    const now = rows.filter((row) => row.section === 'now');
    assert.ok(now.length >= 3);
    for (const row of now) {
      assert.deepEqual(row.blocked, { reason: NEEDS_PASSWORD, fix: 'open' });
      assert.equal(row.does, 'open');
      assert.deepEqual(heldStep(row, 'do'), { step: 'open' });
      assert.deepEqual(heldStep(row, 'quick-run'), { step: 'open' });
      assert.deepEqual(windowStep(row), { step: 'open' });
    }
    // Those that open anyway take the password on their page as always.
    for (const row of rows.filter((one) => one.section === 'adjust')) {
      assert.equal(row.blocked, undefined, row.title);
    }
    // Nothing is offered to run at once from a search.
    const pdfReady = ready.filter(({ accepts }) => accepts.includes('pdf'));
    assert.deepEqual(quickActions(pdfReady, launchOf, locked), []);
  });

  test('are dimmed in place once the PDF is found to be locked', () => {
    const before = rowsFor([pdfFacts()]);
    const compress = before.find((row) => row.toolId === 'compress-pdf');
    assert.equal(compress?.does, 'run');
    assert.equal(compress?.blocked, undefined);
    const after = dimRows(before, [pdfFacts({ locked: true })], launchOf);
    assert.deepEqual(
      after.map(({ id }) => id),
      before.map(({ id }) => id),
    );
    const dimmed = after.find((row) => row.toolId === 'compress-pdf');
    assert.deepEqual(dimmed?.blocked, { reason: NEEDS_PASSWORD, fix: 'open' });
    assert.equal(dimmed?.does, 'open');
  });

  test('of a scan refuse its text conversions, saying why, but not PDF/A', () => {
    const scan = [pdfFacts({ pages: 3, locked: false, scanned: true })];
    const rows = rowsFor(scan);
    const convert = rows.filter(
      (row) => row.toolId === 'convert-pdf' && row.choice,
    );
    assert.equal(convert.length, 12);
    for (const row of convert) {
      if (row.choice === 'pdf-a') {
        assert.equal(row.blocked, undefined);
        continue;
      }
      assert.deepEqual(
        row.blocked,
        { reason: scannedWords('Lease.pdf') },
        row.title,
      );
      assert.deepEqual(heldStep(row, 'do'), {
        step: 'say',
        note: scannedWords('Lease.pdf'),
      });
      assert.deepEqual(windowStep(row), {
        step: 'say',
        note: scannedWords('Lease.pdf'),
      });
    }
    const word = convert.find((row) => row.choice === 'word');
    assert.equal(word?.title, 'Convert PDF to Word');
    assert.equal(heldItem(word!).dimmed, scannedWords('Lease.pdf'));
    // Its own page is still there, for whatever it can do.
    const page = rows.find((row) => row.id === 'held:h1:convert-pdf');
    assert.equal(page?.blocked, undefined);
  });

  test('of several scans say so of them all, not of the first', () => {
    const scans = ['A.pdf', 'B.pdf', 'C.pdf'].map((name) =>
      pdfFacts({ name, pages: 1, locked: false, scanned: true }),
    );
    const word = rowsFor(scans).find((row) => row.choice === 'word');
    assert.deepEqual(word?.blocked, { reason: scansWords(3) });
    assert.match(scansWords(3), /^These 3 PDFs are scans: /);
    assert.equal(heldItem(word!).subtitle, scansWords(3));
    // One of them not a scan, nothing is refused.
    const mixed = [
      ...scans.slice(0, 2),
      pdfFacts({ name: 'C.pdf', scanned: false }),
    ];
    assert.equal(
      rowsFor(mixed).find((row) => row.choice === 'word')?.blocked,
      undefined,
    );
    // One alone is named, in the words its run says.
    const one = rowsFor([scans[0]]).find((row) => row.choice === 'word');
    assert.deepEqual(one?.blocked, { reason: scannedWords('A.pdf') });
  });

  test('are dimmed in place once the PDF is found to be a scan', () => {
    const before = rowsFor([pdfFacts()]);
    const word = before.find((row) => row.choice === 'word');
    assert.equal(word?.blocked, undefined);
    const after = dimRows(
      before,
      [pdfFacts({ pages: 3, locked: false, scanned: true })],
      launchOf,
    );
    assert.deepEqual(
      after.map(({ id }) => id),
      before.map(({ id }) => id),
    );
    assert.deepEqual(after.find((row) => row.choice === 'word')?.blocked, {
      reason: scannedWords('Lease.pdf'),
    });
  });

  test('of a scan offer Extract Text first, and only of a scan', () => {
    const toolsFor = (kinds: FileKind[]) =>
      toolsForKinds(kinds, ready, [], {}, 0);
    const first = (facts: HeldFacts[]) =>
      rowsForFiles(
        'h1',
        facts.map(() => 'pdf' as const),
        facts,
        // Compress PDF used most, and pinned, as it might be.
        {
          toolsFor,
          launchOf,
          usedFor: () => ({ 'compress-pdf': 9 }),
          pinnedFor: () => ['compress-pdf'],
        },
      ).filter((row) => !row.typed)[0]?.toolId;
    const scan = pdfFacts({ pages: 3, locked: false, scanned: true });
    const text = pdfFacts({ pages: 3, locked: false, scanned: false });
    assert.equal(first([scan]), 'extract-text');
    assert.equal(first([scan, { ...scan, name: 'Two.pdf' }]), 'extract-text');
    assert.equal(first([text]), 'compress-pdf');
    assert.equal(first([pdfFacts()]), 'compress-pdf');
    // Of a scan and a PDF with text, the text one needs nothing first.
    assert.equal(first([scan, { ...text, name: 'Two.pdf' }]), 'compress-pdf');
    // Nor of a locked one, whose rows open for its password.
    assert.equal(
      first([pdfFacts({ locked: true, scanned: true })]),
      'compress-pdf',
    );
  });

  test('held, move Extract Text first once the PDF is found to be a scan', () => {
    let tell: ((found: Described) => void) | undefined;
    const pushed: (HeldState | null)[] = [];
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, ready, [], {}, 0),
      launchOf,
      push: (state) => pushed.push(state),
      newId: () => 'h1',
      look: (_files, _signal, told) => {
        tell = told;
      },
    });
    held.hold(['/a/Scan.pdf'], 'finder');
    const before = held.state()?.rows ?? [];
    const toolRows = (rows: readonly HeldRow[]) =>
      rows.filter((row) => row.toolId && !row.typed);
    assert.notEqual(toolRows(before)[0]?.toolId, 'extract-text');
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: true })] });
    const after = held.state()?.rows ?? [];
    assert.equal(pushed.at(-1)?.rows, after);
    assert.equal(after[0]?.toolId, 'extract-text');
    assert.equal(after[0]?.blocked, undefined);
    assert.equal(after[0]?.typed, undefined);
    // Nothing else is moved, added or taken away.
    assert.deepEqual(
      after.slice(1).map(({ id }) => id),
      before
        .filter(({ toolId }) => toolId !== 'extract-text')
        .map(({ id }) => id),
    );
    assert.deepEqual(after.find((row) => row.choice === 'word')?.blocked, {
      reason: scannedWords('Lease.pdf'),
    });
    // Learnt again, nothing changes.
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: true })] });
    assert.equal(held.state()?.rows, after);
  });

  test('held, a scan starts on Extract Text, not on what was done last', () => {
    let tell: ((found: Described) => void) | undefined;
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, ready, [], {}, 0),
      launchOf,
      lastFor: () => 'compress-pdf',
      push: () => {},
      newId: () => 'h1',
      look: (_files, _signal, told) => {
        tell = told;
      },
    });
    held.hold(['/a/Scan.pdf'], 'finder');
    const marked = (rows: readonly HeldRow[] = []) =>
      rows.filter((row) => row.last).map(({ toolId }) => toolId);
    // Before the scan is learnt, what was done last is selected.
    assert.deepEqual(marked(held.state()?.rows), ['compress-pdf']);
    assert.equal(held.state()?.startAt, undefined);
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: true })] });
    const state = held.state();
    const after = state?.rows ?? [];
    assert.equal(after[0]?.toolId, 'extract-text');
    // The page starts on Extract Text, by its id.
    assert.equal(state?.startAt, after[0]?.id);
    // Compress PDF is still offered, still runs, and ⌘R still repeats it.
    const compress = after.find(({ toolId }) => toolId === 'compress-pdf');
    assert.equal(compress?.blocked, undefined);
    assert.deepEqual(marked(after), ['compress-pdf']);
    assert.equal(repeatRow(state ?? null)?.toolId, 'compress-pdf');
    // Learnt again, nothing changes.
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: true })] });
    assert.equal(held.state(), state);
    // A PDF with text starts on what was done last, as before.
    held.hold(['/a/Text.pdf'], 'finder');
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: false })] });
    assert.deepEqual(marked(held.state()?.rows), ['compress-pdf']);
    assert.equal(held.state()?.startAt, undefined);
  });

  test('held, a scan starts on Extract Text only while this Mac can run it', () => {
    let tell: ((found: Described) => void) | undefined;
    let runs = true;
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, ready, [], {}, 0),
      launchOf,
      lastFor: () => 'compress-pdf',
      cantRun: (toolId) =>
        toolId === 'extract-text' && !runs
          ? {
              words: 'Text recognition is getting ready.',
              short: 'Getting ready',
            }
          : null,
      push: () => {},
      newId: () => 'h1',
      look: (_files, _signal, told) => {
        tell = told;
      },
    });
    held.hold(['/a/Scan.pdf'], 'finder');
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: true })] });
    assert.equal(held.state()?.startAt, held.state()?.rows[0]?.id);
    runs = false;
    held.redim();
    assert.equal(held.state()?.startAt, undefined);
    runs = true;
    held.redim();
    assert.equal(held.state()?.startAt, held.state()?.rows[0]?.id);
  });

  test('held, a scan whose Extract Text is first already starts on it', () => {
    let tell: ((found: Described) => void) | undefined;
    const pushed: (HeldState | null)[] = [];
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, ready, [], {}, 0),
      launchOf,
      // Used most, so first before the scan is learnt.
      usedFor: () => ({ 'extract-text': 99 }),
      push: (state) => pushed.push(state),
      newId: () => 'h1',
      look: (_files, _signal, told) => {
        tell = told;
      },
    });
    held.hold(['/a/Scan.pdf'], 'finder');
    const before = held.state();
    assert.equal(before?.rows[0]?.toolId, 'extract-text');
    tell?.({ facts: [pdfFacts({ pages: 3, locked: false, scanned: true })] });
    const after = held.state();
    // It stays first, and the page is told to start on it.
    assert.equal(after?.rows[0]?.id, before?.rows[0]?.id);
    assert.equal(after?.startAt, before?.rows[0]?.id);
    assert.equal(pushed.at(-1), after);
  });

  test('of a PDF that opens are offered to run at once from a search', () => {
    const pdfReady = ready.filter(({ accepts }) => accepts.includes('pdf'));
    const found = quickActions(pdfReady, launchOf, [
      pdfFacts({ pages: 4, locked: false }),
    ]);
    assert.deepEqual(
      found.map(
        ({ toolId, choice }) => `${toolId}${choice ? `:${choice}` : ''}`,
      ),
      [
        'convert-pdf:word',
        'compress-pdf',
        'pdf-to-images:png',
        'split-pdf:every-page',
        'extract-text',
        'summarize',
      ],
    );
  });
});

describe('a scan given to Offlane on its Dock icon', () => {
  /** A one-page A4 scan held as the Dock gives it, with what the launcher
   *  really learns of it, Convert PDF to Word done last to a PDF before;
   *  and every state the page was told, until the scan is learnt. */
  async function holdScan() {
    useWorkers();
    const { input } = setup(await made.scan(1, made.sizes.a4), 'Scan.pdf');
    const facts = new Facts({ ffmpeg: () => null, pdf: pdfFound });
    const pushed: (HeldState | null)[] = [];
    let learnt: () => void = () => {};
    const told = new Promise<void>((resolve) => (learnt = resolve));
    const held = new Held({
      toolsFor: (kinds) => toolsForKinds(kinds, ready, [], {}, 0),
      launchOf,
      lastFor: () => 'convert-pdf:word',
      usedFor: () => ({ 'convert-pdf': 3, 'convert-pdf:word': 3 }),
      push: (state) => pushed.push(state),
      newId: () => 'h1',
      look: (given, signal, tell) =>
        void describeHeld(given, {
          facts,
          signal,
          tell: (found) => {
            tell(found);
            if (found.facts) learnt();
          },
        }),
    });
    const intake = new Intake({ held, visible: () => true, taken: () => {} });
    await intake.files([input], 'dock', false);
    const before = held.state();
    await told;
    return { held, before, after: held.state(), pushed };
  }

  test('is learnt to be a scan, from the file alone', async () => {
    const { before, after } = await holdScan();
    assert.equal(before?.origin, 'dock');
    assert.ok(after && after !== before);
    const word = after.rows.find((row) => row.choice === 'word');
    assert.ok(word?.blocked, 'Word is refused once the scan is learnt');
  });

  test('its text conversions say why they are refused, and never run', async () => {
    const { after } = await holdScan();
    assert.ok(after);
    assert.equal(after.rows[0]?.toolId, 'extract-text');
    for (const choice of ['word', 'powerpoint', 'excel', 'markdown']) {
      const row: HeldRow | undefined = after.rows.find(
        (one) => one.choice === choice,
      );
      assert.ok(row, choice);
      const reason = scannedWords('Scan.pdf');
      assert.deepEqual(row.blocked, { reason }, choice);
      // Not to be selected first, whatever was done last.
      assert.equal(row.last, undefined, choice);
      const item = heldItem(row);
      assert.equal(item.dimmed, reason, choice);
      // Said in the row itself, and nothing offered to run or open.
      assert.equal(item.subtitle, reason, choice);
      assert.equal(item.does, undefined, choice);
      assert.deepEqual(heldStep(row, 'do'), { step: 'say', note: reason });
    }
    // Nothing refused is what ⌘R repeats.
    assert.equal(repeatRow(after), null);
    // Its archival copy is still offered to run.
    const pdfa = after.rows.find((one) => one.choice === 'pdf-a');
    assert.equal(pdfa?.blocked, undefined);
  });

  test('all its conversions are shown without typing: those for text refused, PDF/A offered', async () => {
    const { before, after } = await holdScan();
    assert.ok(before && after);
    const choices = (launchOf('convert-pdf')?.choices ?? []).map(
      ({ id }) => id,
    );
    // Before it is learnt, as for any PDF, most wait for typing.
    for (const choice of ['markdown', 'excel', 'pdf-a']) {
      const row: HeldRow | undefined = before.rows.find(
        (one) => one.choice === choice,
      );
      assert.equal(row?.typed, true, choice);
    }
    for (const choice of choices) {
      const row: HeldRow | undefined = after.rows.find(
        (one) => one.choice === choice,
      );
      assert.ok(row, choice);
      assert.equal(row.typed, undefined, choice);
      if (choice === 'pdf-a') {
        assert.equal(row.blocked, undefined);
        assert.deepEqual(heldItem(row).actions, ['do', 'adjust']);
      } else {
        assert.deepEqual(row.blocked, { reason: scannedWords('Scan.pdf') });
        // ↵ says why, ⌘K is all else: nothing to adjust, and ⌘↵ says why.
        assert.deepEqual(heldItem(row).actions, ['do'], choice);
        assert.equal(heldStep(row, 'adjust').step, 'say', choice);
      }
    }
  });
});
