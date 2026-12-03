import assert from 'node:assert/strict';
import {
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { runJob } from '../../../src/pdf/worker/dispatch';
import { loadEngine } from '../../../src/pdf/worker/engine';
import { openWhole, refuseBigPlan } from '../../../src/pdf/worker/room';
import { GONE } from '../../../src/pdf/worker/source';
import { warmUp } from '../../../src/pdf/worker/warm';
import { MAX_SAVE_BYTES, TOO_BIG_TO_SAVE } from '../../../shared/pdf/desk';
import type { PdfJob } from '../../../shared/pdf/jobs';
import type { PagePlan, PlanPage } from '../../../shared/pdf/plan';
import {
  BLANK_PAGE_BYTES,
  partBytes,
  planTooBig,
} from '../../../shared/pdf/room';
import * as made from './documents';

const MB = 1024 * 1024;

const plan = (...parts: PlanPage[][]): PagePlan => ({
  v: 1,
  parts: parts.map((pages, at) => ({ name: `Part ${at + 1}`, pages })),
});

describe('how big a save would be', () => {
  test('a part is an even share of each file for each page it uses', () => {
    const files = [
      { bytes: 1_000, pages: 10 },
      { bytes: 500, pages: 5 },
    ];
    assert.deepEqual(
      partBytes(
        plan(
          [0, 1, 2, 3, 4].map((page): PlanPage => ['p', 0, page, 0]),
          [
            ['p', 1, 0, 0],
            ['p', 0, 9, 90],
          ],
        ),
        files,
      ),
      [500, 200],
    );
  });

  test('a page used twice counts once, and a blank page a little', () => {
    const files = [{ bytes: 1_000, pages: 10 }];
    assert.deepEqual(
      partBytes(
        plan([
          ['p', 0, 1, 0],
          ['p', 0, 1, 180],
          ['b', 595, 842],
        ]),
        files,
      ),
      [100 + BLANK_PAGE_BYTES],
    );
  });

  test('a file not given is endless; one with no pages counts whole', () => {
    assert.deepEqual(
      partBytes(plan([['p', 1, 0, 0]]), [{ bytes: 9, pages: 1 }]),
      [Infinity],
    );
    assert.deepEqual(
      partBytes(plan([['p', 0, 0, 0]]), [{ bytes: 9, pages: 0 }]),
      [9],
    );
    assert.deepEqual(
      partBytes(plan([['p', 0, 0, 0]]), [{ bytes: NaN, pages: 1 }]),
      [0],
    );
  });

  test('a save is too big only past the limit, in any one part', () => {
    const files = [{ bytes: MAX_SAVE_BYTES * 2, pages: 2 }];
    const one: PlanPage[] = [['p', 0, 0, 0]];
    const both: PlanPage[] = [...one, ['p', 0, 1, 0]];
    assert.equal(planTooBig(plan(one), files), false);
    assert.equal(planTooBig(plan(one, one), files), false);
    assert.equal(planTooBig(plan(one, both), files), true);
    assert.equal(planTooBig(plan([['p', 3, 0, 0]]), files), true);
  });
});

/** A folder of its own, reached as macOS reaches its temporary folder. */
let dir = '';
/** A real PDF of two empty pages, made over `bigBytes` by a stream no page
 *  uses. The stream is left as a hole in the file, so the file takes
 *  almost nothing on disk. */
let bigPdf = '';
const bigBytes = 310 * MB;
/** Not a PDF at all, and over the limit: a job that opened it would say it
 *  can't be read, so one that says it is too big never opened it. */
let bigJunk = '';
let small = '';

async function writeHollowPdf(file: string) {
  const handle = await open(file, 'w');
  try {
    let at = 0;
    const offsets: number[] = [];
    const put = async (text: string) => {
      const bytes = Buffer.from(text, 'latin1');
      await handle.write(bytes, 0, bytes.length, at);
      at += bytes.length;
    };
    const object = (n: number, body: string) => {
      offsets[n] = at;
      return put(`${n} 0 obj\n${body}\nendobj\n`);
    };
    await put('%PDF-1.7\n');
    await object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    await object(2, '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>');
    await object(3, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>');
    await object(4, '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>');
    offsets[5] = at;
    await put(`5 0 obj\n<< /Length ${bigBytes} >>\nstream\n`);
    at += bigBytes;
    await put('\nendstream\nendobj\n');
    const table = at;
    let xref = 'xref\n0 6\n0000000000 65535 f \n';
    for (let n = 1; n <= 5; n++)
      xref += `${String(offsets[n]).padStart(10, '0')} 00000 n \n`;
    await put(
      `${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${table}\n%%EOF\n`,
    );
  } finally {
    await handle.close();
  }
}

before(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'pdf-room-')));
  bigPdf = path.join(dir, 'big.pdf');
  await writeHollowPdf(bigPdf);
  bigJunk = path.join(dir, 'junk.pdf');
  const junk = await open(bigJunk, 'w');
  try {
    await junk.write('Not a PDF.', MAX_SAVE_BYTES + 1);
  } finally {
    await junk.close();
  }
  small = path.join(dir, 'small.pdf');
  await writeFile(small, await made.text(3));
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('jobs refuse what would be too big before they start', () => {
  test('a whole file over the limit is turned away without being opened', async () => {
    await assert.rejects(openWhole(bigJunk, ''), {
      message: TOO_BIG_TO_SAVE,
    });
    const pdf = await openWhole(small, '');
    try {
      assert.equal(pdf.countPages(), 3);
    } finally {
      pdf.destroy();
    }
  });

  test('a plan is weighed against the files it uses', async () => {
    // Half of the file: under the limit.
    await refuseBigPlan(plan([['p', 0, 1, 0]]), [bigPdf], []);
    // All of it, or half of it from two inputs, in one part: over.
    await assert.rejects(
      refuseBigPlan(
        plan([
          ['p', 0, 0, 0],
          ['p', 0, 1, 0],
        ]),
        [bigPdf],
        [],
      ),
      { message: TOO_BIG_TO_SAVE },
    );
    await assert.rejects(
      refuseBigPlan(
        plan([
          ['p', 0, 0, 0],
          ['p', 1, 1, 0],
        ]),
        [bigPdf, bigPdf],
        [],
      ),
      { message: TOO_BIG_TO_SAVE },
    );
    // An input the plan doesn't use isn't opened at all.
    await refuseBigPlan(plan([['p', 1, 0, 0]]), [bigJunk, small], []);
    // One that is gone says so, as the work would.
    await assert.rejects(
      refuseBigPlan(plan([['p', 0, 0, 0]]), [path.join(dir, 'gone.pdf')], []),
      { message: GONE },
    );
  });

  test('saving pages that would be too big makes nothing', async () => {
    const out = await mkdtemp(path.join(dir, 'job-'));
    const job: PdfJob = {
      kind: 'pages',
      inputs: [bigPdf],
      plan: plan(
        [['p', 0, 0, 0]],
        [
          ['p', 0, 0, 0],
          ['p', 0, 1, 0],
        ],
      ),
      keep: { outline: true, perFile: false, fields: true },
    };
    await assert.rejects(
      runJob(job, {
        dir: out,
        secrets: {},
        signal: new AbortController().signal,
        progress: () => {},
      }),
      { message: TOO_BIG_TO_SAVE },
    );
    assert.deepEqual(await readdir(out), []);
  });

  test('every job that saves a whole file again refuses one too big', async () => {
    const input = bigJunk;
    const jobs: { job: PdfJob; secrets?: { set: string } }[] = [
      {
        job: {
          kind: 'lock',
          input,
          limits: { print: true, copy: true, edit: true },
        },
        secrets: { set: 'Made Up Password' },
      },
      { job: { kind: 'unlock', input } },
      { job: { kind: 'place', input, things: [], fields: [], flatten: false } },
      { job: { kind: 'crop', input, pages: [0], box: [0, 0, 100, 100] } },
      {
        job: {
          kind: 'stamp',
          input,
          stamp: {
            kind: 'numbers',
            spot: 'bottom',
            style: 'plain',
            start: 1,
            skipFirst: false,
            size: 11,
          },
        },
      },
      {
        job: { kind: 'redact', input, marks: [{ page: 0, box: [0, 0, 9, 9] }] },
      },
      {
        job: {
          kind: 'remove-metadata',
          input,
          choice: {
            author: true,
            title: true,
            software: true,
            dates: true,
            other: true,
            attachments: true,
            comments: true,
          },
        },
      },
    ];
    for (const { job, secrets = {} } of jobs) {
      const out = await mkdtemp(path.join(dir, 'job-'));
      await assert.rejects(
        runJob(job, {
          dir: out,
          secrets,
          signal: new AbortController().signal,
          progress: () => {},
        }),
        { message: TOO_BIG_TO_SAVE },
        job.kind,
      );
      assert.deepEqual(await readdir(out), [], job.kind);
    }
  });
});

describe('a new reader', () => {
  test('draws a page of its own before its first, and never throws', async () => {
    const engine = await loadEngine();
    assert.doesNotThrow(() => warmUp(engine));
  });
});
