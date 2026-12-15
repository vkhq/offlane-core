// SPDX-License-Identifier: GPL-3.0-or-later
// Convert to PDF as the core runs it: through the queue, a job for each
// document. Markdown and HTML are printed by the real printer over a fake
// window, books and comics made by the PDF engine in this process, and
// Office files by a stand-in for the Office document converter. A file
// that needs the Documents toolkit is refused, with it offered, only while
// it isn't installed; every other runs without it.
import assert from 'node:assert/strict';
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
import { after, afterEach, before, describe, test } from 'node:test';

import { OFFICE_TO_PDF_EXTENSIONS } from '../../shared/documentFormats';
import { toolsForKinds } from '../../shared/launcher/fileTools';
import { type HeldFacts, checkLaunch } from '../../shared/launcher/launch';
import { CONVERT_EXTENSIONS } from '../../shared/pdf/convert';
import { checkJob } from '../../shared/pdf/jobs';
import { toolkitsForFiles } from '../../shared/toolkits';
import type { ToolJob } from '../../shared/tools';
import { catalog } from '../../shared/tools/catalog';
import {
  type DocumentConverter,
  DocumentConvertError,
  setDocumentConverter,
} from '../../src/engines/documents';
import { CANT_CONVERT } from '../../src/pdf/convert';
import { PdfError, checkFromJob } from '../../src/pdf/messages';
import { type PdfJobRunner, setPdfJobs } from '../../src/pdf/pool';
import {
  PagePrinter,
  type Paper,
  type PrintWindows,
  setPagePrinter,
} from '../../src/pdf/print';
import { runJob } from '../../src/pdf/worker/dispatch';
import { WEB_PICTURES } from '../../src/pdf/worker/toPage';
import { ToolkitMissingError } from '../../src/toolkits/store';
import { workFolderPrefix } from '../../src/tools/output';
import { ToolQueue, programToolkits } from '../../src/tools/queue';
import { bundledTools } from '../../src/tools/registry';
import handler, {
  LAID_OUT_AGAIN,
  SHEETS_ON_PAGES,
} from '../../tools/documents/convert-to-pdf/handler';
import launch from '../../tools/documents/convert-to-pdf/launch';
import manifest from '../../tools/documents/convert-to-pdf/manifest';
import {
  PAPER_FOR,
  options,
} from '../../tools/documents/convert-to-pdf/options';
import { epubOf, fb2Of, mobiOf, png, tarOf, zipOf } from './pdf/books';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'to-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));

/** PDF jobs run here, checked as the pool and the worker check them. */
const jobsHere: PdfJobRunner = {
  run: async (raw, { dir, signal, onProgress }) => {
    const job = checkJob(raw);
    assert.ok(job);
    const result = await runJob(job, {
      dir,
      secrets: {},
      signal,
      progress: (percent) => onProgress?.(percent),
    });
    const checked = checkFromJob(
      { type: 'done', id: 'j', result },
      'j',
      dir,
      [],
      job,
    );
    if (checked?.type !== 'done') throw new PdfError('Confused');
    return checked.result;
  },
};

/** The paper each page was printed on, in order. */
const printedOn: Paper[] = [];
/** A page's loading waits for this, when set: to cancel half way. */
let loading: ((signal: AbortSignal) => Promise<void>) | null = null;

/** Fake print windows: a page "prints" as a PDF naming its paper. */
const windows: PrintWindows = () => {
  const controller = new AbortController();
  return {
    load: async () => {
      if (loading) await loading(controller.signal);
    },
    print: async (paper) => {
      printedOn.push(paper);
      return new TextEncoder().encode(`%PDF-1.7 ${paper}\n`);
    },
    close: () => controller.abort(),
  };
};

/** What the stand-in for the Office document converter was asked. */
const asked: string[] = [];

