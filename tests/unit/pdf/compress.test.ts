import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { CANCELLED } from '../../../src/pdf/messages';
import {
  LEFT_ALONE,
  type LeftAlone,
  MAX_PICTURE_PIXELS,
  compressOnce,
  estimateCompress,
  runCompress,
} from '../../../src/pdf/worker/compress';
import { runJob } from '../../../src/pdf/worker/dispatch';
import {
  type Engine,
  type EngineDocument,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import { GONE, LOCKED, UNREADABLE } from '../../../src/pdf/worker/pages';
import { weighPdf } from '../../../src/pdf/worker/weigh';
import {
  ALREADY_SMALL,
  COMPRESS_PRESETS,
  ESTIMATE_SAMPLES,
  MAX_TARGET_TRIES,
  MIN_SAVING,
  REDRAWN_SAVING,
  TARGET_TRIES,
  fitEstimate,
  heaviest,
  keepsRedrawn,
  missedTarget,
  redrawnSize,
  savingOf,
  shownDpi,
  sizeWords,
  weightOf,
  weightShares,
} from '../../../shared/pdf/compress';
import {
  type CompressPreset,
  type JobSecrets,
  type PdfJob,
  checkJob,
} from '../../../shared/pdf/jobs';
import * as made from './documents';

type PDFDocument = InstanceType<Engine['PDFDocument']>;
type PDFObject = ReturnType<PDFDocument['newDictionary']>;
type CompressJob = Extract<PdfJob, { kind: 'compress' }>;

const { balanced, best, smaller } = COMPRESS_PRESETS;

let root = '';
let count = 0;

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-compress-')));
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A new input file holding `bytes`, and an empty folder for a job. */
async function place(bytes: Uint8Array) {
  count += 1;
  const input = path.join(root, `in-${count}.pdf`);
  const dir = path.join(root, `job-${count}`);
  await writeFile(input, bytes);
  await mkdir(dir);
  return { input, dir };
}

/** Runs a compress job on `input` into `dir`. */
function compress(
  input: string,
  dir: string,
  preset: CompressPreset,
  {
    target,
    secrets = {},
    signal = new AbortController().signal,
    progress = () => {},
  }: {
    target?: number;
    secrets?: JobSecrets;
    signal?: AbortSignal;
    progress?: (percent: number) => void;
  } = {},
) {
  const job: CompressJob = {
    kind: 'compress',
    input,
    preset,
    ...(target !== undefined && { target }),
  };
  return runCompress(job, { dir, secrets, signal, progress });
}

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

// Documents with pictures shown smaller than they are, made here as the
// pictures in the shared documents are shown at about their own size.

/** A repeatable picture of `width` × `height` with `channels` channels: a
 *  wash of colour that differs in each channel, with grain over it, so a
 *  colour that shifted or channels that swapped would show. */
function wash(width: number, height: number, channels: number, seed = 7) {
  const pixels = Buffer.alloc(width * height * channels);
  let state = seed;
  const next = () => {
    state = (state * 1103515245 + 12345) & 0x7fffffff;
    return state / 0x7fffffff;
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * channels;
      const shades = [
        40 + (180 * x) / width,
        200 - (150 * y) / height,
        90 + 60 * Math.sin((x + y) / 90),
        255,
      ];
      for (let c = 0; c < channels; c++) {
        const shade =
          c === 3 ? 140 + 100 * next() : shades[c] + (next() - 0.5) * 30;
        pixels[at + c] = Math.max(0, Math.min(255, Math.round(shade)));
      }
    }
  }
  return pixels;
}

/** The kinds of picture `shownSmall` has, one to a page, in order. */
const SMALL_KINDS = [
  'rgb',
  'grey',
  'bitonal',
  'cmyk',
  'masked',
  'indexed',
] as const;

/** Pixels of each picture in `shownSmall`, and the points it is shown at:
 *  four inches by three, so 300 dots an inch. */
const BIG: readonly [number, number] = [1200, 900];
const SHOWN: readonly [number, number] = [288, 216];

