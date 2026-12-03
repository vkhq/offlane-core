// Drawing pages as pictures, with the real engine, on the test documents:
// their size as seen, white behind them, annotations drawn, and JPEG or
// PNG as the page and width call for.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import sharp from 'sharp';

import {
  CANCELLED,
  PAGE_NOT_DRAWN,
  PICTURE_WIDTHS,
  type PagePicture,
  priorityOf,
} from '../../../src/pdf/messages';
import { WorkFailure } from '../../../src/pdf/worker/context';
import { loadEngine, openPdf } from '../../../src/pdf/worker/engine';
import {
  NOT_OPEN,
  STILL_LOCKED,
  answerOpen,
  forget,
} from '../../../src/pdf/worker/open';
import {
  LARGE_QUALITY,
  MAX_PICTURE_PIXELS,
  MAX_PICTURE_SIDE,
  SMALL_QUALITY,
  answerPicture,
  drawPage,
  pictureFormat,
  pictureShape,
  shareOf,
} from '../../../src/pdf/worker/render';
import { pagePriorities, pageWidths } from '../../../shared/pdf/pageUrl';
import type { PdfId } from '../../../shared/pdf/types';
import * as made from './documents';

const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'pdf-render-')));
after(() => rmSync(dir, { recursive: true, force: true }));

let next = 0;
const newDoc = (): PdfId => `render_${String(next++).padStart(16, '0')}`;
const used: PdfId[] = [];
afterEach(() => {
  for (const doc of used.splice(0)) forget(doc);
});

const signal = new AbortController().signal;

/** A picture's size in pixels and its format, as a picture reader says. */
async function look(picture: PagePicture) {
  const meta = await sharp(picture.bytes).metadata();
  return { width: meta.width, height: meta.height, format: meta.format };
}

/** The colour of the pixel at `x`, `y` of a picture. */
async function pixel(picture: PagePicture, x: number, y: number) {
  const { data, info } = await sharp(picture.bytes)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [data[at], data[at + 1], data[at + 2]];
}

/** Draws page `index` of a document made from `bytes`. */
async function draw(
  bytes: Uint8Array,
  index: number,
  width: 160 | 320 | 640 | 1280 | 2400,
) {
  const engine = await loadEngine();
  const document = await openPdf(bytes.slice());
  try {
    return drawPage(engine, document, index, width);
  } finally {
    document.destroy();
  }
}

/** Whether `seen` is `expected` pixels, give or take the one the engine may
 *  round a page's edge out by. */
const near = (seen: number | undefined, expected: number, what = '') =>
  assert.ok(
    seen !== undefined && Math.abs(seen - expected) <= 1,
    `${what} ${seen} is not ${expected}`,
  );

const fails = (words: string) => (error: unknown) =>
  error instanceof WorkFailure && error.message === words;

