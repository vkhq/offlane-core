import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import {
  type EngineDocument,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import {
  FONT_FILES,
  decodeWoff2,
  fontFolder,
  noLetter,
  trueType,
} from '../../../src/pdf/worker/fonts';
import {
  CHANGED,
  LINE_HEIGHT,
  LOCKED,
  type Matrix,
  PICTURE_BROKEN,
  apply,
  concat,
  firstBaseline,
  invert,
  num,
  pictureMatrix,
  runPlace,
  seenToPage,
  textLines,
} from '../../../src/pdf/worker/place';
import { CANCELLED } from '../../../src/pdf/messages';
import type { Box, JobSecrets, Placed } from '../../../shared/pdf/jobs';
import { DATE_STYLES, formatDay } from '../../../shared/pdf/typing';
import * as made from './documents';

type PDFPage = Extract<
  ReturnType<EngineDocument['loadPage']>,
  { getWidgets: unknown }
>;

const pageOf = (pdf: EngineDocument, index: number) =>
  pdf.loadPage(index) as PDFPage;

let root = '';
let count = 0;
let red = '';

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-place-')));
  red = path.join(root, 'red.png');
  await writeFile(
    red,
    await sharp({
      create: {
        width: 64,
        height: 32,
        channels: 4,
        background: { r: 255, g: 0, b: 0, alpha: 1 },
      },
    })
      .png()
      .toBuffer(),
  );
});

