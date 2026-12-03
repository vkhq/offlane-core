// Pictures made into a PDF by the job worker, over the real engine: each on
// its sheet, the right way up, turned as asked, JPEGs kept byte for byte,
// see-through PNGs on white, and what is refused.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  truncate,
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
  TOO_MANY_BYTES,
  readPicture,
  unreadable,
} from '../../../src/pdf/worker/fromPictures';
import {
  type PdfJob,
  type SheetPlan,
  checkJob,
} from '../../../shared/pdf/jobs';
import { PAPER_SIZES } from '../../../shared/pdf/sheets';

let root = '';
let cases = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'from-pictures-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

type Colour = readonly [number, number, number];
const RED: Colour = [220, 20, 20];
const WHITE: Colour = [255, 255, 255];

/** A picture `width` by `height`, white with a red square in its stored
 *  top left corner, so which way up it went can be seen. */
function marked(width: number, height: number) {
  const side = Math.round(Math.min(width, height) / 3);
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  }).composite([
    {
      input: {
        create: {
          width: side,
          height: side,
          channels: 3,
          background: { r: RED[0], g: RED[1], b: RED[2] },
        },
      },
      left: 0,
      top: 0,
    },
  ]);
}

/** A JPEG of `marked`, stored with `orientation`, at `density`. */
async function jpeg(
  width: number,
  height: number,
  {
    orientation = 1,
    density = 72,
  }: { orientation?: number; density?: number } = {},
) {
  // Made in two goes, as sharp writes the tag only on a picture it reads.
  const plain = await marked(width, height).jpeg({ quality: 90 }).toBuffer();
  return sharp(plain)
    .withMetadata({ orientation, density })
    .jpeg({ quality: 90 })
    .toBuffer();
}

/** Files saved in a folder of their own, with an empty folder for the job
 *  to write in. */
async function setup(files: [name: string, bytes: Uint8Array][]) {
  const at = path.join(root, `case-${cases++}`);
  const dir = path.join(at, 'job');
  await mkdir(dir, { recursive: true });
  const inputs: string[] = [];
  for (const [name, bytes] of files) {
    const input = path.join(at, name);
    await writeFile(input, bytes);
    inputs.push(input);
  }
  return { inputs, dir };
}

/** Runs the job as the worker does, after checking it as the worker does. */
async function make(
  files: [name: string, bytes: Uint8Array][],
  sheets: Partial<SheetPlan> = {},
  signal = new AbortController().signal,
) {
  const { inputs, dir } = await setup(files);
  const job = checkJob({
    kind: 'from-pictures',
    inputs,
    sheets: {
      paper: 'fit',
      margin: 'none',
      turns: inputs.map(() => 0),
      ...sheets,
    },
  } satisfies PdfJob);
  assert.ok(job);
  const told: number[] = [];
  const result = await runJob(job, {
    dir,
    secrets: {},
    signal,
    progress: (percent) => told.push(percent),
  });
  return { result, dir, told };
}

/** The PDF a job made, opened, with each page's size and a way to see a
 *  page's colour at a place given as fractions of its width and height. */
async function opened(file: string) {
  const engine = await loadEngine();
  const bytes = await readFile(file);
  const document = engine.Document.openDocument(bytes, 'application/pdf');
  const pages = Array.from({ length: document.countPages() }, (_, index) => {
    const page = document.loadPage(index);
    const [x0, y0, x1, y1] = page.getBounds();
    const pixmap = page.toPixmap(
      engine.Matrix.scale(1, 1),
      engine.ColorSpace.DeviceRGB,
      false,
      true,
    );
    const width = pixmap.getWidth();
    const height = pixmap.getHeight();
    const stride = pixmap.getStride();
    const pixels = Uint8Array.from(pixmap.getPixels());
    pixmap.destroy();
    page.destroy();
    const at = (fx: number, fy: number): Colour => {
      const x = Math.min(width - 1, Math.floor(fx * width));
      const y = Math.min(height - 1, Math.floor(fy * height));
      const i = y * stride + x * 3;
      return [pixels[i], pixels[i + 1], pixels[i + 2]];
    };
    return { size: [x1 - x0, y1 - y0], at };
  });
  document.destroy();
  return { bytes, pages };
}

const like = (actual: Colour, expected: Colour, slack = 40) =>
  assert.ok(
    actual.every((value, i) => Math.abs(value - expected[i]) <= slack),
    `${actual.join(',')} is not ${expected.join(',')}`,
  );

const nearSize = (actual: readonly number[], expected: readonly number[]) =>
  assert.ok(
    actual.every((value, i) => Math.abs(value - expected[i]) < 0.5),
    `${actual.join(' × ')} is not ${expected.join(' × ')}`,
  );