describe('the size and kind of a page’s picture', () => {
  test('a page is drawn as wide as asked, keeping its shape', () => {
    const shape = pictureShape(595, 842, 320);
    assert.ok(shape);
    assert.equal(shape.width, 320);
    assert.equal(shape.height, Math.round((842 * 320) / 595));
  });

  test('a page far taller than wide is drawn smaller, never past the longest side', () => {
    const shape = pictureShape(100, 1_000_000, 2400);
    assert.ok(shape);
    assert.equal(shape.height, MAX_PICTURE_SIDE);
    assert.ok(shape.width >= 1 && shape.width < 2400);
  });

  test('a page big both ways is drawn with no more than the most pixels', () => {
    const shape = pictureShape(1000, 6000, 2400);
    assert.ok(shape);
    assert.ok(shape.width * shape.height <= MAX_PICTURE_PIXELS * 1.01);
    assert.ok(shape.width < 2400);
    // Its shape is kept.
    assert.ok(Math.abs(shape.height / shape.width - 6) < 0.01);
  });

  test('a page as thin as a line is still a pixel high', () => {
    assert.deepEqual(pictureShape(10_000, 0.001, 160)?.height, 1);
  });

  test('a page with no size has no picture', () => {
    for (const [w, h] of [
      [0, 842],
      [595, -1],
      [Number.NaN, 842],
      [595, Number.POSITIVE_INFINITY],
    ])
      assert.equal(pictureShape(w, h, 160), null);
    assert.equal(pictureShape(595, 842, 0), null);
  });

  test('small pictures are JPEG at 80, whatever is on the page', () => {
    for (const width of [160, 320, 640])
      for (const share of [0, 0.4, 1])
        assert.deepEqual(pictureFormat(width, share), {
          type: 'image/jpeg',
          quality: SMALL_QUALITY,
        });
  });

  test('wide pictures of text are PNG, and of photographs JPEG at 90', () => {
    for (const width of [1280, 2400]) {
      assert.deepEqual(pictureFormat(width, 0), { type: 'image/png' });
      assert.deepEqual(pictureFormat(width, 0.49), { type: 'image/png' });
      assert.deepEqual(pictureFormat(width, 0.5), {
        type: 'image/jpeg',
        quality: LARGE_QUALITY,
      });
    }
  });

  test('pictures cover at most the whole page, however they overlap', () => {
    assert.equal(shareOf([], 100), 0);
    assert.equal(shareOf([25, 25], 100), 0.5);
    assert.equal(shareOf([100, 100], 100), 1);
    assert.equal(shareOf([Number.NaN, -5, 10], 100), 0.1);
    assert.equal(shareOf([10], 0), 0);
  });

  test('widths and priorities are named once, for pages and the reader alike', () => {
    assert.equal(PICTURE_WIDTHS, pageWidths);
    assert.deepEqual(pagePriorities.map(priorityOf), [0, 1, 2]);
  });
});