after(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A new folder of its own under the test's. */
async function folder(): Promise<string> {
  return realpath(await mkdtemp(path.join(root, `job-${count++}-`)));
}

/** Writes `bytes` as a PDF in a folder of its own, and gives its path. */
async function input(bytes: Uint8Array): Promise<string> {
  const file = path.join(await folder(), 'in.pdf');
  await writeFile(file, bytes);
  return file;
}

/** Runs a place job on `file`, and gives the folder it wrote in. */
async function place(
  file: string,
  things: Placed[],
  options: {
    flatten?: boolean;
    fields?: { name: string; value: string }[];
    secrets?: JobSecrets;
    signal?: AbortSignal;
  } = {},
) {
  const dir = await folder();
  const result = await runPlace(
    {
      kind: 'place',
      input: file,
      things,
      fields: options.fields ?? [],
      flatten: options.flatten ?? false,
    },
    {
      dir,
      secrets: options.secrets ?? {},
      signal: options.signal ?? new AbortController().signal,
      progress: () => {},
    },
  );
  return { dir, result };
}

/** Opens what a job made. */
async function opened(
  result: { files: string[] },
  password = '',
): Promise<EngineDocument> {
  assert.equal(result.files.length, 1);
  const pdf = await openPdf(await readFile(result.files[0]));
  if (password) assert.ok(pdf.authenticatePassword(password));
  return pdf;
}

/** Where a page's red is, in points as seen, by drawing it 4 pixels to a
 *  point: the smallest box holding every red pixel inside `within`. */
async function redIn(pdf: EngineDocument, index: number, within: Box) {
  const engine = await loadEngine();
  const scale = 4;
  const page = pageOf(pdf, index);
  const pixmap = page.toPixmap(
    engine.Matrix.scale(scale, scale),
    engine.ColorSpace.DeviceRGB,
    false,
  );
  const width = pixmap.getWidth();
  const height = pixmap.getHeight();
  const stride = pixmap.getStride();
  const pixels = pixmap.getPixels();
  const [wx, wy, ww, wh] = within.map((v) => v * scale);
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (
    let y = Math.max(0, Math.floor(wy));
    y < Math.min(height, wy + wh);
    y++
  ) {
    for (
      let x = Math.max(0, Math.floor(wx));
      x < Math.min(width, wx + ww);
      x++
    ) {
      const at = y * stride + x * 3;
      if (pixels[at] > 200 && pixels[at + 1] < 80 && pixels[at + 2] < 80) {
        x0 = Math.min(x0, x);
        y0 = Math.min(y0, y);
        x1 = Math.max(x1, x + 1);
        y1 = Math.max(y1, y + 1);
      }
    }
  }
  pixmap.destroy();
  page.destroy();
  return [x0 / scale, y0 / scale, (x1 - x0) / scale, (y1 - y0) / scale];
}

/** Whether two boxes are the same within half a point at every edge. */
function near(got: readonly number[], want: Box, message: string) {
  const slack = 0.5;
  const edges = (b: readonly number[]) => [
    b[0],
    b[1],
    b[0] + b[2],
    b[1] + b[3],
  ];
  const g = edges(got);
  const w = edges(want);
  for (let i = 0; i < 4; i++) {
    assert.ok(
      Math.abs(g[i] - w[i]) <= slack,
      `${message}: got ${g.map((v) => v.toFixed(2))}, wanted ${w.map((v) => v.toFixed(2))}`,
    );
  }
}

/** A box at each corner of a page of `size`, at odd places and sizes. */
function corners([width, height]: readonly [number, number]): Box[] {
  const [m, w, h] = [12.3, 50.5, 20.25];
  return [
    [m, m, w, h],
    [width - m - w, m, w, h],
    [m, height - m - h, w, h],
    [width - m - w, height - m - h, w, h],
  ];
}

/** Each page's size as seen. */
function seenSizes(pdf: EngineDocument): [number, number][] {
  const sizes: [number, number][] = [];
  for (let i = 0; i < pdf.countPages(); i++) {
    const page = pdf.loadPage(i);
    const [x0, y0, x1, y1] = page.getBounds();
    sizes.push([x1 - x0, y1 - y0]);
    page.destroy();
  }
  return sizes;
}

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

describe('where things go', () => {
  test('a matrix and its opposite undo each other', () => {
    const m: Matrix = [0, -1, -1, 0, 842, 595];
    const back = invert(m)!;
    const [x, y] = apply(concat(m, back), 12.5, 99);
    assert.ok(Math.abs(x - 12.5) < 1e-9 && Math.abs(y - 99) < 1e-9);
    assert.equal(invert([0, 0, 0, 0, 1, 1]), null);
  });

  test('the top left as seen is where the page shows it, at every turn', async () => {
    const pdf = await openPdf(await made.turned());
    for (let i = 0; i < pdf.countPages(); i++) {
      const page = pageOf(pdf, i);
      const transform = page.getTransform() as Matrix;
      const toPage = seenToPage(transform, page.getBounds())!;
      const [x, y] = apply(transform, ...apply(toPage, 10, 20));
      assert.ok(Math.abs(x - 10) < 1e-6 && Math.abs(y - 20) < 1e-6);
      page.destroy();
    }
  });

  test('a picture is stretched from its bottom left to the box', () => {
    const toPage: Matrix = [1, 0, 0, -1, 0, 842];
    const m = pictureMatrix([10, 20, 100, 50], toPage);
    // The picture's top left, (0, 1), is the box's top left as seen.
    assert.deepEqual(apply(m, 0, 1), [10, 822]);
    assert.deepEqual(apply(m, 1, 0), [110, 772]);
  });

  test('numbers are written plainly', () => {
    assert.equal(num(-0), '0');
    assert.equal(num(1e-7), '0');
    assert.equal(num(-1e-7), '0');
    assert.equal(num(1234.567891), '1234.5679');
    assert.equal(num(14_400), '14400');
  });

  test('text is split into lines as the screen shows it', () => {
    assert.deepEqual(textLines('a\r\nb\rc\nd\te'), ['a', 'b', 'c', 'd e']);
    // An accent typed after its letter becomes one letter.
    assert.deepEqual(textLines('é'), ['é']);
  });
});

describe('putting things on pages', () => {
  test('each corner of a picture lands within half a point, at every turn and crop', async () => {
    for (const make of [made.turned, made.cropped]) {
      const file = await input(await make());
      const sizes = seenSizes(await openPdf(await readFile(file)));
      const things: Placed[] = sizes.flatMap((size, page) =>
        corners(size).map((box): Placed => ({
          kind: 'picture',
          page,
          box,
          file: red,
        })),
      );
      const { result } = await place(file, things);
      const pdf = await opened(result);
      for (const thing of things) {
        const [x, y, w, h] = thing.box;
        const found = await redIn(pdf, thing.page, [
          x - 5,
          y - 5,
          w + 10,
          h + 10,
        ]);
        near(found, thing.box, `page ${thing.page}`);
      }
    }
  });

  test('text lands where it was put at every turn and crop, and can be found', async () => {
    for (const make of [made.turned, made.cropped]) {
      const file = await input(await make());
      const sizes = seenSizes(await openPdf(await readFile(file)));
      const size = 15;
      const things: Placed[] = sizes.map((_, page) => ({
        kind: 'text',
        page,
        box: [40.5, 60.25, 200, 40],
        text: 'First\nSecond',
        size,
      }));
      const { result } = await place(file, things);
      const pdf = await opened(result);
      // As the browser lays out a line: Noto Sans is 1.069 high above its
      // line and 0.293 below.
      const top = firstBaseline(1.069, 0.293) - 1.069;
      for (let page = 0; page < sizes.length; page++) {
        const hits = pageOf(pdf, page).search('Second', '');
        assert.equal(hits.length, 1, `found on page ${page}`);
        const [ulx, uly] = hits[0][0];
        assert.ok(Math.abs(ulx - 40.5) <= 0.5, `left on page ${page}: ${ulx}`);
        const want = 60.25 + LINE_HEIGHT * size + top * size;
        assert.ok(Math.abs(uly - want) <= 0.5, `top on page ${page}: ${uly}`);
      }
    }
  });

  test('accents, Greek and Cyrillic are written, and read back', async () => {
    const words = 'Zoë Ελληνικά Кириллица Tiếng Việt Øre ß';
    const file = await input(await made.text(1));
    const { result } = await place(file, [
      { kind: 'text', page: 0, box: [50, 300, 400, 30], text: words, size: 12 },
    ]);
    const pdf = await opened(result);
    const text = pageOf(pdf, 0).toStructuredText('').asText();
    assert.ok(text.includes(words), text);
    assert.ok(pageOf(pdf, 0).search('Кириллица', '').length === 1);
  });

  test('blue text is written blue, and black as before', async () => {
    const file = await input(await made.text(1));
    const box: Box = [100, 400, 200, 40];
    const { result } = await place(file, [
      { kind: 'text', page: 0, box, text: 'MWM', size: 30, colour: 'blue' },
      {
        kind: 'text',
        page: 0,
        box: [100, 500, 200, 40],
        text: 'MWM',
        size: 30,
        colour: 'black',
      },
    ]);
    const engine = await loadEngine();
    const page = pageOf(await opened(result), 0);
    // Drawn three pixels to a point, so a stroke has pixels wholly in it.
    const pixmap = page.toPixmap(
      engine.Matrix.scale(3, 3),
      engine.ColorSpace.DeviceRGB,
      false,
    );
    const pixels = pixmap.getPixels();
    const stride = pixmap.getStride();
    /** The darkest pixel in a band, as red, green and blue. */
    const darkest = (top: number) => {
      let best = [255, 255, 255];
      for (let y = top * 3; y < (top + 36) * 3; y++) {
        for (let x = 300; x < 900; x++) {
          const at = y * stride + x * 3;
          const rgb = [pixels[at], pixels[at + 1], pixels[at + 2]];
          if (rgb[0] + rgb[1] + rgb[2] < best[0] + best[1] + best[2])
            best = rgb;
        }
      }
      return best;
    };
    const [r, g, b] = darkest(400);
    assert.ok(b > 150 && r < 60 && g < 90, `blue: ${[r, g, b]}`);
    assert.deepEqual(darkest(500), [0, 0, 0]);
  });

  test('a date as any Mac writes it can be saved and found again', async () => {
    const file = await input(await made.text(1));
    const locales = ['en-GB', 'en-US', 'de-DE', 'fr-FR', 'ru-RU', 'el-GR'];
    const dates = locales.flatMap((locale) =>
      DATE_STYLES.map((style) => formatDay('2026-12-02', style, locale)),
    );
    // Regions whose dates need letters Noto Sans hasn't fall back to ones
    // it has.
    for (const locale of ['ar-EG', 'ja-JP', 'zh-CN', 'hi-IN', 'th-TH'])
      dates.push(formatDay('2026-12-02', 'long', locale));
    const { result } = await place(
      file,
      dates.map((text, i) => ({
        kind: 'text',
        page: 0,
        box: [40, 30 + i * 22, 300, 20],
        text,
        size: 12,
      })),
    );
    const found = pageOf(await opened(result), 0)
      .toStructuredText('')
      .asText();
    for (const date of dates) assert.ok(found.includes(date), date);
  });

  test('a face goes into the file once, with only the letters used', async () => {
    const file = await input(await made.text(3));
    const things: Placed[] = [0, 1, 2].map((page) => ({
      kind: 'text',
      page,
      box: [50, 300, 300, 30],
      text: 'Hello',
      size: 12,
    }));
    const { result } = await place(file, things);
    const pdf = (await opened(result)).asPDF()!;
    const fonts = new Set<number>();
    for (let page = 0; page < 3; page++) {
      const list = pdf.findPage(page).get('Resources', 'Font');
      list.forEach((value, key) => {
        if (String(key).startsWith('OflFont')) fonts.add(value.asIndirect());
      });
    }
    assert.equal(fonts.size, 1);
    const [font] = fonts;
    const embedded = pdf
      .newIndirect(font)
      .get('DescendantFonts', 0, 'FontDescriptor', 'FontFile2')
      .readStream()
      .asUint8Array();
    const folder = fontFolder()!;
    const whole = trueType(
      decodeWoff2(
        new Uint8Array(await readFile(path.join(folder, FONT_FILES[0]))),
      ),
    );
    assert.ok(embedded.length > 0);
    assert.ok(
      embedded.length < whole.length / 4,
      `${embedded.length} of ${whole.length} bytes`,
    );
  });

  test('a picture used on several pages is in the file once', async () => {
    const file = await input(await made.text(3));
    const things: Placed[] = [0, 1, 2].map((page) => ({
      kind: 'picture',
      page,
      box: [50, 50, 64, 32],
      file: red,
    }));
    const { result } = await place(file, things);
    const pdf = (await opened(result)).asPDF()!;
    const pictures = new Set<number>();
    for (let page = 0; page < 3; page++) {
      pdf
        .findPage(page)
        .get('Resources', 'XObject')
        .forEach((value) => pictures.add(value.asIndirect()));
    }
    assert.equal(pictures.size, 1);
  });

  test('pages that shared their resources keep them as they were', async () => {
    // Every page of these documents names one shared dictionary.
    const file = await input(await made.text(2));
    const { result } = await place(file, [
      { kind: 'picture', page: 0, box: [50, 50, 64, 32], file: red },
      { kind: 'text', page: 0, box: [50, 150, 300, 30], text: 'Hi', size: 12 },
    ]);
    const pdf = (await opened(result)).asPDF()!;
    const other = pdf.findPage(1).get('Resources');
    assert.ok(other.get('XObject').isNull());
    other.get('Font').forEach((_, key) => {
      assert.ok(!String(key).startsWith('Ofl'), String(key));
    });
    assert.ok(pageOf(pdf, 1).toStructuredText('').asText().includes('Page 2'));
    assert.ok(pageOf(pdf, 0).toStructuredText('').asText().includes('Page 1'));
  });

  test('what a page leaves changed doesn’t move what is put on it', async () => {
    const engine = await loadEngine();
    const doc = new engine.PDFDocument();
    // Doubles everything after it, and never undoes it.
    doc.insertPage(
      -1,
      doc.addPage([0, 0, 595, 842], 0, {}, '2 0 0 2 0 0 cm 1 0 0 rg'),
    );
    const file = await input(doc.saveToBuffer({}).asUint8Array().slice());
    const box: Box = [100, 100, 64, 32];
    const { result } = await place(file, [
      { kind: 'picture', page: 0, box, file: red },
    ]);
    near(await redIn(await opened(result), 0, [90, 90, 90, 60]), box, 'page 0');
  });

  test('ticks and crosses are drawn, not written', async () => {
    const file = await input(await made.text(1));
    const before = pageOf(await openPdf(await readFile(file)), 0)
      .toStructuredText('')
      .asText();
    const { result } = await place(file, [
      { kind: 'tick', page: 0, box: [100, 300, 24, 24] },
      { kind: 'cross', page: 0, box: [140, 300, 24, 24] },
    ]);
    const pdf = await opened(result);
    assert.equal(pageOf(pdf, 0).toStructuredText('').asText(), before);
    const engine = await loadEngine();
    const pixmap = pageOf(pdf, 0).toPixmap(
      engine.Matrix.identity,
      engine.ColorSpace.DeviceGray,
      false,
    );
    const pixels = pixmap.getPixels();
    const stride = pixmap.getStride();
    const inked = (x0: number, y0: number) => {
      let dark = 0;
      for (let y = y0; y < y0 + 24; y++) {
        for (let x = x0; x < x0 + 24; x++)
          if (pixels[y * stride + x] < 128) dark++;
      }
      return dark;
    };
    assert.ok(inked(100, 300) > 20, 'the tick');
    assert.ok(inked(140, 300) > 20, 'the cross');
  });

  test('the PDF it was made from is never changed', async () => {
    const file = await input(await made.withForm());
    const was = sha(await readFile(file));
    await place(
      file,
      [
        {
          kind: 'text',
          page: 0,
          box: [50, 300, 300, 30],
          text: 'Hi',
          size: 12,
        },
      ],
      { flatten: true },
    );
    assert.equal(sha(await readFile(file)), was);
  });
});

describe('making it permanent', () => {
  test('fields and notes are drawn into the page when asked', async () => {
    const file = await input(await made.withForm());
    const kept = await opened((await place(file, [])).result);
    assert.ok(pageOf(kept, 0).getWidgets().length > 0);
    const flat = await opened(
      (await place(file, [], { flatten: true })).result,
    );
    assert.equal(pageOf(flat, 0).getWidgets().length, 0);
    assert.equal(pageOf(flat, 0).getAnnotations().length, 0);
  });
});

describe('when it can’t be done', () => {
  /** Runs `things` on a one-page PDF and expects `words`, with nothing
   *  left in the job's folder. */
  async function refused(
    things: Placed[],
    words: string,
    options: Parameters<typeof place>[2] = {},
    bytes?: Uint8Array,
  ) {
    const file = await input(bytes ?? (await made.text(1)));
    const dir = await folder();
    await assert.rejects(
      runPlace(
        {
          kind: 'place',
          input: file,
          things,
          fields: options.fields ?? [],
          flatten: false,
        },
        {
          dir,
          secrets: options.secrets ?? {},
          signal: options.signal ?? new AbortController().signal,
          progress: () => {},
        },
      ),
      (error: unknown) => error instanceof Error && error.message === words,
    );
    assert.deepEqual(await readdir(dir), []);
  }

  test('a letter no face has is named', async () => {
    await refused(
      [
        {
          kind: 'text',
          page: 0,
          box: [50, 50, 300, 30],
          text: 'Hi 中',
          size: 12,
        },
      ],
      noLetter('中'),
    );
  });

  test('a page the PDF doesn’t have', async () => {
    await refused([{ kind: 'tick', page: 1, box: [50, 50, 20, 20] }], CHANGED);
  });

  test('a picture that is missing, not a picture, or a link', async () => {
    const dir = await folder();
    const notPicture = path.join(dir, 'not.png');
    await writeFile(notPicture, 'not a picture');
    const link = path.join(dir, 'link.png');
    await symlink(red, link);
    for (const file of [path.join(dir, 'gone.png'), notPicture, link, dir]) {
      await refused(
        [{ kind: 'picture', page: 0, box: [50, 50, 64, 32], file }],
        PICTURE_BROKEN,
      );
    }
  });

  test('a form field the PDF doesn’t have', async () => {
    await refused([], CHANGED, { fields: [{ name: 'a', value: 'b' }] });
  });

  test('a locked PDF needs its password, and the copy keeps it', async () => {
    const password = 'Ünïcode, pass';
    const bytes = await made.locked(password);
    await refused(
      [{ kind: 'tick', page: 0, box: [50, 50, 20, 20] }],
      LOCKED,
      { secrets: { open: ['wrong'] } },
      bytes,
    );
    const file = await input(bytes);
    const { result } = await place(
      file,
      [{ kind: 'tick', page: 0, box: [50, 50, 20, 20] }],
      { secrets: { open: [password] } },
    );
    const pdf = await openPdf(await readFile(result.files[0]));
    assert.ok(pdf.needsPassword());
    assert.ok(pdf.authenticatePassword(password));
  });

  test('a job no longer wanted stops, leaving nothing', async () => {
    const stop = new AbortController();
    stop.abort();
    await refused(
      [{ kind: 'tick', page: 0, box: [50, 50, 20, 20] }],
      CANCELLED,
      {
        signal: stop.signal,
      },
    );
  });
});
