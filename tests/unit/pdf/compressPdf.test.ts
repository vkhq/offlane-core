// Compress PDF from end to end: what is chosen on its page, read as the
// handler reads it, and runs through the queue with the real job worker in
// this process, over the real engine. Also what PDF to Images' page says of
// the pictures it will make, which must match what its job makes.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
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

import { PdfJobs, type WorkerHandle, setPdfJobs } from '../../../src/pdf/pool';
import { pdfSecrets } from '../../../src/pdf/secrets';
import { pixelSize } from '../../../src/pdf/worker/pictures';
import { serveJob } from '../../../src/pdf/worker/serve';
import { ToolQueue, type ToolHandler } from '../../../src/tools/queue';
import { localOwner } from '../../../shared/core/owner';
import {
  ALREADY_SMALL,
  COMPRESS_PRESETS,
  MAX_TARGET,
  MIN_TARGET,
} from '../../../shared/pdf/compress';
import type { PdfJob } from '../../../shared/pdf/jobs';
import { type ToolJob, withoutSecrets } from '../../../shared/tools';
import {
  DEFAULT_TITLE,
  PRESET_TITLES,
  TARGET_OUT_OF_RANGE,
  TARGET_UNREADABLE,
  addSizes,
  nothingToSave,
  parseTarget,
  presetOf,
  savingLine,
  targetGuess,
  targetLine,
  titleOf,
} from '../../../tools/pdf/compress-pdf/choices';
import handler from '../../../tools/pdf/compress-pdf/handler';
import { options } from '../../../tools/pdf/compress-pdf/options';
import {
  LONGEST_SIDE,
  picturePixels,
  picturesOf,
} from '../../../tools/pdf/pdf-to-images/choices';
import * as made from './documents';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'compress-pdf-')));
after(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => setPdfJobs(null));

const MB = 1024 * 1024;

describe('choices on the page', () => {
  test('each preset by its title, Balanced first chosen', () => {
    assert.deepEqual(PRESET_TITLES, ['Smaller', 'Balanced', 'Best Quality']);
    assert.equal(DEFAULT_TITLE, 'Balanced');
    assert.equal(options.preset.value, 'Balanced');
    assert.equal(presetOf('Best Quality'), 'best');
    assert.equal(presetOf('Smaller'), 'smaller');
    assert.equal(titleOf('balanced'), 'Balanced');
    for (const title of ['best', 'toString', '', null, 3]) {
      assert.equal(presetOf(title), null, String(title));
    }
  });

  test('a size to aim under, as people type it', () => {
    const bytes = (text: unknown) => {
      const read = parseTarget(text);
      return read.ok ? read.bytes : read.message;
    };
    assert.equal(bytes(''), null);
    assert.equal(bytes('   '), null);
    assert.equal(bytes('5 MB'), 5 * MB);
    assert.equal(bytes('5mb'), 5 * MB);
    assert.equal(bytes('5'), 5 * MB);
    assert.equal(bytes('1,5 MB'), 1.5 * MB);
    assert.equal(bytes('.5 GB'), 512 * MB);
    assert.equal(bytes('800 KB'), 800 * 1024);
    assert.equal(bytes('800k'), 800 * 1024);
    for (const text of [
      'five',
      '5 MiB',
      '-5 MB',
      '5 MB please',
      '1e3',
      '5..2',
    ]) {
      assert.equal(bytes(text), TARGET_UNREADABLE, text);
    }
    for (const text of ['9 KB', '0', '2 GB', '100000000']) {
      assert.equal(bytes(text), TARGET_OUT_OF_RANGE, text);
    }
    assert.equal(bytes(`${MIN_TARGET} bytes`), MIN_TARGET);
    assert.equal(bytes(`${MAX_TARGET} b`), MAX_TARGET);
    assert.equal(bytes('9'.repeat(41)), TARGET_UNREADABLE);
  });

  test('a likely size is said with its saving, or that it can’t shrink', () => {
    assert.equal(savingLine(10 * MB, 4 * MB), 'About 4.0 MB · 60% smaller');
    assert.equal(savingLine(1000 * 1024, 990 * 1024), ALREADY_SMALL);
    assert.equal(savingLine(100 * 1024, 120 * 1024), ALREADY_SMALL);
    // Never "100% smaller", nor "0% smaller".
    assert.match(savingLine(10 * MB, 10), /99% smaller/);
  });

  test('aiming under a size names the best looking preset that gets there', () => {
    const sizes = { smaller: 2 * MB, balanced: 4 * MB, best: 8 * MB };
    assert.deepEqual(targetGuess(sizes, 10 * MB), {
      preset: 'best',
      bytes: 8 * MB,
    });
    assert.deepEqual(targetGuess(sizes, 5 * MB), {
      preset: 'balanced',
      bytes: 4 * MB,
    });
    assert.equal(targetGuess(sizes, MB), null);
    assert.equal(
      targetLine(targetGuess(sizes, 5 * MB), 5 * MB),
      'Likely Balanced, about 4.0 MB.',
    );
    assert.match(targetLine(null, MB), /may not get under 1\.0 MB/);
    assert.deepEqual(addSizes([sizes, sizes]), {
      smaller: 4 * MB,
      balanced: 8 * MB,
      best: 16 * MB,
    });
    assert.equal(nothingToSave(10 * MB, sizes), false);
    assert.equal(
      nothingToSave(2 * MB, {
        smaller: 2 * MB,
        balanced: 2 * MB,
        best: 2 * MB,
      }),
      true,
    );
  });

  test('the password option never keeps a password', () => {
    const values = { preset: 'Smaller', target: '', password: 'Zanzibar' };
    assert.deepEqual(withoutSecrets(options, values), {
      preset: 'Smaller',
      target: '',
    });
  });
});

