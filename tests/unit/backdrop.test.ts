// SPDX-License-Identifier: GPL-3.0-or-later
// Backdrops: where a picture goes for each shape, what a page or a run may
// send, and the drawing on real pictures in a temporary folder, through
// Mark Up Image and Add Backdrop alike.
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import sharp from 'sharp';

import {
  type Backdrop,
  DEFAULT_BACKDROP,
  FILLS,
  MOST_CORNERS,
  MOST_SPACE,
  TOO_LARGE,
  backdropLayout,
  backdropOfValues,
  fillSvg,
  readBackdrop,
} from '../../shared/images/backdrop';
import {
  NOTHING_MARKED,
  type MarkUp,
  readMarkUp,
  saveReason,
} from '../../shared/images/markup';
import { recipeUses } from '../../shared/recipes/tools';
import { toolExposure } from '../../shared/core/exposure';
import type { ToolJob } from '../../shared/tools';
import { defaultValues, parseValues } from '../../shared/tools';
import { checkOp } from '../../src/images/messages';
import type { OsImage } from '../../src/images/os-image';
import { setImageRunner } from '../../src/images/pool';
import { processImage } from '../../src/images/work';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import handler from '../../tools/images/add-backdrop/handler';
import { options } from '../../tools/images/add-backdrop/options';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'backdrop-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const fresh = (name: string) =>
  mkdtempSync(path.join(root, `${name}-${made++}-`));

const saved = (name: string, bytes: Buffer) => {
  const at = path.join(fresh('in'), name);
  writeFileSync(at, bytes);
  return at;
};

const noOs: OsImage = {
  available: () => false,
  decode: async () => {
    throw new Error('No sips here.');
  },
  decodeRaw: async () => {
    throw new Error('No sips here.');
  },
  encodeHeic: async () => {
    throw new Error('No sips here.');
  },
};

const plain = (overrides: Partial<Backdrop> = {}): Backdrop => ({
  fill: '#336699',
  shape: 'fit',
  space: 10,
  corners: 0,
  shadow: 'none',
  ...overrides,
});

/** A picture all one colour, opaque. */
const solid = (width: number, height: number, colour: string) =>
  sharp({ create: { width, height, channels: 3, background: colour } })
    .png()
    .toBuffer();

/** A file's pixels, as red, green, blue and alpha. */
async function pixels(file: string) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return {
    width: info.width,
    height: info.height,
    channels: (await sharp(file).metadata()).channels,
    at: (x: number, y: number) => {
      const i = (y * info.width + x) * 4;
      return [...data.subarray(i, i + 4)];
    },
  };
}

const near = (got: number[], want: number[], within = 2) =>
  assert.ok(
    got.every((value, i) => Math.abs(value - want[i]) <= within),
    `${got} is not ${want}`,
  );

const backdropRun = (input: string, backdrop: Backdrop) =>
  processImage(
    { input, dir: fresh('job'), op: { kind: 'backdrop', backdrop } },
    { os: noOs },
  );