/** A stand-in for the Office document converter that writes a PDF. */
const converter: DocumentConverter = {
  available: () => true,
  toPdf: async (input, out, { signal } = {}) => {
    asked.push(path.basename(input));
    if (signal?.aborted) throw new DocumentConvertError('cancelled', 'No');
    writeFileSync(out, '%PDF-1.7 office\n', { flag: 'wx' });
  },
  toOffice: () => Promise.reject(new Error('Not asked')),
  toPdfa: () => Promise.reject(new Error('Not asked')),
};

before(() => {
  setPdfJobs(jobsHere);
  setPagePrinter(
    new PagePrinter({ windows, paper: async (): Promise<Paper> => 'A4' }),
  );
});
after(() => {
  setPdfJobs(null);
  setPagePrinter(null);
  setDocumentConverter(null);
});
afterEach(() => {
  asked.length = 0;
  printedOn.length = 0;
  loading = null;
  setDocumentConverter(converter);
});
before(() => setDocumentConverter(converter));

let places = 0;
/** A folder holding these files, and an empty save folder. */
function setup(files: Record<string, Buffer | string>) {
  const at = path.join(root, `case-${places++}`);
  const dir = path.join(at, 'files');
  const save = path.join(at, 'save');
  mkdirSync(dir, { recursive: true });
  mkdirSync(save);
  const inputs = Object.entries(files).map(([name, bytes]) => {
    writeFileSync(path.join(dir, name), bytes);
    return path.join(dir, name);
  });
  return { save, inputs };
}

/** The toolkit's program while it is installed; else as the core says. */
const installed = () => '/Toolkits/documents/bin/office-convert';
const missing = (): string => {
  throw new ToolkitMissingError('documents');
};