/** A new PDF and the engine. */
async function start() {
  const engine = await loadEngine();
  return { engine, pdf: new engine.PDFDocument() };
}

/** Adds a page showing `picture` at `shown` points, from a corner. */
function show(
  pdf: PDFDocument,
  picture: PDFObject,
  shown: readonly [number, number] = SHOWN,
  page: readonly [number, number] = [360, 288],
) {
  const added = pdf.addPage(
    [0, 0, page[0], page[1]],
    0,
    { XObject: { Im0: picture } },
    `q ${shown[0]} 0 0 ${shown[1]} 36 36 cm /Im0 Do Q`,
  );
  pdf.insertPage(-1, added);
}

const save = (pdf: PDFDocument) =>
  pdf.saveToBuffer({ compress: true }).asUint8Array().slice();

/** Six pages, each one picture of a kind in `SMALL_KINDS` at 300 dots an
 *  inch where it is shown. */
async function shownSmall(): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const [width, height] = BIG;
  const raw = (channels: 1 | 3 | 4) =>
    sharp(wash(width, height, channels), { raw: { width, height, channels } });
  const image = (bytes: Uint8Array) => pdf.addImage(new engine.Image(bytes));
  const pictures: Record<(typeof SMALL_KINDS)[number], PDFObject> = {
    rgb: image(await raw(3).jpeg({ quality: 95 }).toBuffer()),
    grey: pdf.addStream(wash(width, height, 1), {
      Type: 'XObject',
      Subtype: 'Image',
      Width: width,
      Height: height,
      ColorSpace: 'DeviceGray',
      BitsPerComponent: 8,
    }),
    bitonal: pdf.addStream(
      Buffer.from(
        Array.from({ length: (width / 8) * height }, (_, i) =>
          i % 5 ? 0xcc : 0x33,
        ),
      ),
      {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: 'DeviceGray',
        BitsPerComponent: 1,
      },
    ),
    cmyk: image(
      await raw(3).toColourspace('cmyk').jpeg({ quality: 95 }).toBuffer(),
    ),
    masked: image(await raw(4).png().toBuffer()),
    indexed: pdf.addStream(
      Buffer.from(
        Array.from(
          { length: width * height },
          (_, i) =>
            (Math.floor(i / width / 30) + Math.floor((i % width) / 30)) % 4,
        ),
      ),
      {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: [
          'Indexed',
          'DeviceRGB',
          3,
          pdf.newByteString([
            0xe5, 0x43, 0x2a, 0xff, 0xff, 0xff, 0x20, 0x60, 0xa0, 0x30, 0x30,
            0x30,
          ]),
        ],
        BitsPerComponent: 8,
      },
    ),
  };
  for (const kind of SMALL_KINDS) show(pdf, pictures[kind]);
  return save(pdf);
}

/** Two pages sharing one picture: shown small on the first, at twice the
 *  size on the second. */
async function sharedPicture(): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const [width, height] = BIG;
  const picture = pdf.addImage(
    new engine.Image(
      await sharp(wash(width, height, 3), {
        raw: { width, height, channels: 3 },
      })
        .jpeg({ quality: 95 })
        .toBuffer(),
    ),
  );
  show(pdf, picture);
  show(pdf, picture, [SHOWN[0] * 2, SHOWN[1] * 2], [648, 504]);
  return save(pdf);
}

/** One page with a picture that no page shows, kept in its resources. */
async function hiddenPicture(): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const [width, height] = BIG;
  const picture = pdf.addImage(
    new engine.Image(
      await sharp(wash(width, height, 3), {
        raw: { width, height, channels: 3 },
      })
        .jpeg({ quality: 95 })
        .toBuffer(),
    ),
  );
  const page = pdf.addPage(
    [0, 0, 360, 288],
    0,
    { XObject: { Im0: picture } },
    'BT ET',
  );
  pdf.insertPage(-1, page);
  return save(pdf);
}

/** Words written in `withFont` in an embedded font, which holds every
 *  letter it has. */
const FONT_WORDS = 'Lease of the flat at 4 High Street';

