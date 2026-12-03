// SPDX-License-Identifier: GPL-3.0-or-later
// The stamp job, run for real on made-up PDFs: page numbers read back from
// each page's words at each of the nine places, on turned and odd-sized
// pages; the first page left out; a watermark of words and of a picture,
// where it lands and how faint it is; only the pages chosen; a locked PDF;
// what can't be written; and that the PDF given is left as it was.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { CANCELLED } from '../../../src/pdf/messages';
import {
  type EngineDocument,
  loadEngine,
  openPdf,
} from '../../../src/pdf/worker/engine';
import { noLetter } from '../../../src/pdf/worker/fonts';
import {
  CHANGED,
  LOCKED,
  NOTHING_TO_WRITE,
  PICTURE_BROKEN,
  runStamp,
} from '../../../src/pdf/worker/stamp';
import type { JobSecrets } from '../../../shared/pdf/jobs';
import {
  FIRST_NUMBERS,
  FIRST_WATERMARK,
  NUMBER_MARGIN,
  type PageNumbers,
  SPOTS,
  type Stamp,
  type Watermark,
  middleBox,
  watermarkSize,
} from '../../../shared/pdf/stamp';
import * as made from './documents';

let root = '';
let count = 0;
let red = '';

before(async () => {
  // The temporary folder is reached through a link on a Mac.
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'pdf-stamp-')));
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

async function folder(): Promise<string> {
  return realpath(await mkdtemp(path.join(root, `job-${count++}-`)));
}

async function input(bytes: Uint8Array): Promise<string> {
  const file = path.join(await folder(), 'in.pdf');
  await writeFile(file, bytes);
  return file;
}

async function stampOn(
  file: string,
  stamp: Stamp,
  options: {
    picture?: string;
    secrets?: JobSecrets;
    signal?: AbortSignal;
  } = {},
) {
  const result = await runStamp(
    {
      kind: 'stamp',
      input: file,
      stamp,
      ...(options.picture && { picture: options.picture }),
    },
    {
      dir: await folder(),
      secrets: options.secrets ?? {},
      signal: options.signal ?? new AbortController().signal,
      progress: () => {},
    },
  );
  assert.equal(result.files.length, 1);
  const pdf = await openPdf(await readFile(result.files[0]));
  // A locked PDF's copy is locked with the same password.
  const password = options.secrets?.open?.[0];
  if (password) {
    assert.ok(pdf.needsPassword());
    assert.ok(pdf.authenticatePassword(password));
  }
  return pdf;
}

/** Each line of a page's words, with its box as seen, in whole points. */
function linesOf(pdf: EngineDocument, index: number) {
  const page = pdf.loadPage(index);
  try {
    const read = JSON.parse(page.toStructuredText('').asJSON()) as {
      blocks: {
        lines?: {
          text: string;
          bbox: { x: number; y: number; w: number; h: number };
        }[];
      }[];
    };
    return read.blocks.flatMap((block) => block.lines ?? []);
  } finally {
    page.destroy();
  }
}

function seenSize(pdf: EngineDocument, index: number): [number, number] {
  const page = pdf.loadPage(index);
  const [x0, y0, x1, y1] = page.getBounds();
  page.destroy();
  return [x1 - x0, y1 - y0];
}

/** The smallest box holding every pixel of a page, drawn 2 pixels to a
 *  point, that `wanted` picks, within the middle `middle` share of the
 *  page; and the darkest red, green and blue there. */
async function pixelsOf(
  pdf: EngineDocument,
  index: number,
  wanted: (r: number, g: number, b: number) => boolean,
  middle = 1,
) {
  const engine = await loadEngine();
  const scale = 2;
  const page = pdf.loadPage(index);
  const pixmap = page.toPixmap(
    engine.Matrix.scale(scale, scale),
    engine.ColorSpace.DeviceRGB,
    false,
  );
  const [width, height, stride] = [
    pixmap.getWidth(),
    pixmap.getHeight(),
    pixmap.getStride(),
  ];
  const pixels = pixmap.getPixels();
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  let darkest = [255, 255, 255];
  const [left, top] = [(width * (1 - middle)) / 2, (height * (1 - middle)) / 2];
  for (let y = Math.floor(top); y < height - top; y++) {
    for (let x = Math.floor(left); x < width - left; x++) {
      const at = y * stride + x * 3;
      const [r, g, b] = [pixels[at], pixels[at + 1], pixels[at + 2]];
      if (!wanted(r, g, b)) continue;
      x0 = Math.min(x0, x);
      y0 = Math.min(y0, y);
      x1 = Math.max(x1, x + 1);
      y1 = Math.max(y1, y + 1);
      if (r + g + b < darkest[0] + darkest[1] + darkest[2]) darkest = [r, g, b];
    }
  }
  pixmap.destroy();
  page.destroy();
  return {
    box: [x0 / scale, y0 / scale, (x1 - x0) / scale, (y1 - y0) / scale],
    darkest,
  };
}

