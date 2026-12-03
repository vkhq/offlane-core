import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { CANCELLED } from '../../../src/pdf/messages';
import { runJob } from '../../../src/pdf/worker/dispatch';
import { loadEngine } from '../../../src/pdf/worker/engine';
import {
  MAX_SIDE,
  NONE_DRAWN,
  fits,
  noneFit,
  outOfMemory,
  notDrawnNote,
  pagesInWords,
  pictureName,
  pixelSize,
  runPictures,
  tooBigNote,
} from '../../../src/pdf/worker/pictures';
import { CHANGED, LOCKED } from '../../../src/pdf/worker/source';
import {
  type JobSecrets,
  type PdfJob,
  checkJob,
} from '../../../shared/pdf/jobs';
import * as made from './documents';

type PicturesJob = Extract<PdfJob, { kind: 'pictures' }>;

let root = '';
let cases = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-pictures-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** `bytes` saved as `name` in a folder of its own, with an empty folder
 *  for the job to write in. */
async function setup(bytes: Uint8Array, name = 'Lease.pdf') {
  const at = path.join(root, `case-${cases++}`);
  const dir = path.join(at, 'job');
  await mkdir(dir, { recursive: true });
  const input = path.join(at, name);
  await writeFile(input, bytes);
  return { input, dir };
}

/** Runs a pictures job of `input`, with `job`'s other values. */
function pictures(
  input: string,
  dir: string,
  job: Partial<PicturesJob> = {},
  {
    secrets = {},
    signal = new AbortController().signal,
    progress = () => {},
  }: {
    secrets?: JobSecrets;
    signal?: AbortSignal;
    progress?: (percent: number) => void;
  } = {},
) {
  return runPictures(
    {
      kind: 'pictures',
      input,
      pages: [0],
      format: 'png',
      dpi: 72,
      quality: 90,
      ...job,
    },
    { dir, secrets, signal, progress },
  );
}

/** A PDF of pages of `sizes` points, each filled with `colour` (0 to 1
 *  for red, green and blue), or left empty if there is none. */
async function pagesOf(
  sizes: readonly (readonly [number, number])[],
  colour?: readonly [number, number, number],
) {
  const engine = await loadEngine();
  const pdf = new engine.PDFDocument();
  for (const [width, height] of sizes) {
    const paint = colour
      ? `${colour.join(' ')} rg 0 0 ${width} ${height} re f`
      : '';
    pdf.insertPage(-1, pdf.addPage([0, 0, width, height], 0, {}, paint));
  }
  return pdf.saveToBuffer({}).asUint8Array().slice();
}

/** The mean of each channel of the picture at `file`. */
async function meanColour(file: string) {
  const { channels } = await sharp(file).stats();
  return channels.slice(0, 3).map((channel) => channel.mean);
}

const A4 = [595, 842] as const;

describe('the size of a page’s picture', () => {
  test('is its size in points at the dots an inch asked for', () => {
    assert.deepEqual(pixelSize(595, 842, 72), [595, 842]);
    assert.deepEqual(pixelSize(595, 842, 150), [1240, 1755]);
    assert.deepEqual(pixelSize(612, 792, 300), [2550, 3300]);
  });

  test('is rounded up, as the engine draws it', () => {
    assert.deepEqual(pixelSize(100.01, 100, 72), [101, 100]);
    assert.deepEqual(pixelSize(100.0001, 100, 72), [100, 100]);
  });

  test('is never under a pixel a side', () => {
    assert.deepEqual(pixelSize(0.1, 0.1, 36), [1, 1]);
  });

  test('is none for a page with no size', () => {
    assert.equal(pixelSize(0, 842, 72), null);
    assert.equal(pixelSize(595, -1, 72), null);
    assert.equal(pixelSize(Number.NaN, 842, 72), null);
    assert.equal(pixelSize(595, Infinity, 72), null);
    assert.equal(pixelSize(595, 842, 0), null);
  });

  test('fits up to the longest side allowed, and no further', () => {
    assert.ok(fits([MAX_SIDE, MAX_SIDE]));
    assert.ok(!fits([MAX_SIDE + 1, 10]));
    assert.ok(!fits([10, MAX_SIDE + 1]));
    // A3 at 600 dpi fits; a page of 1,441 points doesn't.
    assert.ok(fits(pixelSize(842, 1191, 600)!));
    assert.ok(!fits(pixelSize(1441, 100, 600)!));
  });
});