/** The four corners, near enough in to miss any edge. */
const CORNERS = {
  TL: [0.1, 0.1],
  TR: [0.9, 0.1],
  BL: [0.1, 0.9],
  BR: [0.9, 0.9],
} as const;
type Corner = keyof typeof CORNERS;

/** Which corner of a page is red. */
function redCorner(page: { at: (fx: number, fy: number) => Colour }) {
  const red = (Object.keys(CORNERS) as Corner[]).filter((corner) => {
    const [fx, fy] = CORNERS[corner];
    const [r, g] = page.at(fx, fy);
    return r > 180 && g < 90;
  });
  assert.equal(red.length, 1, `red at ${red.join(', ') || 'no corner'}`);
  return red[0];
}

/** Which corner sharp, which stands pictures up as browsers do, shows the
 *  red square in. */
async function redCornerUpright(bytes: Uint8Array) {
  const { data, info } = await sharp(bytes)
    .autoOrient()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return redCorner({
    at: (fx, fy) => {
      const x = Math.floor(fx * info.width);
      const y = Math.floor(fy * info.height);
      const i = (y * info.width + x) * info.channels;
      return [data[i], data[i + 1], data[i + 2]];
    },
  });
}

describe('JPEGs', () => {
  test('go into the PDF byte for byte, a sheet each, in order', async () => {
    const first = await jpeg(90, 60);
    const second = await sharp(await jpeg(40, 80))
      .greyscale()
      .jpeg({ progressive: true })
      .toBuffer();
    const { result, dir } = await make([
      ['First.jpg', first],
      ['Second.jpeg', second],
    ]);
    assert.equal(result.files.length, 1);
    assert.equal(path.dirname(result.files[0]), dir);
    assert.equal(path.basename(result.files[0]), 'First.pdf');
    // Nothing else is left in the job's folder.
    assert.deepEqual(await readdir(dir), ['First.pdf']);
    const { bytes, pages } = await opened(result.files[0]);
    assert.ok(Buffer.from(bytes).includes(first), 'the first is unchanged');
    assert.ok(Buffer.from(bytes).includes(second), 'the second is unchanged');
    assert.equal(pages.length, 2);
    nearSize(pages[0].size, [90, 60]);
    nearSize(pages[1].size, [40, 80]);
  });

  for (const orientation of [1, 2, 3, 4, 5, 6, 7, 8]) {
    test(`stored with orientation ${orientation} are shown as the camera meant`, async () => {
      const picture = await jpeg(120, 60, { orientation });
      const { result } = await make([['Photo.jpg', picture]]);
      const { bytes, pages } = await opened(result.files[0]);
      // Still byte for byte: the way up is in how it is drawn.
      assert.ok(Buffer.from(bytes).includes(picture));
      nearSize(pages[0].size, orientation >= 5 ? [60, 120] : [120, 60]);
      assert.equal(redCorner(pages[0]), await redCornerUpright(picture));
    });
  }

  test('turned by the person, clockwise, after being stood up', async () => {
    const plain = await jpeg(120, 60);
    const onSide = await jpeg(120, 60, { orientation: 6 });
    const { result } = await make(
      [
        ['Plain.jpg', plain],
        ['Plain again.jpg', plain],
        ['On its side.jpg', onSide],
      ],
      { turns: [90, 180, 90] },
    );
    const { pages } = await opened(result.files[0]);
    nearSize(pages[0].size, [60, 120]);
    assert.equal(redCorner(pages[0]), 'TR');
    nearSize(pages[1].size, [120, 60]);
    assert.equal(redCorner(pages[1]), 'BR');
    // Stood up a quarter turn, and turned another: upside down.
    nearSize(pages[2].size, [120, 60]);
    assert.equal(redCorner(pages[2]), 'BR');
  });

  test('a picture’s own resolution sets the size of its sheet', async () => {
    const { result } = await make([
      ['Scan.jpg', await jpeg(600, 300, { density: 300 })],
    ]);
    const { pages } = await opened(result.files[0]);
    nearSize(pages[0].size, [144, 72]);
  });

  test('a picture 10,000 pixels across goes in whole', async () => {
    const big = await sharp({
      create: {
        width: 10_000,
        height: 7_500,
        channels: 3,
        background: { r: 30, g: 90, b: 200 },
      },
    })
      .jpeg({ quality: 60 })
      .toBuffer();
    const fit = await make([['Big.jpg', big]]);
    const { bytes, pages } = await opened(fit.result.files[0]);
    assert.ok(Buffer.from(bytes).includes(big));
    nearSize(pages[0].size, [10_000, 7_500]);
    const onA4 = await make([['Big.jpg', big]], {
      paper: 'a4',
      margin: 'small',
    });
    const a4 = await opened(onA4.result.files[0]);
    nearSize(a4.pages[0].size, [PAPER_SIZES.a4[1], PAPER_SIZES.a4[0]]);
    like(a4.pages[0].at(0.5, 0.5), [30, 90, 200]);
    // The margin is white.
    like(a4.pages[0].at(0.005, 0.5), WHITE, 5);
  });

  test('CMYK keeps its colours', async () => {
    const cmyk = await sharp({
      create: {
        width: 60,
        height: 40,
        channels: 3,
        background: { r: 200, g: 40, b: 40 },
      },
    })
      .toColourspace('cmyk')
      .jpeg()
      .toBuffer();
    const { result } = await make([['Print.jpg', cmyk]]);
    const { bytes, pages } = await opened(result.files[0]);
    assert.ok(Buffer.from(bytes).includes(cmyk));
    like(pages[0].at(0.5, 0.5), [200, 40, 40], 50);
  });
});