/** One page of text in a whole embedded font. */
async function withFont(): Promise<Uint8Array> {
  const { engine, pdf } = await start();
  const font = new engine.Font('Times-Roman');
  const resources = pdf.addObject({ Font: { F1: pdf.addFont(font) } });
  const glyphs = [...FONT_WORDS]
    .map((letter) => font.encodeCharacter(letter).toString(16).padStart(4, '0'))
    .join('');
  const page = pdf.addPage(
    [0, 0, 595, 842],
    0,
    resources,
    `BT /F1 24 Tf 72 700 Td <${glyphs}> Tj ET`,
  );
  pdf.insertPage(-1, page);
  return save(pdf);
}

// Reading what was made.

/** Opens `bytes` as a PDF. */
async function open(bytes: Uint8Array): Promise<PDFDocument> {
  const pdf = (await openPdf(bytes)).asPDF();
  assert.ok(pdf);
  return pdf;
}

/** The picture a page of a shown-small document shows, by reference. */
const pictureOn = (pdf: PDFDocument, page: number) =>
  pdf.findPage(page).get('Resources').get('XObject').get('Im0');

/** A picture's facts, read through its reference. */
function factsOf(picture: PDFObject) {
  return {
    number: picture.asIndirect(),
    width: picture.get('Width').asNumber(),
    height: picture.get('Height').asNumber(),
    raw: sha(picture.readRawStream().asUint8Array()),
  };
}

/** Each page's words. */
function words(document: EngineDocument): string[] {
  const all: string[] = [];
  for (let index = 0; index < document.countPages(); index++) {
    const page = document.loadPage(index);
    try {
      all.push(page.toStructuredText('preserve-whitespace').asText().trim());
    } finally {
      page.destroy();
    }
  }
  return all;
}

/** The mean of each colour of a page drawn at 100 dots an inch. */
async function meanColour(document: EngineDocument, index: number) {
  const engine = await loadEngine();
  const page = document.loadPage(index);
  const scale = 100 / 72;
  const pixmap = page.toPixmap(
    engine.Matrix.scale(scale, scale),
    engine.ColorSpace.DeviceRGB,
    false,
  );
  try {
    const width = pixmap.getWidth();
    const height = pixmap.getHeight();
    const stride = pixmap.getStride();
    const pixels = pixmap.getPixels();
    const sums = [0, 0, 0];
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        for (let c = 0; c < 3; c++) sums[c] += pixels[y * stride + x * 3 + c];
      }
    }
    return sums.map((sum) => sum / (width * height));
  } finally {
    pixmap.destroy();
    page.destroy();
  }
}

/** What is left in a job's folder. */
const left = (dir: string) => readdir(dir);

describe('deciding about pictures', () => {
  test('dots an inch are counted where a picture looks worst', () => {
    assert.equal(shownDpi([1200, 900], [288, 216]), 300);
    // Stretched one way: the side with fewer dots is the one that counts.
    assert.equal(shownDpi([1200, 900], [288, 432]), 150);
    assert.equal(shownDpi([100, 100], [0, 0]), Infinity);
  });

  test('a picture shown above the preset’s dots is made just big enough', () => {
    assert.deepEqual(redrawnSize([1200, 900], [288, 216], 150), [600, 450]);
    assert.deepEqual(redrawnSize([1200, 900], [288, 216], 96), [384, 288]);
    // Its shape is kept even where it is stretched.
    assert.deepEqual(redrawnSize([1200, 900], [288, 432], 75), [600, 450]);
  });

  test('a picture is never made bigger, nor smaller than a pixel', () => {
    assert.deepEqual(redrawnSize([850, 1100], [612, 792], 150), [850, 1100]);
    assert.deepEqual(redrawnSize([850, 1100], [612, 792], 100), [850, 1100]);
    // 216 dots an inch down, at most: a sixth of that is half a pixel.
    assert.deepEqual(redrawnSize([4000, 3], [1000, 1], 36), [667, 1]);
    assert.deepEqual(redrawnSize([300, 200], [0, 0], 96), [300, 200]);
    assert.deepEqual(redrawnSize([300, 200], [NaN, 10], 96), [300, 200]);
  });

  test('a picture drawn again is kept only when it is worth it', () => {
    // Fewer pixels: kept if it has fewer bytes at all.
    assert.equal(keepsRedrawn(1000, 999, true), true);
    assert.equal(keepsRedrawn(1000, 1000, true), false);
    // The same pixels: kept only with a tenth fewer bytes.
    const limit = 1000 * (1 - REDRAWN_SAVING);
    assert.equal(keepsRedrawn(1000, limit, false), true);
    assert.equal(keepsRedrawn(1000, limit + 1, false), false);
    // Never one with more bytes, or none.
    assert.equal(keepsRedrawn(1000, 2000, true), false);
    assert.equal(keepsRedrawn(1000, 0, true), false);
    assert.equal(keepsRedrawn(1000, NaN, true), false);
  });

  test('a new file is kept only if it saves enough, and never if bigger', () => {
    const at = 100_000 * (1 - MIN_SAVING);
    assert.equal(savingOf(100_000, at), 'smaller');
    assert.equal(savingOf(100_000, at + 1), 'as-small');
    assert.equal(savingOf(100_000, 100_000), 'as-small');
    assert.equal(savingOf(100_000, 200_000), 'as-small');
    assert.equal(savingOf(0, 10), 'as-small');
    assert.equal(savingOf(100, 0), 'as-small');
  });
});