describe('names of pictures', () => {
  test('are the PDF’s name and the page, padded so they list in order', () => {
    assert.equal(pictureName('Lease', 2, 12, 'png'), 'Lease-03.png');
    assert.equal(pictureName('Lease', 2, 9, 'jpeg'), 'Lease-3.jpg');
    assert.equal(pictureName('Lease', 99, 100, 'webp'), 'Lease-100.webp');
    assert.equal(pictureName('Lease', 0, 1, 'png'), 'Lease-1.png');
  });

  test('never hold a folder or anything unseen', () => {
    const name = pictureName('../a/b:c‮', 0, 1, 'png');
    assert.ok(!name.includes('/'));
    assert.ok(!name.includes('‮'));
    assert.ok(!name.startsWith('.'));
  });

  test('stay short, whatever the PDF is called', () => {
    const name = pictureName('x'.repeat(1000), 19_999, 20_000, 'webp');
    assert.ok(new TextEncoder().encode(name).length < 255);
  });
});

describe('words about pages left out', () => {
  test('name a few pages and count many', () => {
    assert.equal(pagesInWords([2]), 'Page 3');
    assert.equal(pagesInWords([6, 2]), 'Pages 3 and 7');
    assert.equal(pagesInWords([8, 2, 6]), 'Pages 3, 7 and 9');
    assert.equal(pagesInWords([0, 1, 2, 3, 4, 5]), '6 pages');
  });

  test('say what happened, then what to do', () => {
    assert.equal(
      tooBigNote([2], 300),
      'Page 3 was left out: at 300 dpi, it would be over 12,000 pixels a side. Choose a lower resolution for it.',
    );
    assert.match(tooBigNote([2, 3], 300), /^Pages 3 and 4 were left out/);
    assert.equal(
      notDrawnNote([0]),
      'Page 1 couldn’t be drawn, so it was left out.',
    );
    assert.match(noneFit(150), /^At 150 dpi/);
    assert.match(outOfMemory(300), /300 dpi\. Choose a lower resolution\.$/);
  });

  test('are short enough for a job’s note, however many pages', () => {
    const many = Array.from({ length: 20_000 }, (_, page) => page);
    const note = `${tooBigNote(many, 600)} ${notDrawnNote(many)}`;
    assert.ok(note.length <= 1000);
  });
});