describe('PNGs', () => {
  test('with see-through parts are on white', async () => {
    const png = await sharp({
      create: {
        width: 80,
        height: 80,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([
        {
          input: {
            create: {
              width: 40,
              height: 80,
              channels: 4,
              background: { r: 20, g: 120, b: 40, alpha: 1 },
            },
          },
          left: 0,
          top: 0,
        },
      ])
      .png()
      .toBuffer();
    const { result } = await make([['Logo.png', png]], { margin: 'large' });
    const { bytes, pages } = await opened(result.files[0]);
    nearSize(pages[0].size, [80 + 72, 80 + 72]);
    like(pages[0].at(0.4, 0.5), [20, 120, 40]);
    like(pages[0].at(0.6, 0.5), WHITE, 5);
    // No mask: nothing in the PDF is see-through.
    assert.ok(!Buffer.from(bytes).includes('/SMask'));
  });

  test('that are whole go in as they are, with JPEGs among them', async () => {
    const png = await marked(50, 100).png().toBuffer();
    const { result } = await make(
      [
        ['Chart.png', png],
        ['Photo.jpg', await jpeg(100, 50)],
      ],
      { paper: 'letter', margin: 'none' },
    );
    const { pages } = await opened(result.files[0]);
    nearSize(pages[0].size, [612, 792]);
    nearSize(pages[1].size, [792, 612]);
    like(pages[0].at(0.5, 0.05), WHITE, 5);
    like(pages[1].at(0.5, 0.5), WHITE, 5);
  });

  test('read as what they are, whatever they are called', async () => {
    const png = await marked(30, 30).png().toBuffer();
    const picture = await readPicture(
      (await setup([['Not really.jpg', png]])).inputs[0],
    );
    assert.ok(picture);
    assert.deepEqual(picture.pixels, [30, 30]);
  });
});

describe('what is refused', () => {
  test('a file that isn’t a JPEG or PNG, by its place', async () => {
    await assert.rejects(
      make([
        ['Fine.jpg', await jpeg(20, 20)],
        ['Notes.jpg', new TextEncoder().encode('Not a picture at all.')],
      ]),
      { message: unreadable(2) },
    );
    const webp = await marked(20, 20).webp().toBuffer();
    await assert.rejects(make([['Sticker.webp', webp]]), {
      message: unreadable(1),
    });
  });

  test('a JPEG cut short', async () => {
    const whole = await jpeg(200, 200);
    await assert.rejects(make([['Cut.jpg', whole.subarray(0, 20)]]), {
      message: unreadable(1),
    });
  });

  test('pictures that together are more than a PDF can be saved at', async () => {
    const { inputs } = await setup([['Huge.jpg', await jpeg(10, 10)]]);
    // Made large without being written: the size is all that is looked at.
    await truncate(inputs[0], 301 * 1024 * 1024);
    const job = checkJob({
      kind: 'from-pictures',
      inputs,
      sheets: { paper: 'fit', margin: 'none', turns: [0] },
    });
    assert.ok(job);
    await assert.rejects(
      runJob(job, {
        dir: path.dirname(inputs[0]),
        secrets: {},
        signal: new AbortController().signal,
        progress: () => {},
      }),
      { message: TOO_MANY_BYTES },
    );
  });

  test('a job cancelled leaves nothing', async () => {
    const stop = new AbortController();
    stop.abort();
    const files: [string, Uint8Array][] = [['One.jpg', await jpeg(20, 20)]];
    await assert.rejects(make(files, {}, stop.signal), { message: CANCELLED });
  });
});

test('progress is told as it goes, and ends at 100', async () => {
  const { told } = await make([
    ['A.jpg', await jpeg(20, 20)],
    ['B.jpg', await jpeg(20, 20)],
  ]);
  assert.deepEqual(told, [45, 90, 100]);
});