describe('where the picture goes', () => {
  test('each shape is its ratio, holding the picture and its room', () => {
    const shapes = [
      ['16:9', 16 / 9],
      ['1:1', 1],
      ['4:5', 4 / 5],
    ] as const;
    for (const [w, h] of [
      [1600, 900],
      [900, 1600],
      [1000, 1000],
      [3000, 400],
      [37, 501],
    ]) {
      for (const [shape, ratio] of shapes) {
        const layout = backdropLayout(w, h, plain({ shape }))!;
        const room = Math.round(Math.max(w, h) * 0.1);
        assert.ok(
          Math.abs(layout.width / layout.height - ratio) < 2 / layout.height,
          `${w}×${h} ${shape}: ${layout.width}×${layout.height}`,
        );
        assert.ok(layout.width >= w + room * 2);
        assert.ok(layout.height >= h + room * 2);
        // In the middle, to the pixel.
        assert.ok(Math.abs(layout.width - w - 2 * layout.left) <= 1);
        assert.ok(Math.abs(layout.height - h - 2 * layout.top) <= 1);
      }
    }
  });

  test('the smallest whole that fits: room first, then the shape', () => {
    const layout = backdropLayout(1600, 900, plain({ shape: '16:9' }))!;
    assert.deepEqual([layout.width, layout.height], [2169, 1220]);
    // Room on the long side sets it; the short side grows to the shape.
    const square = backdropLayout(1600, 900, plain({ shape: '1:1' }))!;
    assert.deepEqual([square.width, square.height], [1920, 1920]);
    const tall = backdropLayout(1600, 900, plain({ shape: '4:5' }))!;
    assert.deepEqual([tall.width, tall.height], [1920, 2400]);
  });

  test('Fit with no room is the picture itself', () => {
    const layout = backdropLayout(640, 480, plain({ space: 0 }))!;
    assert.deepEqual(
      [layout.width, layout.height, layout.left, layout.top],
      [640, 480, 0, 0],
    );
  });

  test('room and corners are shares of the picture, so sizes look alike', () => {
    const small = backdropLayout(400, 300, plain({ corners: 5 }))!;
    const large = backdropLayout(4000, 3000, plain({ corners: 5 }))!;
    assert.equal(small.radius * 10, large.radius);
    assert.equal(small.left * 10, large.left);
    // Never rounder than half the short side.
    assert.equal(
      backdropLayout(10, 400, plain({ corners: MOST_CORNERS }))!.radius,
      3,
    );
  });

  test('a shadow grows with the picture, but its blur stops somewhere', () => {
    const soft = backdropLayout(1000, 500, plain({ shadow: 'soft' }))!.shadow!;
    const strong = backdropLayout(
      1000,
      500,
      plain({ shadow: 'strong' }),
    )!.shadow!;
    assert.ok(strong.blur > soft.blur && strong.opacity > soft.opacity);
    assert.equal(backdropLayout(1000, 500, plain())!.shadow, null);
    const huge = backdropLayout(20_000, 100, plain({ shadow: 'strong' }))!;
    assert.equal(huge.shadow!.blur, 120);
  });

  test('a whole larger than the worker takes is refused', () => {
    assert.equal(
      backdropLayout(60_000, 100, plain({ space: MOST_SPACE })),
      null,
    );
    assert.equal(
      backdropLayout(16_000, 16_000, plain({ shape: '16:9' })),
      null,
    );
  });
});

describe('what may be sent', () => {
  test('a backdrop as a page sends one', () => {
    assert.deepEqual(readBackdrop(DEFAULT_BACKDROP), DEFAULT_BACKDROP);
    assert.deepEqual(readBackdrop(plain({ fill: '#AABBCC' })), {
      ...plain(),
      fill: '#aabbcc',
    });
  });

  test('anything else is refused whole', () => {
    const wrong: unknown[] = [
      null,
      [],
      'sky',
      { ...DEFAULT_BACKDROP, fill: 'url(#x)' },
      { ...DEFAULT_BACKDROP, fill: '#abc' },
      { ...DEFAULT_BACKDROP, fill: '"/><script>' },
      { ...DEFAULT_BACKDROP, fill: 'toString' },
      { ...DEFAULT_BACKDROP, shape: '3:2' },
      { ...DEFAULT_BACKDROP, shadow: 'huge' },
      { ...DEFAULT_BACKDROP, space: -1 },
      { ...DEFAULT_BACKDROP, space: MOST_SPACE + 1 },
      { ...DEFAULT_BACKDROP, space: Number.NaN },
      { ...DEFAULT_BACKDROP, space: '8' },
      { ...DEFAULT_BACKDROP, corners: MOST_CORNERS + 0.5 },
      { ...DEFAULT_BACKDROP, corners: Infinity },
    ];
    for (const value of wrong)
      assert.equal(readBackdrop(value), null, value as string);
  });

  test('Mark Up takes a backdrop, alone or with marks, and none when left out', () => {
    const base = { width: 100, height: 50, marks: [], crop: null };
    assert.equal(readMarkUp(base), null);
    assert.deepEqual(readMarkUp({ ...base, backdrop: DEFAULT_BACKDROP }), {
      ...base,
      backdrop: DEFAULT_BACKDROP,
    });
    assert.equal(readMarkUp({ ...base, backdrop: null }), null);
    assert.equal(
      readMarkUp({ ...base, backdrop: { ...DEFAULT_BACKDROP, shape: 'x' } }),
      null,
    );
    const marked = {
      ...base,
      marks: [{ kind: 'cover', box: [0, 0, 5, 5], colour: '#000000' }],
    };
    // A page that knows nothing of backdrops sends what it always did.
    assert.equal('backdrop' in readMarkUp(marked)!, false);
    assert.equal(saveReason({ ...base }), NOTHING_MARKED);
    assert.equal(saveReason({ ...base, backdrop: DEFAULT_BACKDROP }), '');
  });

  test('the worker checks a backdrop again', () => {
    assert.deepEqual(
      checkOp({ kind: 'backdrop', backdrop: DEFAULT_BACKDROP }),
      {
        kind: 'backdrop',
        backdrop: DEFAULT_BACKDROP,
      },
    );
    assert.equal(
      checkOp({
        kind: 'backdrop',
        backdrop: { ...DEFAULT_BACKDROP, space: 99 },
      }),
      null,
    );
    assert.equal(checkOp({ kind: 'backdrop' }), null);
  });

  test('Add Backdrop’s options become a backdrop, a hostile value its default', () => {
    const values = parseValues(options, {
      backdrop: 'Dusk',
      shape: 'Square',
      space: 'Large',
      corners: 'Square',
      shadow: 'Strong',
    });
    assert.deepEqual(backdropOfValues(values), {
      fill: 'dusk',
      shape: '1:1',
      space: 14,
      corners: 0,
      shadow: 'strong',
    });
    const own = parseValues(options, {
      backdrop: 'Colour…',
      colour: '#FF0000',
    });
    assert.equal(backdropOfValues(own).fill, '#ff0000');
    const hostile = parseValues(options, {
      backdrop: 'constructor',
      shape: '__proto__',
      space: 'toString',
      colour: 'red',
    });
    assert.deepEqual(hostile, defaultValues(options));
    assert.deepEqual(backdropOfValues(hostile), {
      fill: 'sky',
      shape: 'fit',
      space: 8,
      corners: 3,
      shadow: 'soft',
    });
    // Even values never checked fall back rather than reach the worker.
    assert.notEqual(
      readBackdrop(
        backdropOfValues({
          backdrop: 'Colour…',
          colour: 'red',
          shape: '?',
          space: 'hasOwnProperty',
          corners: '?',
          shadow: '?',
        }),
      ),
      null,
    );
  });

  test('a step in a recipe, and offered to AI apps', () => {
    assert.deepEqual(recipeUses['add-backdrop'], { makes: 'same' });
    assert.equal(toolExposure['add-backdrop'].exposure, 'on');
  });

  test('every fill is drawn as its own colours, nothing else', () => {
    for (const fill of FILLS) {
      const svg = fillSvg(10, 10, fill.id);
      for (const stop of fill.stops) assert.ok(svg.includes(stop));
    }
    // Something not a fill is never written into the drawing.
    assert.ok(!fillSvg(10, 10, '"/><x').includes('<x'));
  });
});