describe('saving pages as pictures', () => {
  test('saves the pages asked for, named after the PDF and each page', async () => {
    const { input, dir } = await setup(await made.text(12));
    const result = await pictures(input, dir, { pages: [2, 0], dpi: 150 });
    assert.deepEqual(result.files, [
      path.join(dir, 'Lease-01.png'),
      path.join(dir, 'Lease-03.png'),
    ]);
    assert.equal(result.note, undefined);
    assert.deepEqual((await readdir(dir)).sort(), [
      'Lease-01.png',
      'Lease-03.png',
    ]);
    const facts = await sharp(result.files[0]).metadata();
    assert.equal(facts.format, 'png');
    assert.deepEqual(
      [facts.width, facts.height],
      pixelSize(...made.sizes.a4, 150),
    );
    assert.equal(facts.density, 150);
    assert.equal(facts.space, 'srgb');
    assert.ok(facts.icc, 'tagged with a colour profile');
  });

  for (const [format, kind] of [
    ['png', 'png'],
    ['jpeg', 'jpeg'],
    ['webp', 'webp'],
  ] as const) {
    test(`keeps a page’s colours as ${format}`, async () => {
      const { input, dir } = await setup(
        await pagesOf([A4, A4], [0.8, 0.2, 0.4]),
      );
      const result = await pictures(input, dir, { pages: [0], format });
      const facts = await sharp(result.files[0]).metadata();
      assert.equal(facts.format, kind);
      const [red, green, blue] = await meanColour(result.files[0]);
      // 0.8, 0.2 and 0.4 of 255.
      assert.ok(Math.abs(red - 204) < 3, `red ${red}`);
      assert.ok(Math.abs(green - 51) < 3, `green ${green}`);
      assert.ok(Math.abs(blue - 102) < 3, `blue ${blue}`);
    });
  }

  test('draws a page with nothing on it white, as on paper', async () => {
    const { input, dir } = await setup(await pagesOf([A4]));
    const result = await pictures(input, dir, { format: 'jpeg' });
    for (const mean of await meanColour(result.files[0])) {
      assert.ok(mean > 254, `mean ${mean}`);
    }
  });

  test('draws a page as it is seen: turned, and cropped', async () => {
    const turned = await setup(await made.turned());
    const result = await pictures(turned.input, turned.dir, {
      pages: [0, 1],
    });
    const upright = await sharp(result.files[0]).metadata();
    const sideways = await sharp(result.files[1]).metadata();
    assert.deepEqual([upright.width, upright.height], [595, 842]);
    assert.deepEqual([sideways.width, sideways.height], [842, 595]);

    const cropped = await setup(await made.cropped());
    const [, box] = made.crops;
    const one = await pictures(cropped.input, cropped.dir, { pages: [1] });
    const facts = await sharp(one.files[0]).metadata();
    assert.deepEqual(
      [facts.width, facts.height],
      [box.box[2] - box.box[0], box.box[3] - box.box[1]],
    );
  });

  test('leaves out a page too big at that resolution, and says so', async () => {
    const { input, dir } = await setup(await pagesOf([A4, [14_000, 200], A4]));
    const result = await pictures(input, dir, { pages: [0, 1, 2] });
    assert.deepEqual(
      result.files.map((file) => path.basename(file)),
      ['Lease-1.png', 'Lease-3.png'],
    );
    assert.equal(result.note, tooBigNote([1], 72));
    assert.deepEqual((await readdir(dir)).sort(), [
      'Lease-1.png',
      'Lease-3.png',
    ]);
  });

  test('fails, leaving nothing, when every page is too big', async () => {
    const { input, dir } = await setup(await pagesOf([[14_000, 200]]));
    await assert.rejects(pictures(input, dir, { dpi: 150 }), {
      message: noneFit(150),
    });
    assert.deepEqual(await readdir(dir), []);
    // At fewer dots an inch, it fits.
    const result = await pictures(input, dir, { dpi: 36 });
    const facts = await sharp(result.files[0]).metadata();
    assert.deepEqual([facts.width, facts.height], [7000, 100]);
  });

  test('fails when the PDF has fewer pages than were asked for', async () => {
    const { input, dir } = await setup(await made.text(2));
    await assert.rejects(pictures(input, dir, { pages: [0, 2] }), {
      message: CHANGED,
    });
    assert.deepEqual(await readdir(dir), []);
  });

  test('opens a locked PDF with its password, and only with it', async () => {
    const password = 'Zebra, crème “brûlée”';
    const { input, dir } = await setup(await made.locked(password));
    await assert.rejects(pictures(input, dir), { message: LOCKED });
    await assert.rejects(
      pictures(input, dir, {}, { secrets: { open: ['wrong'] } }),
      { message: LOCKED },
    );
    const result = await pictures(
      input,
      dir,
      { pages: [1] },
      { secrets: { open: [password] } },
    );
    assert.deepEqual(
      result.files.map((file) => path.basename(file)),
      ['Lease-2.png'],
    );
  });

  test('says how far along it is, page by page', async () => {
    const { input, dir } = await setup(await made.text(4));
    const seen: number[] = [];
    await pictures(
      input,
      dir,
      { pages: [0, 1, 2, 3] },
      { progress: (percent) => seen.push(percent) },
    );
    assert.deepEqual(seen, [25, 50, 75, 100]);
  });

  test('stops when cancelled, leaving nothing behind', async () => {
    const { input, dir } = await setup(await made.text(6));
    const stop = new AbortController();
    await assert.rejects(
      pictures(
        input,
        dir,
        { pages: [0, 1, 2, 3, 4, 5] },
        {
          signal: stop.signal,
          progress: (percent) => {
            if (percent >= 30) stop.abort();
          },
        },
      ),
      { message: CANCELLED },
    );
    assert.deepEqual(await readdir(dir), []);
  });

  test('turns away a file that isn’t a PDF in plain words', async () => {
    const { input, dir } = await setup(made.notPdf());
    await assert.rejects(pictures(input, dir), (error: Error) => {
      assert.ok(!error.message.includes(root));
      return true;
    });
    assert.deepEqual(await readdir(dir), []);
  });

  test('is run by the worker for a job that passes its check', async () => {
    const { input, dir } = await setup(await made.text(3));
    const job = checkJob({
      kind: 'pictures',
      input,
      pages: [1],
      format: 'webp',
      dpi: 72,
      quality: 80,
    });
    assert.ok(job);
    const result = await runJob(job, {
      dir,
      secrets: {},
      signal: new AbortController().signal,
      progress: () => {},
    });
    assert.deepEqual(
      result.files.map((file) => path.basename(file)),
      ['Lease-2.webp'],
    );
  });

  test('leaves out a page that can’t be loaded, and says so', async () => {
    const engine = await loadEngine();
    const pdf = new engine.PDFDocument();
    for (let i = 0; i < 2; i++) {
      pdf.insertPage(-1, pdf.addPage([0, 0, ...A4], 0, {}, ''));
    }
    // The second page's place in the page tree holds nothing.
    pdf.getTrailer().get('Root').get('Pages').get('Kids').put(1, pdf.newNull());
    const { input, dir } = await setup(
      pdf.saveToBuffer({}).asUint8Array().slice(),
    );
    const result = await pictures(input, dir, { pages: [0, 1] });
    assert.deepEqual(
      result.files.map((file) => path.basename(file)),
      ['Lease-1.png'],
    );
    assert.equal(result.note, notDrawnNote([1]));
    await rm(result.files[0]);
    await assert.rejects(pictures(input, dir, { pages: [1] }), {
      message: NONE_DRAWN,
    });
    assert.deepEqual(await readdir(dir), []);
  });
});