describe('drawing pages with the engine', () => {
  test('a text page, small, is a JPEG that wide, white where nothing is drawn', async () => {
    const picture = await draw(await made.text(2), 1, 160);
    assert.equal(picture.type, 'image/jpeg');
    assert.equal(picture.width, 160);
    const seen = await look(picture);
    assert.equal(seen.format, 'jpeg');
    assert.equal(seen.width, 160);
    near(seen.height, (842 * 160) / 595);
    for (const value of await pixel(picture, 2, 2)) assert.ok(value >= 250);
  });

  test('a text page, wide, is a PNG', async () => {
    const picture = await draw(await made.text(1), 0, 1280);
    assert.equal(picture.type, 'image/png');
    assert.equal((await look(picture)).format, 'png');
  });

  test('a scanned page, wide, stays a JPEG', async () => {
    const picture = await draw(await made.scan(1), 0, 1280);
    assert.equal(picture.type, 'image/jpeg');
    assert.equal((await look(picture)).width, 1280);
  });

  test('every width in the list draws', async () => {
    const bytes = await made.text(1);
    for (const width of PICTURE_WIDTHS) {
      const picture = await draw(bytes, 0, width);
      assert.equal((await look(picture)).width, width);
    }
  });

  test('turned pages are drawn as they are seen', async () => {
    const bytes = await made.turned();
    for (const [index, turn] of made.turns.entries()) {
      const seen = await look(await draw(bytes, index, 320));
      assert.equal(seen.width, 320);
      const [w, h] =
        turn % 180 === 0 ? made.sizes.a4 : [...made.sizes.a4].reverse();
      near(seen.height, (h * 320) / w, `turn ${turn}`);
    }
  });

  test('cropped pages are drawn as their crop box', async () => {
    const bytes = await made.cropped();
    for (const [index, { box, turn }] of made.crops.entries()) {
      const seen = await look(await draw(bytes, index, 320));
      let [w, h] = [box[2] - box[0], box[3] - box[1]];
      if (turn % 180 !== 0) [w, h] = [h, w];
      near(seen.height, (h * 320) / w, `crop ${index}`);
    }
  });

  test('form fields and annotations are drawn with the page', async () => {
    const engine = await loadEngine();
    const document = await openPdf((await made.withForm()).slice());
    try {
      const page = document.loadPage(0);
      const [x0, , x1] = page.getBounds();
      const scale = 320 / (x1 - x0);
      const bare = page.toPixmap(
        engine.Matrix.scale(scale, scale),
        engine.ColorSpace.DeviceRGB,
        false,
        false,
      );
      const plain = Buffer.from(bare.getPixels());
      bare.destroy();
      page.destroy();
      const picture = drawPage(engine, document, 0, 320);
      const { data } = await sharp(picture.bytes)
        .raw()
        .toBuffer({ resolveWithObject: true });
      // The fields drawn over the page change many pixels from the page
      // drawn bare; JPEG alone changes only a few by much.
      let differ = 0;
      for (let i = 0; i < Math.min(plain.length, data.length); i++)
        if (Math.abs(plain[i] - data[i]) > 64) differ += 1;
      assert.ok(differ > 300, `only ${differ} values differ`);
    } finally {
      document.destroy();
    }
  });

  test('pictures in every colour kind are drawn', async () => {
    const bytes = await made.pictures();
    const engine = await loadEngine();
    const document = await openPdf(bytes.slice());
    try {
      for (let i = 0; i < document.countPages(); i++) {
        const picture = drawPage(engine, document, i, 640);
        assert.ok((await look(picture)).width === 640);
      }
    } finally {
      document.destroy();
    }
  });

  test('a page past the end, or before the start, isn’t drawn', async () => {
    const engine = await loadEngine();
    const document = await openPdf((await made.text(2)).slice());
    try {
      for (const index of [2, -1, 1.5, 100_000])
        assert.throws(
          () => drawPage(engine, document, index, 160),
          fails(PAGE_NOT_DRAWN),
        );
    } finally {
      document.destroy();
    }
  });

  test('a picture no longer wanted is not finished', async () => {
    const engine = await loadEngine();
    const document = await openPdf((await made.text(1)).slice());
    const stop = new AbortController();
    stop.abort();
    try {
      assert.throws(
        () => drawPage(engine, document, 0, 160, stop.signal),
        fails(CANCELLED),
      );
    } finally {
      document.destroy();
    }
  });
});

describe('the reader’s picture ask', () => {
  /** Opens a file of `bytes` in the reader as a new document. */
  async function open(bytes: Uint8Array) {
    const file = path.join(dir, `${next}.pdf`);
    writeFileSync(file, bytes);
    const doc = newDoc();
    used.push(doc);
    const opened = await answerOpen(
      { do: 'open', doc, path: file },
      { signal },
    );
    return { doc, opened };
  }

  test('draws a page of an open document', async () => {
    const { doc } = await open(await made.text(3));
    const picture = await answerPicture(
      { do: 'picture', doc, page: 2, width: 320 },
      { signal },
    );
    assert.equal(picture.type, 'image/jpeg');
    assert.equal((await look(picture)).width, 320);
  });

  test('a document not open, or still locked, isn’t drawn', async () => {
    await assert.rejects(
      answerPicture(
        { do: 'picture', doc: newDoc(), page: 0, width: 160 },
        { signal },
      ),
      fails(NOT_OPEN),
    );
    const { doc, opened } = await open(await made.locked('Made Up 1'));
    assert.equal(opened.state, 'locked');
    await assert.rejects(
      answerPicture({ do: 'picture', doc, page: 0, width: 160 }, { signal }),
      fails(STILL_LOCKED),
    );
  });

  test('a damaged file’s pages draw as far as they can', async () => {
    const { doc, opened } = await open(await made.truncated());
    assert.equal(opened.state, 'ready');
    const picture = await answerPicture(
      { do: 'picture', doc, page: 0, width: 160 },
      { signal },
    );
    assert.ok(picture.bytes.length > 0);
  });
});
