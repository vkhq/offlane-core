// SPDX-License-Identifier: GPL-3.0-or-later
// Add Page Numbers and Add Watermark: what each makes of its choices, what
// its main button says and why it is off, and its handler through the
// queue with the job it asks for caught: a picture sent beside the run, a
// picture made over and let go of, and what a hostile page might send.
// Documents and pictures are made up.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import sharp from 'sharp';

import { setImageRunner } from '../../../src/images/pool';
import type { ImageOp } from '../../../src/images/plan';
import { setPdfJobs } from '../../../src/pdf/pool';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { type PdfJob, checkJob } from '../../../shared/pdf/jobs';
import {
  FIRST_NUMBERS,
  FIRST_WATERMARK,
  STAMP_UNREADABLE,
  stampWork,
} from '../../../shared/pdf/stamp';
import type { ToolJob } from '../../../shared/tools';
import numbersHandler from '../../../tools/pdf/add-page-numbers/handler';
import {
  NOTHING_TO_NUMBER,
  doneWords as numbersDone,
  mainLabel as numbersLabel,
  nameFor as numbersName,
  readNumbers,
  runValues as numbersValues,
  saveReason as numbersReason,
  sizeName,
  styleChoices,
} from '../../../tools/pdf/add-page-numbers/work';
import watermarkHandler from '../../../tools/pdf/add-watermark/handler';
import {
  ANGLES,
  FIRST_CHOICE,
  NOT_A_PICTURE,
  NO_PAGES,
  NO_PICTURE,
  NO_WORDS,
  STRENGTHS,
  doneWords as watermarkDone,
  mainLabel as watermarkLabel,
  nameFor as watermarkName,
  readChoice,
  runValues as watermarkValues,
  saveReason as watermarkReason,
  watermarkOf,
} from '../../../tools/pdf/add-watermark/work';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'stamp-tools-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => {
  setPdfJobs(null);
  setImageRunner(null);
});

describe('Add Page Numbers', () => {
  test('reads what the tab kept, or starts as first offered', () => {
    assert.deepEqual(readNumbers(null), FIRST_NUMBERS);
    assert.deepEqual(
      readNumbers({ ...FIRST_NUMBERS, spot: 'nowhere' }),
      FIRST_NUMBERS,
    );
    const kept = { ...FIRST_NUMBERS, spot: 'top-right', start: 3 };
    assert.deepEqual(readNumbers(kept), kept);
    assert.deepEqual(readNumbers(FIRST_WATERMARK), FIRST_NUMBERS);
  });

  test('offers each style by how the first page would look', () => {
    assert.deepEqual(styleChoices(FIRST_NUMBERS, 12), [
      ['plain', '1'],
      ['page', 'Page 1'],
      ['of', '1 of 12'],
      ['page-of', 'Page 1 of 12'],
    ]);
    // The cover left out, counting from 3: "3 of 13".
    assert.deepEqual(
      styleChoices({ start: 3, skipFirst: true }, 12).map(([, words]) => words),
      ['3', 'Page 3', '3 of 13', 'Page 3 of 13'],
    );
    assert.equal(sizeName(9), 'small');
    assert.equal(sizeName(14), 'large');
    assert.equal(sizeName(12), 'medium');
  });

  test('counts the pages numbered on its button', () => {
    assert.equal(numbersLabel(FIRST_NUMBERS, null), 'Add Page Numbers');
    assert.equal(numbersLabel(FIRST_NUMBERS, 12), 'Number 12 Pages');
    assert.equal(numbersLabel(FIRST_NUMBERS, 1), 'Number 1 Page');
    const skip = { ...FIRST_NUMBERS, skipFirst: true };
    assert.equal(numbersLabel(skip, 12), 'Number 11 Pages');
    assert.equal(numbersLabel(skip, 1), 'Add Page Numbers');
    assert.equal(numbersReason(skip, 1), NOTHING_TO_NUMBER);
    assert.equal(numbersReason(skip, 2), '');
    assert.equal(numbersDone(skip, 12), '11 pages numbered');
    assert.equal(numbersDone(FIRST_NUMBERS, 1), '1 page numbered');
    assert.equal(numbersName('Lease.PDF'), 'Lease-numbered');
  });
});