describe('drawn', () => {
  test('the picture in the middle, on its fill, at the shape’s size', async () => {
    const input = saved('in.png', await solid(160, 90, '#ff0000'));
    const result = await backdropRun(input, plain({ shape: '1:1' }));
    const out = await pixels(result.file!);
    assert.deepEqual([out.width, out.height], [192, 192]);
    near(out.at(0, 0), [0x33, 0x66, 0x99, 255]);
    near(out.at(191, 191), [0x33, 0x66, 0x99, 255]);
    near(out.at(96, 96), [255, 0, 0, 255]);
    // Opaque, so no alpha is written.
    assert.equal(out.channels, 3);
  });

  test('rounded corners show the fill, and the sides stay the picture', async () => {
    const input = saved('in.png', await solid(200, 100, '#ff0000'));
    const result = await backdropRun(input, plain({ corners: 20 }));
    const out = await pixels(result.file!);
    const { left, top } = backdropLayout(200, 100, plain({ corners: 20 }))!;
    near(out.at(left, top), [0x33, 0x66, 0x99, 255]);
    near(out.at(left + 199, top + 99), [0x33, 0x66, 0x99, 255]);
    near(out.at(left + 100, top), [255, 0, 0, 255], 30);
    near(out.at(left, top + 50), [255, 0, 0, 255], 30);
  });

  test('a shadow falls below the picture, not above it', async () => {
    const backdrop = plain({ fill: 'white', shadow: 'strong', space: 20 });
    const input = saved('in.png', await solid(200, 200, '#0000ff'));
    const result = await backdropRun(input, backdrop);
    const out = await pixels(result.file!);
    const { left, top } = backdropLayout(200, 200, backdrop)!;
    const below = out.at(left + 100, top + 200 + 4)[0];
    const above = out.at(left + 100, top - 4)[0];
    assert.ok(below < above, `${below} below, ${above} above`);
    assert.ok(below < 200);
    near(out.at(0, 0), [255, 255, 255, 255]);
  });

  test('a gradient runs from its first colour to its last', async () => {
    const input = saved('in.png', await solid(100, 100, '#000000'));
    const result = await backdropRun(
      input,
      plain({ fill: 'ember', space: 30 }),
    );
    const out = await pixels(result.file!);
    near(out.at(0, 0), [0xf6, 0xd3, 0x65, 255], 6);
    near(out.at(out.width - 1, out.height - 1), [0xfd, 0x70, 0x43, 255], 6);
  });

  test('a transparent picture shows the backdrop, and its shadow is its shape', async () => {
    // A red dot in the middle of nothing.
    const size = 100;
    const clear = await sharp({
      create: {
        width: size,
        height: size,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .composite([
        {
          input: Buffer.from(
            '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><circle cx="50" cy="50" r="20" fill="#ff0000"/></svg>',
          ),
        },
      ])
      .png()
      .toBuffer();
    const backdrop = plain({ fill: 'white', shadow: 'strong' });
    const result = await backdropRun(saved('dot.png', clear), backdrop);
    const out = await pixels(result.file!);
    const { left, top } = backdropLayout(size, size, backdrop)!;
    assert.equal(out.channels, 3);
    // The picture's own transparent corner is the backdrop, untouched by
    // a shadow of a box it never had.
    near(out.at(left + 2, top + size - 3), [255, 255, 255, 255], 3);
    near(out.at(left + 50, top + 50), [255, 0, 0, 255]);
    // Just under the dot, its shadow.
    assert.ok(out.at(left + 50, top + 71)[0] < 230);
  });

  test('a JPEG stays a JPEG, its hidden details gone', async () => {
    const jpeg = await sharp({
      create: { width: 50, height: 40, channels: 3, background: '#00ff00' },
    })
      .withMetadata({ exif: { IFD0: { Copyright: 'Someone' } } })
      .jpeg()
      .toBuffer();
    const result = await backdropRun(saved('in.jpg', jpeg), plain());
    assert.equal(result.ext, 'jpg');
    const meta = await sharp(result.file!).metadata();
    assert.equal(meta.exif, undefined);
    assert.match(result.note ?? '', /hidden details were removed/);
  });

  test('too large a whole fails in words', async () => {
    const tall = await solid(8, 16_000, '#ff0000');
    await assert.rejects(
      backdropRun(saved('tall.png', tall), plain({ shape: '16:9', space: 0 })),
      { message: TOO_LARGE },
    );
  });

  test('Mark Up puts the backdrop under what its crop keeps', async () => {
    const input = saved('in.png', await solid(100, 100, '#ff0000'));
    const work: MarkUp = {
      width: 100,
      height: 100,
      marks: [{ kind: 'cover', box: [0, 0, 100, 10], colour: '#00ff00' }],
      crop: [0, 0, 50, 40],
      backdrop: plain({ shape: '16:9' }),
    };
    const result = await processImage(
      { input, dir: fresh('job'), op: { kind: 'markup', work } },
      { os: noOs },
    );
    const out = await pixels(result.file!);
    const layout = backdropLayout(50, 40, work.backdrop!)!;
    assert.deepEqual([out.width, out.height], [layout.width, layout.height]);
    near(out.at(0, 0), [0x33, 0x66, 0x99, 255]);
    near(out.at(layout.left + 25, layout.top + 2), [0, 255, 0, 255]);
    near(out.at(layout.left + 25, layout.top + 30), [255, 0, 0, 255]);
  });
});

describe('Add Backdrop through the queue', () => {
  before(() => {
    setImageRunner({
      run: (job, { signal }) => processImage(job, { os: noOs, signal }),
    });
  });
  after(() => setImageRunner(null));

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

  test('each picture saved beside as <name>-backdrop, the originals untouched', async () => {
    const folder = fresh('save');
    const queue = new ToolQueue({
      handlers: new Map([['add-backdrop', handler as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => folder,
    });
    const bytes = await solid(30, 20, '#ff0000');
    const input = saved('Shot.png', bytes);
    const [job] = queue.run('add-backdrop', {
      files: [input],
      links: [],
      values: { backdrop: 'Mist', shape: '16:9' },
    });
    const done = await ended(queue, job.id);
    assert.equal(done.status, 'done', done.error ?? '');
    assert.deepEqual(readdirSync(folder), ['Shot-backdrop.png']);
    const out = await sharp(path.join(folder, 'Shot-backdrop.png')).metadata();
    // 16:9, to the nearest whole pixel.
    assert.ok(Math.abs(out.width! - (out.height! * 16) / 9) <= 0.5);
    assert.deepEqual(
      await sharp(input).raw().toBuffer(),
      await sharp(bytes).raw().toBuffer(),
    );
  });
});