describe('estimating', () => {
  test('the heaviest pictures are the ones drawn again', () => {
    assert.deepEqual(heaviest([5, 9, 1, 9, 3]), [1, 3, 0, 4, 2]);
    assert.equal(
      heaviest(Array.from({ length: 20 }, (_, i) => i)).length,
      ESTIMATE_SAMPLES,
    );
    assert.deepEqual(heaviest([]), []);
  });

  test('the rest are judged at what a pixel cost in the sample', () => {
    // A sample of 100 pixels made 50 bytes: half a byte a pixel.
    const sampled = [
      { before: 400, after: 50, pixels: 100, fewerPixels: true },
    ];
    // 200 pixels would be 100 bytes, from 300: 200 saved.
    const rest = [{ before: 300, pixels: 200, fewerPixels: true }];
    assert.equal(fitEstimate(10_000, sampled, rest), 10_000 - 350 - 200);
  });

  test('one judged not worth drawing again is counted as it is', () => {
    const sampled = [
      { before: 400, after: 50, pixels: 100, fewerPixels: true },
    ];
    // Same pixels and 95 bytes from 100: under a tenth saved, so kept.
    const rest = [{ before: 100, pixels: 190, fewerPixels: false }];
    assert.equal(fitEstimate(10_000, sampled, rest), 10_000 - 350);
  });

  test('with nothing in the sample made smaller, nothing else is either', () => {
    const sampled = [
      { before: 400, after: 400, pixels: 100, fewerPixels: false },
    ];
    const rest = [{ before: 300, pixels: 1, fewerPixels: true }];
    assert.equal(fitEstimate(10_000, sampled, rest), 10_000);
    assert.equal(fitEstimate(10_000, [], []), 10_000);
  });

  test('aiming at a size tries the presets from the best looking down', () => {
    assert.ok(TARGET_TRIES.length <= MAX_TARGET_TRIES);
    assert.deepEqual(TARGET_TRIES.slice(0, 3), [best, balanced, smaller]);
    for (let i = 1; i < TARGET_TRIES.length; i++) {
      assert.ok(TARGET_TRIES[i].dpi <= TARGET_TRIES[i - 1].dpi);
      assert.ok(TARGET_TRIES[i].quality <= TARGET_TRIES[i - 1].quality);
    }
  });

  test('sizes are said as a person reads them', () => {
    assert.equal(sizeWords(5 * 1024 * 1024), '5.0 MB');
    assert.equal(sizeWords(4.25 * 1024 * 1024), '4.3 MB');
    assert.equal(sizeWords(380 * 1024), '380 KB');
    assert.equal(sizeWords(300 * 1024 * 1024), '300 MB');
    assert.equal(sizeWords(12), '12 bytes');
    assert.match(
      missedTarget(5 * 1024 * 1024, 7 * 1024 * 1024),
      /5\.0 MB.*7\.0 MB/,
    );
  });
});