function queueFor(save: string, program: () => string = installed) {
  return new ToolQueue({
    handlers: new Map([['convert-to-pdf', handler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
    program,
  });
}

/** Each job's end, however it ends. */
function ended(queue: ToolQueue, jobs: ToolJob[]): Promise<ToolJob[]> {
  const left = new Map(jobs.map((job) => [job.id, job]));
  const done: ToolJob[] = [];
  return new Promise((resolve) => {
    const look = (job: ToolJob) => {
      if (!left.has(job.id)) return;
      if (!['done', 'failed', 'cancelled'].includes(job.status)) return;
      left.delete(job.id);
      done.push(job);
      if (left.size === 0) {
        queue.off('job-updated', look);
        resolve(jobs.map(({ id }) => done.find((one) => one.id === id)!));
      }
    };
    queue.on('job-updated', look);
  });
}

async function runOn(
  inputs: string[],
  save: string,
  values: Record<string, unknown> = {},
) {
  const queue = queueFor(save);
  const jobs = queue.run('convert-to-pdf', {
    files: inputs,
    links: [],
    values,
  });
  return ended(queue, jobs);
}

/** What is in a folder, sorted, hidden work folders included. */
const listed = (dir: string) => readdirSync(dir).sort();

/** A small real file of each kind the tool takes. */
async function oneOfEach(): Promise<Record<string, Buffer | string>> {
  const picture = await png();
  const office = Object.fromEntries(
    OFFICE_TO_PDF_EXTENSIONS.map((ext) => [`File-${ext}.${ext}`, 'office']),
  );
  return {
    ...office,
    'Notes.md': '# Notes\n\nWords.',
    'Readme.markdown': '# Readme',
    'Page.html': '<h1>Page</h1>',
    'Old.htm': '<p>Old</p>',
    'Novel.epub': epubOf(),
    'Story.mobi': mobiOf('<p>A short story.</p>'),
    'Tale.fb2': fb2Of(),
    'Comic.cbz': zipOf([{ name: '01.png', data: picture }]),
    'Strip.cbt': tarOf([{ name: '01.png', data: picture }]),
  };
}

describe('what it takes', () => {
  test('every Office file the converter takes, and every file made with no download', () => {
    assert.deepEqual(
      [...manifest.extensions!].sort(),
      [...OFFICE_TO_PDF_EXTENSIONS, ...CONVERT_EXTENSIONS].sort(),
    );
    // The toolkit for the Office files alone.
    assert.equal(manifest.requires, undefined);
    assert.deepEqual(
      [...manifest.requiresFor!.documents!].sort(),
      [...OFFICE_TO_PDF_EXTENSIONS].sort(),
    );
    // XPS isn't one: no engine here opens it.
    assert.ok(!manifest.extensions!.includes('xps'));
  });

  test('is listed with the documents, in the catalogue', () => {
    const entry = catalog.find(({ manifest: one }) => one.id === manifest.id);
    assert.equal(entry?.group, 'documents');
    assert.ok(bundledTools().handlers.has('convert-to-pdf'));
  });

  test('paper is offered only for words that flow', () => {
    assert.deepEqual(options.paper.onlyFor, PAPER_FOR);
    for (const ext of PAPER_FOR) {
      assert.ok(CONVERT_EXTENSIONS.includes(ext), ext);
    }
    const flowing: readonly string[] = PAPER_FOR;
    assert.ok(!flowing.includes('cbz') && !flowing.includes('docx'));
  });
});

describe('a run', () => {
  test('makes a PDF of every kind, named after it, leaving nothing else', async () => {
    const files = await oneOfEach();
    const { save, inputs } = setup(files);
    const jobs = await runOn(inputs, save);
    for (const job of jobs) {
      assert.equal(job.status, 'done', `${job.input}: ${job.error ?? ''}`);
      const stem = job.input.replace(/\.[^.]+$/, '');
      assert.deepEqual(job.outputs, [`${stem}.pdf`]);
      const made = readFileSync(path.join(save, `${stem}.pdf`));
      assert.equal(made.subarray(0, 5).toString(), '%PDF-', job.input);
    }
    assert.equal(listed(save).length, inputs.length);
    assert.ok(!listed(save).some((name) => name.startsWith(workFolderPrefix)));
    // Only the Office files went to the converter.
    assert.deepEqual(
      [...asked].sort(),
      OFFICE_TO_PDF_EXTENSIONS.map((ext) => `File-${ext}.${ext}`).sort(),
    );
  });

  test('a mix of kinds in one run: each made its own way, with its own note', async () => {
    const { save, inputs } = setup({
      'Plan.docx': 'office',
      'Sums.xlsx': 'office',
      'List.txt': 'office',
      'Notes.md': '# Notes\n\n![web](https://example.com/a.png)',
      'Novel.epub': epubOf(),
    });
    const [plan, sums, list, notes, novel] = await runOn(inputs, save);
    for (const job of [plan, sums, list, notes, novel]) {
      assert.equal(job.status, 'done', job.error ?? '');
    }
    assert.equal(plan.note, LAID_OUT_AGAIN);
    assert.equal(sums.note, SHEETS_ON_PAGES);
    assert.equal(list.note, undefined);
    assert.equal(notes.note, WEB_PICTURES);
    assert.equal(novel.note, undefined);
    assert.deepEqual(listed(save), [
      'List.pdf',
      'Notes.pdf',
      'Novel.pdf',
      'Plan.pdf',
      'Sums.pdf',
    ]);
  });

  test('a page is printed on the paper chosen, else the Mac’s', async () => {
    const { save, inputs } = setup({ 'A.md': '# A' });
    const [mac] = await runOn(inputs, save);
    assert.equal(mac.status, 'done', mac.error ?? '');
    const [letter] = await runOn(inputs, save, { paper: 'Letter' });
    assert.equal(letter.status, 'done', letter.error ?? '');
    assert.deepEqual(printedOn, ['A4', 'Letter']);
    assert.equal(
      readFileSync(path.join(save, letter.outputs[0]), 'utf8').trim(),
      '%PDF-1.7 Letter',
    );
  });

  test('a file of a kind it doesn’t take fails plainly, and leaves nothing', async () => {
    const { save, inputs } = setup({ 'Notes.rst': 'Notes\n=====' });
    const [job] = await runOn(inputs, save);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, CANT_CONVERT);
    assert.deepEqual(listed(save), []);
  });

  test('the converter’s refusal is said in its words, and leaves nothing', async () => {
    setDocumentConverter({
      ...converter,
      toPdf: () =>
        Promise.reject(
          new DocumentConvertError('unreadable', 'This file is damaged.'),
        ),
    });
    const { save, inputs } = setup({ 'Broken.docx': 'x' });
    const [job] = await runOn(inputs, save);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'This file is damaged.');
    assert.deepEqual(listed(save), []);
  });
});

describe('the Documents toolkit', () => {
  test('isn’t needed to open the tool, or for files made with no download', async () => {
    const tool = bundledTools();
    assert.deepEqual(tool.requirements.get('convert-to-pdf'), []);
    const { save, inputs } = setup({ 'A.md': '# A', 'B.epub': epubOf() });
    const queue = queueFor(save, missing);
    const jobs = queue.run('convert-to-pdf', {
      files: inputs,
      links: [],
      values: {},
    });
    const done = await ended(queue, jobs);
    assert.deepEqual(
      done.map(({ status }) => status),
      ['done', 'done'],
    );
  });

  test('a file that needs it, while it isn’t installed, is offered it, and nothing starts', () => {
    const runs: Record<string, string>[] = [
      { 'Plan.docx': 'office' },
      { 'A.md': '# A', 'Deck.pptx': 'office' },
    ];
    for (const files of runs) {
      const { save, inputs } = setup(files);
      const queue = queueFor(save, missing);
      assert.throws(
        () =>
          queue.run('convert-to-pdf', { files: inputs, links: [], values: {} }),
        (error: unknown) =>
          error instanceof ToolkitMissingError &&
          error.toolkit === 'documents' &&
          !error.update,
      );
      assert.deepEqual(queue.list(), []);
      assert.deepEqual(asked, []);
    }
  });

  test('is asked for by the files that need it, as a page and the launcher ask', () => {
    assert.deepEqual(
      toolkitsForFiles(manifest.requiresFor, ['A.md', 'B.EPUB']),
      [],
    );
    assert.deepEqual(
      toolkitsForFiles(manifest.requiresFor, ['A.md', 'B.DOCX']),
      ['documents'],
    );
    assert.deepEqual(programToolkits(handler, ['Sums.csv']), ['documents']);
    assert.deepEqual(programToolkits(handler, ['Page.html']), []);
    assert.deepEqual(handler.programs?.({ paper: 'A4' }, ['/a/Deck.ppt']), [
      { toolkit: 'documents', name: 'office-convert' },
    ]);
  });
});

describe('cancelling half way', () => {
  test('stops the Office document converter, and leaves nothing', async () => {
    let started: () => void = () => {};
    const going = new Promise<void>((resolve) => (started = resolve));
    setDocumentConverter({
      ...converter,
      toPdf: (_input, out, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          // Half made, as the converter would leave it.
          writeFileSync(out, '%PDF-1.7 half');
          started();
          signal?.addEventListener('abort', () =>
            reject(new DocumentConvertError('cancelled', 'Cancelled.')),
          );
        }),
    });
    const { save, inputs } = setup({ 'Plan.docx': 'office' });
    const queue = queueFor(save);
    const jobs = queue.run('convert-to-pdf', {
      files: inputs,
      links: [],
      values: {},
    });
    const done = ended(queue, jobs);
    await going;
    queue.cancel(jobs[0].id);
    const [job] = await done;
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(listed(save), []);
  });

  test('stops a page being printed, and leaves nothing', async () => {
    let started: () => void = () => {};
    const going = new Promise<void>((resolve) => (started = resolve));
    loading = (signal) =>
      new Promise((_resolve, reject) => {
        started();
        signal.addEventListener('abort', () => reject(new Error('Closed')));
      });
    const { save, inputs } = setup({ 'Notes.md': '# Notes' });
    const queue = queueFor(save);
    const jobs = queue.run('convert-to-pdf', {
      files: inputs,
      links: [],
      values: {},
    });
    const done = ended(queue, jobs);
    await going;
    queue.cancel(jobs[0].id);
    const [job] = await done;
    assert.equal(job.status, 'cancelled');
    assert.deepEqual(printedOn, []);
    assert.deepEqual(listed(save), []);
  });

  test('a run of several stops the one under way and those waiting', async () => {
    let started: () => void = () => {};
    const going = new Promise<void>((resolve) => (started = resolve));
    setDocumentConverter({
      ...converter,
      toPdf: (_input, _out, { signal } = {}) =>
        new Promise((_resolve, reject) => {
          started();
          const stop = () =>
            reject(new DocumentConvertError('cancelled', 'Cancelled.'));
          // One that starts once cancelled stops at once, as the real
          // converter does.
          if (signal?.aborted) stop();
          signal?.addEventListener('abort', stop);
        }),
    });
    const { save, inputs } = setup({
      'A.docx': 'office',
      'B.docx': 'office',
      'C.docx': 'office',
      'D.docx': 'office',
      'E.docx': 'office',
    });
    const queue = queueFor(save);
    const jobs = queue.run('convert-to-pdf', {
      files: inputs,
      links: [],
      values: {},
    });
    const done = ended(queue, jobs);
    await going;
    for (const job of jobs) queue.cancel(job.id);
    const all = await done;
    assert.ok(all.every(({ status }) => status === 'cancelled'));
    assert.deepEqual(listed(save), []);
  });
});