describe('Add Watermark', () => {
  test('reads what the tab kept, each part on its own', () => {
    assert.deepEqual(readChoice(undefined), FIRST_CHOICE);
    assert.deepEqual(
      readChoice({ ...FIRST_CHOICE, angle: 33, strength: 7, size: 'huge' }),
      FIRST_CHOICE,
    );
    assert.deepEqual(readChoice({ mode: 'picture', angle: -90 }), {
      ...FIRST_CHOICE,
      mode: 'picture',
      angle: -90,
    });
    assert.deepEqual(
      readChoice({ text: 'x'.repeat(101) }).text,
      FIRST_CHOICE.text,
    );
    assert.deepEqual(ANGLES.at(0), -90);
    assert.deepEqual(ANGLES.at(-1), 90);
    assert.ok(ANGLES.includes(45) && ANGLES.includes(0));
    assert.deepEqual([STRENGTHS[0], STRENGTHS.at(-1)], [5, 100]);
  });

  test('makes a watermark of its words, its picture and its pages', () => {
    const words = watermarkOf({ ...FIRST_CHOICE, text: '  Top\nSecret ' }, 5);
    assert.ok('watermark' in words);
    assert.equal(words.watermark.text, 'Top Secret');
    assert.equal(words.watermark.pages, null);
    assert.equal(words.watermark.opacity, 0.2);

    const picture = watermarkOf({ ...FIRST_CHOICE, mode: 'picture' }, 5);
    assert.ok('watermark' in picture);
    assert.equal(picture.watermark.text, '');

    const some = watermarkOf(
      { ...FIRST_CHOICE, pages: 'chosen', range: '4, 1-2, last' },
      5,
    );
    assert.ok('watermark' in some);
    assert.deepEqual(some.watermark.pages, [0, 1, 3, 4]);

    // A PDF's own labels are read first.
    const labelled = watermarkOf(
      { ...FIRST_CHOICE, pages: 'chosen', range: 'ii' },
      4,
      ['i', 'ii', '1', '2'],
    );
    assert.ok('watermark' in labelled);
    assert.deepEqual(labelled.watermark.pages, [1]);
  });

  test('says why its button is off', () => {
    assert.equal(
      watermarkReason({ ...FIRST_CHOICE, text: '  ' }, 3, false),
      NO_WORDS,
    );
    assert.equal(
      watermarkReason({ ...FIRST_CHOICE, mode: 'picture' }, 3, false),
      NO_PICTURE,
    );
    assert.equal(
      watermarkReason({ ...FIRST_CHOICE, mode: 'picture' }, 3, true),
      '',
    );
    assert.equal(
      watermarkReason(
        { ...FIRST_CHOICE, pages: 'chosen', range: '' },
        3,
        false,
      ),
      NO_PAGES,
    );
    assert.match(
      watermarkReason(
        { ...FIRST_CHOICE, pages: 'chosen', range: '9' },
        3,
        false,
      ),
      /\S/,
    );
    assert.equal(watermarkReason(FIRST_CHOICE, 3, false), '');
  });

  test('counts the pages on its button', () => {
    const all = watermarkOf(FIRST_CHOICE, 12);
    assert.ok('watermark' in all);
    assert.equal(
      watermarkLabel(all.watermark, 12),
      'Add Watermark to 12 Pages',
    );
    assert.equal(watermarkLabel(null, 12), 'Add Watermark');
    assert.equal(watermarkLabel(all.watermark, null), 'Add Watermark');
    const one = watermarkOf(
      { ...FIRST_CHOICE, pages: 'chosen', range: '2' },
      12,
    );
    assert.ok('watermark' in one);
    assert.equal(watermarkLabel(one.watermark, 12), 'Add Watermark to 1 Page');
    assert.equal(watermarkDone(one.watermark, 12), '1 page watermarked');
    assert.equal(watermarkName('Lease.pdf'), 'Lease-watermarked');
  });
});