const sha = (bytes: Uint8Array) =>
  createHash('sha256').update(bytes).digest('hex');

const numbers = (over: Partial<PageNumbers>): PageNumbers => ({
  ...FIRST_NUMBERS,
  ...over,
});
const watermark = (over: Partial<Watermark>): Watermark => ({
  ...FIRST_WATERMARK,
  ...over,
});

describe('page numbers', () => {
  test('are written at each of the nine places, the margin from the edges', async () => {
    const file = await input(await made.text(2));
    for (const spot of SPOTS) {
      const pdf = await stampOn(file, numbers({ spot, style: 'of' }));
      const [w, h] = seenSize(pdf, 1);
      const line = linesOf(pdf, 1).find(({ text }) => text === '2 of 2');
      assert.ok(line, spot);
      const { x, y, w: lw, h: lh } = line.bbox;
      const column = SPOTS.indexOf(spot) % 3;
      const row = Math.floor(SPOTS.indexOf(spot) / 3);
      // The words' own box is within a point or two of the line's.
      const slack = 3;
      if (column === 0) assert.ok(Math.abs(x - NUMBER_MARGIN) <= slack, spot);
      if (column === 1) assert.ok(Math.abs(x + lw / 2 - w / 2) <= slack, spot);
      if (column === 2) {
        assert.ok(Math.abs(x + lw - (w - NUMBER_MARGIN)) <= slack, spot);
      }
      if (row === 0) assert.ok(Math.abs(y - NUMBER_MARGIN) <= slack, spot);
      if (row === 1) assert.ok(Math.abs(y + lh / 2 - h / 2) <= slack, spot);
      if (row === 2) {
        assert.ok(Math.abs(y + lh - (h - NUMBER_MARGIN)) <= slack, spot);
      }
      pdf.destroy();
    }
  });

  test('read the right way up on turned pages, at the bottom as seen', async () => {
    const pdf = await stampOn(
      await input(await made.turned()),
      numbers({ spot: 'bottom-right', style: 'page-of' }),
    );
    for (let index = 0; index < pdf.countPages(); index++) {
      const [w, h] = seenSize(pdf, index);
      const text = `Page ${index + 1} of ${pdf.countPages()}`;
      const line = linesOf(pdf, index).find((one) => one.text === text);
      assert.ok(line, `page ${index + 1}`);
      // Read across, not up or down: wider than tall.
      assert.ok(line.bbox.w > line.bbox.h * 2, `page ${index + 1}`);
      assert.ok(line.bbox.x + line.bbox.w > w - NUMBER_MARGIN - 3);
      assert.ok(line.bbox.y + line.bbox.h > h - NUMBER_MARGIN - 3);
    }
  });

  test('leave the first page out and count on from the next', async () => {
    const pdf = await stampOn(
      await input(await made.mixedSizes()),
      numbers({ style: 'page', start: 5, skipFirst: true }),
    );
    const texts = (index: number) => linesOf(pdf, index).map((l) => l.text);
    assert.ok(!texts(0).some((text) => /^Page 5$/.test(text)));
    for (let index = 1; index < pdf.countPages(); index++) {
      assert.ok(texts(index).includes(`Page ${index + 4}`), `page ${index}`);
    }
  });

  test('a locked PDF is numbered with its password, and its copy stays locked', async () => {
    const file = await input(await made.locked('Rhubarb-42'));
    await assert.rejects(stampOn(file, FIRST_NUMBERS), { message: LOCKED });
    const pdf = await stampOn(file, FIRST_NUMBERS, {
      secrets: { open: ['Rhubarb-42'] },
    });
    assert.ok(linesOf(pdf, 0).some(({ text }) => text === '1'));
  });

  test('leave the PDF given as it was', async () => {
    const file = await input(await made.text(3));
    const before = sha(await readFile(file));
    await stampOn(file, FIRST_NUMBERS);
    assert.equal(sha(await readFile(file)), before);
  });

  test('stop when cancelled', async () => {
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      stampOn(await input(await made.text(3)), FIRST_NUMBERS, {
        signal: stop.signal,
      }),
      { message: CANCELLED },
    );
  });
});