describe('what a PDF is spent on', () => {
  test('shares always fill the bar', () => {
    const shares = weightShares({
      total: 3,
      pictures: 1,
      fonts: 1,
      other: 1,
    });
    assert.equal(shares.pictures + shares.fonts + shares.other, 100);
    assert.deepEqual(
      weightShares({ total: 100, pictures: 82, fonts: 11, other: 7 }),
      { pictures: 82, fonts: 11, other: 7 },
    );
    assert.deepEqual(
      weightShares({ total: 0, pictures: 0, fonts: 0, other: 0 }),
      { pictures: 0, fonts: 0, other: 0 },
    );
    assert.deepEqual(
      weightShares({ total: 9, pictures: NaN, fonts: -3, other: 9 }),
      { pictures: 0, fonts: 0, other: 100 },
    );
  });

  test('the rest is what pictures and fonts leave, and counts never pass the file', () => {
    assert.deepEqual(weightOf(1000, 600, 100), {
      total: 1000,
      pictures: 600,
      fonts: 100,
      other: 300,
    });
    const over = weightOf(1000, 1500, 500);
    assert.equal(over.pictures + over.fonts + over.other, 1000);
    assert.equal(over.pictures, 750);
  });

  test('a scan is pictures, text is neither, and an embedded font is fonts', async () => {
    const scan = await made.scan(2);
    const scanned = weighPdf(await open(scan), scan.length);
    assert.ok(scanned.pictures / scanned.total > 0.95);
    assert.equal(scanned.fonts, 0);

    const text = await made.text(3);
    const plain = weighPdf(await open(text), text.length);
    assert.equal(plain.pictures, 0);
    assert.equal(plain.fonts, 0);
    assert.equal(plain.other, text.length);

    const font = await withFont();
    const fonts = weighPdf(await open(font), font.length);
    assert.ok(fonts.fonts / fonts.total > 0.5);
  });
});

describe('the job’s check', () => {
  const job = { kind: 'compress', input: '/a.pdf', preset: balanced };

  test('a size to aim at may be given, in sensible bounds', () => {
    assert.deepEqual(checkJob({ ...job, target: 5_000_000 }), {
      ...job,
      target: 5_000_000,
    });
    assert.deepEqual(checkJob(job), job);
    for (const target of [0, 1_000, 2.5, -1, 2 ** 40, '5000000', null]) {
      assert.equal(checkJob({ ...job, target }), null, String(target));
    }
  });
});