// The handlers, through the queue.

/** A job runner that makes a result, keeping each job. */
function catchJobs() {
  const jobs: PdfJob[] = [];
  setPdfJobs({
    run: async (job, { dir }) => {
      assert.ok(checkJob(job), 'a job the worker would take');
      jobs.push(job);
      const file = path.join(dir, 'stamped.pdf');
      writeFileSync(file, '%PDF-1.7 made up');
      return { files: [file] };
    },
  });
  return jobs;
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

let cases = 0;
async function runTool(
  id: 'add-page-numbers' | 'add-watermark',
  values: Record<string, unknown>,
  attachments?: Record<string, string>,
) {
  const at = path.join(root, `case-${cases++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, 'Lease.pdf');
  writeFileSync(input, await made.text(3));
  const handler = id === 'add-page-numbers' ? numbersHandler : watermarkHandler;
  const queue = new ToolQueue({
    handlers: new Map([[id, handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const [job] = queue.run(id, {
    files: [input],
    links: [],
    values,
    ...(attachments && { attachments }),
  });
  return { job: await ended(queue, job.id), save, input };
}

describe('saving numbered and watermarked copies', () => {
  test('page numbers go to the job as chosen, the copy named after the PDF', async () => {
    const jobs = catchJobs();
    const numbers = {
      ...FIRST_NUMBERS,
      spot: 'top-right' as const,
      skipFirst: true,
    };
    const { job, save, input } = await runTool(
      'add-page-numbers',
      numbersValues(numbers, ''),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(jobs, [{ kind: 'stamp', input, stamp: numbers }]);
    assert.deepEqual(readdirSync(save), ['Lease-numbered.pdf']);
  });

  test('a watermark’s words go to the job, and a picture sent with them is left out', async () => {
    const jobs = catchJobs();
    const logo = path.join(root, 'logo.png');
    writeFileSync(
      logo,
      await sharp({
        create: { width: 4, height: 2, channels: 4, background: '#f00' },
      })
        .png()
        .toBuffer(),
    );
    const { job, save } = await runTool(
      'add-watermark',
      watermarkValues(FIRST_WATERMARK, 'Lease draft'),
      { picture: logo },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.equal(jobs.length, 1);
    assert.ok(jobs[0].kind === 'stamp');
    assert.deepEqual(jobs[0].stamp, FIRST_WATERMARK);
    assert.equal(jobs[0].picture, undefined);
    assert.deepEqual(readdirSync(save), ['Lease draft.pdf']);
  });

  test('a PNG picture goes to the job as it is', async () => {
    const jobs = catchJobs();
    const logo = path.join(root, 'logo-as-is.png');
    writeFileSync(
      logo,
      await sharp({
        create: { width: 4, height: 2, channels: 4, background: '#f00' },
      })
        .png()
        .toBuffer(),
    );
    const stamp = { ...FIRST_WATERMARK, text: '' };
    const { job } = await runTool('add-watermark', watermarkValues(stamp, ''), {
      picture: logo,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.ok(jobs[0].kind === 'stamp');
    assert.equal(jobs[0].picture, logo);
  });

  test('another kind of picture is made a PNG first, and that copy let go of', async () => {
    const ops: ImageOp[] = [];
    let madeFile = '';
    setImageRunner({
      run: async (job) => {
        ops.push(job.op as ImageOp);
        madeFile = path.join(job.dir, 'made.png');
        writeFileSync(madeFile, 'made');
        return { file: madeFile, ext: 'png' };
      },
    });
    const jobs = catchJobs();
    const photo = path.join(root, 'photo.jpg');
    writeFileSync(
      photo,
      await sharp({
        create: { width: 4, height: 2, channels: 3, background: '#0f0' },
      })
        .jpeg()
        .toBuffer(),
    );
    const stamp = { ...FIRST_WATERMARK, text: '' };
    const { job, save } = await runTool(
      'add-watermark',
      watermarkValues(stamp, ''),
      {
        picture: photo,
      },
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(ops, [{ kind: 'convert', format: 'png' }]);
    assert.ok(jobs[0].kind === 'stamp');
    assert.equal(jobs[0].picture, madeFile);
    assert.equal(existsSync(madeFile), false);
    assert.deepEqual(readdirSync(save), ['Lease-watermarked.pdf']);
  });

  test('a camera RAW picture is made a PNG by the image worker, never taken as it is', async () => {
    const ops: { op: ImageOp; input: string }[] = [];
    setImageRunner({
      run: async (job) => {
        ops.push({ op: job.op as ImageOp, input: job.input });
        const file = path.join(job.dir, 'made.png');
        writeFileSync(file, 'made');
        return { file, ext: 'png', note: 'Made with LibRaw.' };
      },
    });
    const jobs = catchJobs();
    // A CR3, which has a mark of its own and was once no picture at all.
    const cr3 = new Uint8Array(1024);
    cr3.set([0, 0, 0, 24, ...Buffer.from('ftypcrx '), 0, 0, 0, 1]);
    const raw = path.join(root, 'IMG_0001.CR3');
    writeFileSync(raw, cr3);
    const stamp = { ...FIRST_WATERMARK, text: '' };
    const { job } = await runTool('add-watermark', watermarkValues(stamp, ''), {
      picture: raw,
    });
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(ops, [
      { op: { kind: 'convert', format: 'png' }, input: raw },
    ]);
    assert.ok(jobs[0].kind === 'stamp');
    assert.notEqual(jobs[0].picture, raw);
    // How the worker made it is said with the result.
    assert.ok(job.note?.startsWith('Made with LibRaw.'), String(job.note));
  });

  test('a picture watermark without a picture, or with a file that isn’t one, fails plainly', async () => {
    const jobs = catchJobs();
    const stamp = { ...FIRST_WATERMARK, text: '' };
    const none = await runTool('add-watermark', watermarkValues(stamp, ''));
    assert.equal(none.job.status, 'failed');
    assert.equal(none.job.error, NO_PICTURE);
    const notes = path.join(root, 'notes.png');
    writeFileSync(notes, 'just words');
    const wrong = await runTool('add-watermark', watermarkValues(stamp, ''), {
      picture: notes,
    });
    assert.equal(wrong.job.status, 'failed');
    assert.equal(wrong.job.error, NOT_A_PICTURE);
    assert.deepEqual(jobs, []);
    assert.deepEqual(readdirSync(wrong.save), []);
  });

  test('what a hostile page sends is turned away before any job', async () => {
    const jobs = catchJobs();
    const hostile: Record<string, unknown>[] = [
      { stamp: '' },
      { stamp: '{' },
      { stamp: JSON.stringify({ ...FIRST_NUMBERS, size: 1e9 }) },
      { stamp: JSON.stringify({ ...FIRST_NUMBERS, start: -5 }) },
      // Each tool takes only its own kind.
      { stamp: stampWork(FIRST_WATERMARK) },
    ];
    for (const values of hostile) {
      const { job } = await runTool('add-page-numbers', values);
      assert.equal(job.status, 'failed');
      assert.equal(job.error, STAMP_UNREADABLE);
    }
    for (const values of [
      { stamp: stampWork(FIRST_NUMBERS) },
      { stamp: JSON.stringify({ ...FIRST_WATERMARK, pages: [-1] }) },
      { stamp: JSON.stringify({ ...FIRST_WATERMARK, opacity: 0 }) },
    ]) {
      const { job } = await runTool('add-watermark', values);
      assert.equal(job.status, 'failed');
      assert.equal(job.error, STAMP_UNREADABLE);
    }
    assert.deepEqual(jobs, []);
  });
});