/** A worker whose code runs in this process, with every message copied as
 *  it would be between processes. */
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
function useWorkers() {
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
function setup(bytes: Uint8Array, name = 'Scan.pdf') {
  const at = path.join(root, `case-${places++}`);
  const save = path.join(at, 'save');
  mkdirSync(save, { recursive: true });
  const input = path.join(at, name);
  writeFileSync(input, bytes);
  return { save, input };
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

async function runTool(
  input: string,
  save: string,
  values: Record<string, unknown> = {},
) {
  const queue = new ToolQueue({
    handlers: new Map([['compress-pdf', handler as ToolHandler]]),
    getFfmpeg: () => null,
    getOutputDir: () => save,
  });
  const [job] = queue.run('compress-pdf', {
    files: [input],
    links: [],
    values,
  });
  return ended(queue, job.id);
}

describe('Compress PDF', () => {
  test('saves a smaller copy beside the others, and leaves the PDF be', async () => {
    const jobs = useWorkers();
    const bytes = await made.scan(2);
    const { input, save } = setup(bytes);
    const done = await runTool(input, save, { preset: 'Smaller', target: '' });
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(save), ['Scan-compressed.pdf']);
    assert.ok(
      statSync(path.join(save, 'Scan-compressed.pdf')).size < bytes.length,
    );
    assert.deepEqual(readFileSync(input), Buffer.from(bytes));
    assert.deepEqual(jobs, [
      { kind: 'compress', input, preset: COMPRESS_PRESETS.smaller },
    ]);
  });

  test('a PDF that can’t get smaller makes no file, and says so', async () => {
    useWorkers();
    // Scanned at about the dots Best Quality keeps, and packed already.
    const { input, save } = setup(await made.scan(1));
    const done = await runTool(input, save, { preset: 'Best Quality' });
    assert.equal(done.status, 'done', done.error ?? '');
    assert.equal(done.note, ALREADY_SMALL);
    assert.deepEqual(readdirSync(save), []);
  });

  test('a size to aim under goes to the job', async () => {
    const jobs = useWorkers();
    const { input, save } = setup(await made.scan(2));
    const done = await runTool(input, save, {
      preset: 'Balanced',
      target: '200 KB',
    });
    assert.equal(done.status, 'done', done.error ?? '');
    const [job] = jobs;
    assert.ok(job.kind === 'compress');
    assert.equal(job.target, 200 * 1024);
  });

  test('a size that can’t be read starts no job', async () => {
    const jobs = useWorkers();
    const { input, save } = setup(await made.scan(1));
    const unreadable = await runTool(input, save, { target: 'small' });
    assert.equal(unreadable.status, 'failed');
    assert.equal(unreadable.error, TARGET_UNREADABLE);
    assert.deepEqual(jobs, []);
  });

  test('a locked PDF is opened with the password its ticket names', async () => {
    useWorkers();
    const password = 'Grüße, “friend”';
    const { input, save } = setup(await made.locked(password), 'Locked.pdf');
    const secrets = pdfSecrets();
    const ticket = secrets.ticketForFiles(localOwner(7), [
      { path: input, password },
    ]);
    assert.ok(secrets.claim(localOwner(7), ticket));
    const done = await runTool(input, save, {
      preset: 'Smaller',
      password: ticket,
    });
    assert.equal(done.status, 'done', done.error ?? '');
    // A ticket is good once.
    const again = await runTool(input, save, {
      preset: 'Smaller',
      password: ticket,
    });
    assert.equal(again.status, 'failed');
    assert.ok(!(again.error ?? '').includes(password));
  });
});

describe('what PDF to Images says it will make', () => {
  test('pictures the size the job makes them', () => {
    for (const [width, height] of [
      [612, 792],
      [595.28, 841.89],
      [100.0001, 0.5],
      [14_400, 14_400],
    ]) {
      for (const dpi of [72, 150, 300]) {
        assert.deepEqual(
          picturePixels(width, height, dpi),
          pixelSize(width, height, dpi),
          `${width} × ${height} at ${dpi}`,
        );
      }
    }
    assert.equal(picturePixels(0, 10, 72), null);
    assert.equal(picturePixels(10, Number.NaN, 72), null);
  });

  test('how many, roughly how big, and which are too big', () => {
    const letter = [612, 792] as const;
    const poster = [(LONGEST_SIDE + 1) * (72 / 300), 100] as const;
    const one = picturesOf([letter], 150, 'png');
    assert.equal(one.count, 1);
    assert.ok(one.bytes > 0);
    const jpeg = picturesOf([letter], 150, 'jpeg');
    assert.ok(jpeg.bytes < one.bytes);
    assert.ok(picturesOf([letter], 300, 'png').bytes > one.bytes);
    assert.deepEqual(
      picturesOf([letter, poster, letter], 300, 'webp').tooBig,
      [1],
    );
    assert.equal(picturesOf([letter, poster], 300, 'webp').count, 1);
    assert.deepEqual(picturesOf([poster], 72, 'webp').tooBig, []);
  });
});