describe('making a PDF smaller', () => {
  test('pictures shown above the preset’s dots are drawn again, looking the same', async () => {
    const source = await shownSmall();
    const { input, dir } = await place(source);
    const result = await compress(input, dir, balanced);
    assert.deepEqual(result, { files: [path.join(dir, 'compressed.pdf')] });
    const bytes = await readFile(result.files[0]);
    assert.ok(bytes.length < source.length, `${bytes.length}`);

    const before = await open(source);
    const now = await open(bytes);
    assert.equal(now.countPages(), SMALL_KINDS.length);
    for (const [page, kind] of SMALL_KINDS.entries()) {
      const was = factsOf(pictureOn(before, page));
      const is = factsOf(pictureOn(now, page));
      if (kind === 'rgb' || kind === 'grey') {
        assert.deepEqual([is.width, is.height], [600, 450], kind);
      } else {
        // Left as it was, byte for byte.
        assert.deepEqual([is.width, is.height], [was.width, was.height], kind);
        assert.equal(is.raw, was.raw, kind);
      }
      const colours = [
        await meanColour(before, page),
        await meanColour(now, page),
      ];
      for (let c = 0; c < 3; c++) {
        const off = Math.abs(colours[0][c] - colours[1][c]);
        assert.ok(off < 3, `${kind}, channel ${c}: ${off.toFixed(2)}`);
      }
    }
  });

  test('every kind of picture in the test documents keeps its colour', async () => {
    const source = await made.pictures();
    const before = await open(source);
    const now = await open((await compressOnce(source, '', smaller)).bytes);
    for (const [page, kind] of made.pictureKinds.entries()) {
      const colours = [
        await meanColour(before, page),
        await meanColour(now, page),
      ];
      for (let c = 0; c < 3; c++) {
        const off = Math.abs(colours[0][c] - colours[1][c]);
        assert.ok(off < 3, `${kind}, channel ${c}: ${off.toFixed(2)}`);
      }
    }
  });

  test('pictures other than plain colour and grey are left alone, and say why', async () => {
    const estimate = await estimateCompress(await made.pictures(), '', [
      balanced,
    ]);
    const why = new Map<number, LeftAlone | null>();
    for (const picture of estimate.pictures) {
      why.set(picture.number, picture.leftAlone);
    }
    const kinds = [...why.values()];
    for (const expected of [
      'bitonal',
      'cmyk',
      'masked',
      'mask',
      'indexed',
    ] as const) {
      assert.ok(kinds.includes(expected), expected);
    }
    // Colour and grey may be drawn again; both are already shown at fewer
    // dots than any preset, so the file would only lose by it.
    assert.equal(kinds.filter((kind) => kind === null).length, 2);
    for (const kind of kinds) {
      assert.ok(kind === null || LEFT_ALONE.includes(kind), String(kind));
    }
  });

  test('a picture no page shows is left as it is', async () => {
    const estimate = await estimateCompress(await hiddenPicture(), '', [
      smaller,
    ]);
    assert.deepEqual(
      estimate.pictures.map((picture) => picture.leftAlone),
      ['unseen'],
    );
  });

  test('a picture with too many pixels to draw again is left as it is', async () => {
    const { pdf } = await start();
    const [width, height] = [8000, 7600];
    assert.ok(width * height > MAX_PICTURE_PIXELS);
    // Packed, so the file is small however many pixels it has.
    const picture = pdf.addRawStream(
      deflateSync(Buffer.alloc(width * height)),
      {
        Type: 'XObject',
        Subtype: 'Image',
        Width: width,
        Height: height,
        ColorSpace: 'DeviceGray',
        BitsPerComponent: 8,
        Filter: 'FlateDecode',
      },
    );
    show(pdf, picture);
    const estimate = await estimateCompress(save(pdf), '', [smaller]);
    assert.deepEqual(
      estimate.pictures.map((one) => one.leftAlone),
      ['huge'],
    );
  });

  test('a picture used twice is drawn once, for where it is shown biggest', async () => {
    const source = await sharedPicture();
    const now = await open((await compressOnce(source, '', smaller)).bytes);
    const first = factsOf(pictureOn(now, 0));
    const second = factsOf(pictureOn(now, 1));
    assert.equal(first.number, second.number);
    // Shown 8 inches across at most: 768 pixels at 96 dots an inch.
    assert.deepEqual([first.width, first.height], [768, 576]);
  });

  test('text is the same, and fonts keep only the letters used', async () => {
    for (const source of [await withFont(), await made.text(4)]) {
      const now = await compressOnce(source, '', balanced);
      assert.deepEqual(words(await open(now.bytes)), words(await open(source)));
    }
    const source = await withFont();
    const now = (await compressOnce(source, '', balanced)).bytes;
    const was = weighPdf(await open(source), source.length);
    const is = weighPdf(await open(now), now.length);
    assert.ok(is.fonts < was.fonts / 2, `${is.fonts} from ${was.fonts}`);
    assert.ok(now.length < source.length / 2);
  });

  test('fonts are kept whole where a form will be typed into', async () => {
    const pdf = await open(await withFont());
    const field = pdf.addObject({ FT: 'Tx', T: pdf.newString('Name') });
    pdf
      .getTrailer()
      .get('Root')
      .put('AcroForm', pdf.addObject({ Fields: [field] }));
    const source = save(pdf);
    const now = (await compressOnce(source, '', balanced)).bytes;
    const was = weighPdf(await open(source), source.length);
    const is = weighPdf(await open(now), now.length);
    assert.ok(is.fonts > was.fonts * 0.9, `${is.fonts} from ${was.fonts}`);
  });

  test('presets make files in order: smaller, balanced, best', async () => {
    const source = await shownSmall();
    const sizes = [];
    for (const preset of [smaller, balanced, best]) {
      sizes.push((await compressOnce(source, '', preset)).bytes.length);
    }
    assert.ok(sizes[0] < sizes[1], `${sizes}`);
    assert.ok(sizes[1] < sizes[2], `${sizes}`);
    assert.ok(sizes[2] < source.length, `${sizes}`);
  });

  test('bookmarks, links and form fields stay', async () => {
    const outline = await compressOnce(await made.withOutline(), '', smaller);
    const marks = (await open(outline.bytes)).loadOutline() ?? [];
    assert.equal(marks.length, made.outline.length);
    assert.equal(marks[0].title, made.outline[0].title);
    assert.equal(marks[0].down?.length, made.outline[0].down?.length);

    const linked = await compressOnce(await made.withLinks(), '', smaller);
    const page = (await open(linked.bytes)).loadPage(0);
    const uris = page.getLinks().map((link) => link.getURI());
    page.destroy();
    assert.ok(uris.includes(made.links.web));

    const form = await compressOnce(await made.withForm('Lease'), '', smaller);
    const widgets = (await open(form.bytes)).loadPage(0).getWidgets();
    assert.equal(widgets.length, Object.keys(made.formFields('Lease')).length);
  });

  test('a PDF that can’t be made enough smaller makes no file, and says so', async () => {
    // Scanned at 100 dots an inch: nothing to draw again at 150.
    const { input, dir } = await place(await made.scan(2));
    assert.deepEqual(await compress(input, dir, balanced), {
      files: [],
      note: ALREADY_SMALL,
    });
    assert.deepEqual(await left(dir), []);
  });

  test('the PDF itself is never changed', async () => {
    const source = await shownSmall();
    const { input, dir } = await place(source);
    await compress(input, dir, smaller);
    assert.equal(sha(await readFile(input)), sha(source));
  });

  test('progress goes up to 100', async () => {
    const { input, dir } = await place(await shownSmall());
    const heard: number[] = [];
    await compress(input, dir, smaller, {
      progress: (percent) => heard.push(percent),
    });
    assert.ok(heard.length > 2);
    assert.equal(heard.at(-1), 100);
    for (let i = 1; i < heard.length; i++) assert.ok(heard[i] >= heard[i - 1]);
  });
});