describe('watermarks', () => {
  test('of words lie across the middle, faint, on every page', async () => {
    const pdf = await stampOn(
      await input(await made.mixedSizes()),
      watermark({ text: 'CONFIDENTIAL', angle: 45, opacity: 0.25 }),
    );
    for (let index = 0; index < pdf.countPages(); index++) {
      const line = linesOf(pdf, index).find((l) => l.text === 'CONFIDENTIAL');
      assert.ok(line, `page ${index + 1}`);
      const [w, h] = seenSize(pdf, index);
      const { x, y, w: lw, h: lh } = line.bbox;
      assert.ok(Math.abs(x + lw / 2 - w / 2) <= 4, `page ${index + 1}`);
      assert.ok(Math.abs(y + lh / 2 - h / 2) <= 4, `page ${index + 1}`);
      // Turned: its box is as tall as it is wide, near enough.
      assert.ok(lh > lw / 3, `page ${index + 1}`);
    }
    // Drawn in black at a quarter: its darkest is a light grey.
    const { darkest } = await pixelsOf(
      pdf,
      0,
      (r, g, b) => r === g && g === b && r < 250,
      // The middle, clear of the page's own words.
      0.3,
    );
    assert.ok(darkest[0] > 170 && darkest[0] < 215, String(darkest));
  });

  test('of a picture fill the place worked out for it, at its strength', async () => {
    const share = 0.5;
    const pdf = await stampOn(
      await input(await made.text(2)),
      watermark({ text: '', angle: 0, opacity: 1, share }),
      { picture: red },
    );
    const size = seenSize(pdf, 0);
    const [w, h] = watermarkSize(size, 2, 0, share);
    const want = middleBox(size, w, h);
    const { box } = await pixelsOf(
      pdf,
      0,
      (r, g, b) => r > 200 && g < 80 && b < 80,
    );
    box.forEach((side, i) =>
      assert.ok(Math.abs(side - want[i]) <= 1, `${box} is not ${want}`),
    );

    // Half strength: pink, not red.
    const faint = await stampOn(
      await input(await made.text(1)),
      watermark({ text: '', angle: 0, opacity: 0.5, share }),
      { picture: red },
    );
    const { darkest } = await pixelsOf(
      faint,
      0,
      (r, g, b) => r > 200 && g < 200 && g === b,
    );
    assert.ok(darkest[1] > 100 && darkest[1] < 150, String(darkest));
  });

  test('go only on the pages chosen', async () => {
    const pdf = await stampOn(
      await input(await made.text(4)),
      watermark({ text: 'COPY', pages: [1, 3] }),
    );
    const has = (index: number) =>
      linesOf(pdf, index).some(({ text }) => text === 'COPY');
    assert.deepEqual([0, 1, 2, 3].map(has), [false, true, false, true]);
  });

  test('on pages the PDF no longer has fail, saying it changed', async () => {
    await assert.rejects(
      stampOn(await input(await made.text(2)), watermark({ pages: [5] })),
      { message: CHANGED },
    );
  });

  test('say which letter they can’t write, and that a picture is broken', async () => {
    const file = await input(await made.text(1));
    await assert.rejects(stampOn(file, watermark({ text: 'नमस्ते' })), {
      message: noLetter('न'),
    });
    await assert.rejects(stampOn(file, watermark({ text: '​' })), (error) =>
      [NOTHING_TO_WRITE, noLetter('​')].includes((error as Error).message),
    );
    const broken = path.join(root, 'broken.png');
    await writeFile(broken, 'not a picture at all');
    await assert.rejects(
      stampOn(file, watermark({ text: '' }), { picture: broken }),
      { message: PICTURE_BROKEN },
    );
  });

  test('keep what the pages had, and add their own see-through state', async () => {
    const file = await input(await made.withForm());
    const pdf = await stampOn(file, watermark({ text: 'DRAFT' }));
    const doc = pdf.asPDF()!;
    const page = doc.findPage(0);
    const states = page.getInheritable('Resources').get('ExtGState');
    let opacities = 0;
    states.forEach((state) => {
      const ca = state.resolve().get('ca');
      if (!ca.isNull()) {
        opacities++;
        assert.ok(Math.abs(ca.asNumber() - FIRST_WATERMARK.opacity) < 1e-6);
      }
    });
    assert.equal(opacities, 1);
    // The form is still there to fill in.
    assert.ok(linesOf(pdf, 0).some(({ text }) => text === 'DRAFT'));
    assert.ok(doc.countObjects() > 0);
  });
});