describe('the launcher', () => {
  const facts = (name: string): HeldFacts => ({
    name,
    ext: name.split('.').pop()!.toLowerCase(),
    kind: 'document',
    count: 1,
  });
  const offered = (name: string) =>
    (launch.choices ?? [])
      .filter((choice) => !choice.pointless?.(facts(name)))
      .map(({ title }) => title);

  test('passes the checks', () => {
    assert.deepEqual(checkLaunch(options, launch), []);
  });

  test('offers the one row for the kind of document held', () => {
    assert.deepEqual(offered('Plan.docx'), ['Convert Word to PDF']);
    assert.deepEqual(offered('Deck.PPTX'), ['Convert PowerPoint to PDF']);
    assert.deepEqual(offered('Sums.xlsx'), ['Convert Excel to PDF']);
    assert.deepEqual(offered('Notes.md'), ['Convert Markdown to PDF']);
    assert.deepEqual(offered('Novel.epub'), ['Convert EPUB to PDF']);
    assert.deepEqual(offered('Strip.cbt'), ['Convert Comic to PDF']);
    // Every file it takes has a row.
    for (const ext of manifest.extensions!) {
      assert.equal(offered(`A.${ext}`).length, 1, ext);
    }
  });

  test('each row is found by its common conversion', () => {
    const words = (id: string) =>
      launch.choices?.find((choice) => choice.id === id)?.words ?? [];
    assert.ok(words('word').includes('word to pdf'));
    assert.ok(words('powerpoint').includes('powerpoint to pdf'));
    assert.ok(words('excel').includes('excel to pdf'));
    assert.ok(words('markdown').includes('markdown to pdf'));
    assert.ok(words('epub').includes('epub to pdf'));
  });

  test('is offered for the documents it takes, and not others', () => {
    const tools = [
      {
        id: manifest.id,
        name: manifest.name,
        accepts: manifest.accepts!,
        extensions: manifest.extensions!,
      },
    ];
    const offers = (name: string) =>
      toolsForKinds(['document'], tools, [], {}, 0, [name]).map(({ id }) => id);
    assert.deepEqual(offers('Plan.docx'), ['convert-to-pdf']);
    assert.deepEqual(offers('Notes.md'), ['convert-to-pdf']);
    assert.deepEqual(offers('Notes.rst'), []);
    assert.deepEqual(offers('Page.xps'), []);
  });
});