describe('estimates', () => {
  test('are within 15% of the file made, on scans', async () => {
    for (const source of [await made.scan(8), await made.scan(3)]) {
      const presets = [smaller, balanced, best];
      const estimate = await estimateCompress(source, '', presets);
      for (const [at, preset] of presets.entries()) {
        const real = (await compressOnce(source, '', preset)).bytes.length;
        const off = Math.abs(estimate.sizes[at] - real) / real;
        assert.ok(
          off < 0.15,
          `${preset.dpi}: ${estimate.sizes[at]} for ${real}`,
        );
      }
    }
  });

  test('are within 15% where many pictures are judged from a few', async () => {
    const { engine, pdf } = await start();
    // Ten pictures, more than the sample, each shown at 300 dots an inch.
    const [width, height] = BIG;
    for (let k = 0; k < 10; k++) {
      const jpeg = await sharp(wash(width, height, 3, k + 1), {
        raw: { width, height, channels: 3 },
      })
        .jpeg({ quality: 90 })
        .toBuffer();
      show(pdf, pdf.addImage(new engine.Image(jpeg)));
    }
    const source = save(pdf);
    const presets = [smaller, balanced, best];
    const estimate = await estimateCompress(source, '', presets);
    for (const [at, preset] of presets.entries()) {
      const real = (await compressOnce(source, '', preset)).bytes.length;
      const off = Math.abs(estimate.sizes[at] - real) / real;
      assert.ok(off < 0.15, `${preset.dpi}: ${estimate.sizes[at]} for ${real}`);
    }
  });

  test('are never more than the file is now', async () => {
    const source = await made.scan(2);
    const estimate = await estimateCompress(source, '', [best]);
    assert.ok(estimate.sizes[0] <= source.length);
    assert.equal(estimate.weight.total, source.length);
  });
});

describe('aiming at a size', () => {
  test('the best looking preset under the size is the one kept', async () => {
    const source = await shownSmall();
    const sizes = new Map<number, number>();
    for (const preset of TARGET_TRIES) {
      sizes.set(
        preset.dpi,
        (await compressOnce(source, '', preset)).bytes.length,
      );
    }
    // Room for what balanced makes, but not for best.
    const target = (sizes.get(balanced.dpi) ?? 0) + 1;
    const { input, dir } = await place(source);
    const result = await compress(input, dir, best, { target });
    assert.equal(result.note, undefined);
    const bytes = await readFile(result.files[0]);
    assert.equal(bytes.length, sizes.get(balanced.dpi));
  });

  test('a size it can’t reach keeps the smallest made, and says so', async () => {
    const source = await shownSmall();
    const smallest = Math.min(
      ...(await Promise.all(
        TARGET_TRIES.map(
          async (preset) =>
            (await compressOnce(source, '', preset)).bytes.length,
        ),
      )),
    );
    const { input, dir } = await place(source);
    const target = 10 * 1024;
    const result = await compress(input, dir, balanced, { target });
    assert.equal(result.files.length, 1);
    assert.equal(result.note, missedTarget(target, smallest));
    assert.equal((await readFile(result.files[0])).length, smallest);
  });
});

describe('files that need care', () => {
  test('a locked PDF opens with its password, and stays locked', async () => {
    const { input, dir } = await place(await made.locked('Grüße, “ok”'));
    const result = await compress(input, dir, smaller, {
      secrets: { open: ['Grüße, “ok”'] },
    });
    assert.equal(result.files.length, 1);
    const now = await open(await readFile(result.files[0]));
    assert.equal(now.needsPassword(), true);
    assert.notEqual(now.authenticatePassword('Grüße, “ok”'), 0);
  });

  test('a locked PDF without its password makes nothing', async () => {
    for (const secrets of [{}, { open: ['wrong'] }]) {
      const { input, dir } = await place(await made.locked('right'));
      await assert.rejects(compress(input, dir, smaller, { secrets }), {
        message: LOCKED,
      });
      assert.deepEqual(await left(dir), []);
    }
  });

  test('a damaged PDF is repaired and made smaller', async () => {
    const { input, dir } = await place(await made.truncated());
    const result = await compress(input, dir, smaller);
    assert.equal(result.files.length, 1);
    const now = await open(await readFile(result.files[0]));
    assert.equal(now.countPages(), made.truncatedPages);
  });

  test('a file that isn’t a PDF, or isn’t there, is told plainly', async () => {
    const { input, dir } = await place(made.notPdf());
    await assert.rejects(compress(input, dir, smaller), {
      message: UNREADABLE,
    });
    await assert.rejects(
      compress(path.join(root, 'nowhere.pdf'), dir, smaller),
      { message: GONE },
    );
    assert.deepEqual(await left(dir), []);
  });

  test('a job no longer wanted stops, and leaves nothing', async () => {
    const { input, dir } = await place(await shownSmall());
    const stopped = new AbortController();
    stopped.abort();
    await assert.rejects(
      compress(input, dir, smaller, { signal: stopped.signal }),
      { message: CANCELLED },
    );
    // Stopped part of the way through its pictures.
    const later = new AbortController();
    await assert.rejects(
      compress(input, dir, smaller, {
        signal: later.signal,
        progress: (percent) => {
          if (percent > 10) later.abort();
        },
      }),
      { message: CANCELLED },
    );
    assert.deepEqual(await left(dir), []);
  });

  test('the worker’s list sends compress jobs here', async () => {
    const { input, dir } = await place(await shownSmall());
    const result = await runJob(
      { kind: 'compress', input, preset: smaller },
      {
        dir,
        secrets: {},
        signal: new AbortController().signal,
        progress: () => {},
      },
    );
    assert.deepEqual(result.files, [path.join(dir, 'compressed.pdf')]);
  });
});
