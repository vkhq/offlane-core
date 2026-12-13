// SPDX-License-Identifier: GPL-3.0-or-later
// Mark Up Image's drawing, on real pictures in a temporary folder: what is
// saved against what the page draws, blur and cover leaving nothing of what
// was under them, no hidden details kept, and the handler through the queue.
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
  type Mark,
  type MarkUp,
  SIZE_CHANGED,
  UNREADABLE,
  blurCell,
  markBox,
  markupSvg,
  runValues,
} from '../../shared/images/markup';
import { LETTERS_BROKEN, appLetters, noLetter } from '../../src/images/letters';
import type { OsImage } from '../../src/images/os-image';
import { setImageRunner } from '../../src/images/pool';
import { processImage } from '../../src/images/work';
import type { ToolJob } from '../../shared/tools';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import handler from '../../tools/images/mark-up-image/handler';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mark-up-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const fresh = (name: string) =>
  mkdtempSync(path.join(root, `${name}-${made++}-`));

const saved = (name: string, bytes: Buffer) => {
  const at = path.join(fresh('in'), name);
  writeFileSync(at, bytes);
  return at;
};

/** Never asked to: no test here needs macOS's own image engine. */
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

const run = (input: string, work: MarkUp, signal?: AbortSignal) =>
  processImage(
    { input, dir: fresh('job'), op: { kind: 'markup', work } },
    { os: noOs, signal },
  );

/** A picture of noise, every pixel different from its neighbours, so any
 *  of it left where it shouldn't be is found. */
function noise(width: number, height: number, seed = 1) {
  const data = Buffer.alloc(width * height * 3);
  let state = seed;
  for (let i = 0; i < data.length; i++) {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    data[i] = state >>> 23;
  }
  return { data, width, height };
}

const pngOf = (picture: { data: Buffer; width: number; height: number }) =>
  sharp(picture.data, {
    raw: { width: picture.width, height: picture.height, channels: 3 },
  })
    .png()
    .toBuffer();

/** A file's pixels, red, green and blue. */
async function pixels(file: string | Buffer) {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

const at = (picture: { data: Buffer; width: number }, x: number, y: number) => {
  const i = (y * picture.width + x) * 3;
  return [...picture.data.subarray(i, i + 3)];
};

const drawn: Mark[] = [
  { kind: 'arrow', from: [10, 10], to: [150, 60], colour: '#e5383b', width: 6 },
  { kind: 'line', from: [10, 90], to: [190, 95], colour: '#0044ff', width: 3 },
  { kind: 'box', box: [20.5, 100, 80, 40], colour: '#00aa00', width: 4 },
  { kind: 'oval', box: [110, 100, 70, 40], colour: '#aa00aa', width: 2 },
  {
    kind: 'pen',
    points: [
      [20, 160],
      [60, 190],
      [100, 150],
    ],
    colour: '#000000',
    width: 5,
  },
  {
    kind: 'highlighter',
    points: [
      [10, 210],
      [190, 210],
    ],
    colour: '#ffd60a',
    width: 24,
  },
  {
    kind: 'text',
    at: [12, 225],
    text: 'Größe\nΣ Привет',
    colour: '#111111',
    size: 22,
  },
  { kind: 'step', at: [170, 40], number: 7, colour: '#e5383b', size: 30 },
];

describe('what is saved is what the page draws', () => {
  test('drawn marks match the SVG the page lays over the picture', async () => {
    const picture = noise(200, 300);
    const input = saved('shot.png', await pngOf(picture));
    const work: MarkUp = { width: 200, height: 300, marks: drawn, crop: null };
    const result = await run(input, work);
    assert.equal(result.ext, 'png');
    // The page's drawing: the whole SVG, over the whole picture.
    const letters = await appLetters();
    const screen = await sharp(await pngOf(picture))
      .composite([
        {
          input: Buffer.from(markupSvg(200, 300, drawn as never, letters)),
        },
      ])
      .png()
      .toBuffer();
    const ours = await pixels(result.file!);
    const theirs = await pixels(screen);
    let off = 0;
    for (let i = 0; i < ours.data.length; i++) {
      off = Math.max(off, Math.abs(ours.data[i] - theirs.data[i]));
    }
    // Drawn the same, give or take rounding at the edges of shapes.
    assert.ok(off <= 2, `differs by up to ${off}`);
  });

  test('text is drawn in its box, and only there', async () => {
    const plain = await sharp({
      create: { width: 300, height: 120, channels: 3, background: '#ffffff' },
    })
      .png()
      .toBuffer();
    const text: Mark = {
      kind: 'text',
      at: [40, 30],
      text: 'Marked up\nÀ la carte',
      colour: '#000000',
      size: 24,
    };
    const result = await run(saved('white.png', plain), {
      width: 300,
      height: 120,
      marks: [text],
      crop: null,
    });
    const out = await pixels(result.file!);
    const [bx, by, bw, bh] = markBox(text, await appLetters());
    let inked = 0;
    for (let y = 0; y < out.height; y++) {
      for (let x = 0; x < out.width; x++) {
        if (at(out, x, y)[0] > 200) continue;
        inked++;
        // Letters can reach a pixel or two past their measured edges.
        assert.ok(
          x >= bx - 2 && x <= bx + bw + 2 && y >= by - 2 && y <= by + bh + 2,
          `ink at ${x},${y}`,
        );
      }
    }
    assert.ok(inked > 200, `only ${inked} pixels inked`);
  });

  test('later marks go over earlier ones, blur and cover included', async () => {
    const input = saved('order.png', await pngOf(noise(100, 100)));
    const red: Mark = {
      kind: 'line',
      from: [0, 50],
      to: [100, 50],
      colour: '#ff0000',
      width: 10,
    };
    const cover: Mark = {
      kind: 'cover',
      box: [40, 40, 20, 20],
      colour: '#0000ff',
    };
    const over = await pixels(
      (
        await run(input, {
          width: 100,
          height: 100,
          marks: [red, cover],
          crop: null,
        })
      ).file!,
    );
    assert.deepEqual(at(over, 50, 50), [0, 0, 255]);
    assert.deepEqual(at(over, 10, 50), [255, 0, 0]);
    const under = await pixels(
      (
        await run(input, {
          width: 100,
          height: 100,
          marks: [cover, red],
          crop: null,
        })
      ).file!,
    );
    assert.deepEqual(at(under, 50, 50), [255, 0, 0]);
    assert.deepEqual(at(under, 50, 42), [0, 0, 255]);
  });
});

describe('blur and cover leave nothing of what was under them', () => {
  test('a covered box holds only its colour, and the rest is as it was', async () => {
    const picture = noise(120, 80);
    const input = saved('cover.png', await pngOf(picture));
    const result = await run(input, {
      width: 120,
      height: 80,
      marks: [{ kind: 'cover', box: [10, 20, 50, 30], colour: '#123456' }],
      crop: null,
    });
    const out = await pixels(result.file!);
    for (let y = 0; y < 80; y++) {
      for (let x = 0; x < 120; x++) {
        const inside = x >= 10 && x < 60 && y >= 20 && y < 50;
        assert.deepEqual(
          at(out, x, y),
          inside ? [0x12, 0x34, 0x56] : at(picture, x, y),
          `${x},${y}`,
        );
      }
    }
  });

  test('a blurred box keeps nothing finer than its squares', async () => {
    const box = [8, 8, 96, 64] as const;
    const cell = blurCell(box);
    const picture = noise(120, 90, 7);
    // The same picture with the pixels inside each square shuffled: the
    // same averages, and nothing else the same.
    const shuffled = { ...picture, data: Buffer.from(picture.data) };
    for (let top = box[1]; top < box[1] + box[3]; top += cell) {
      for (let left = box[0]; left < box[0] + box[2]; left += cell) {
        const spots: number[] = [];
        for (let y = top; y < Math.min(top + cell, box[1] + box[3]); y++) {
          for (let x = left; x < Math.min(left + cell, box[0] + box[2]); x++) {
            spots.push((y * picture.width + x) * 3);
          }
        }
        const reversed = [...spots].reverse();
        spots.forEach((spot, i) =>
          picture.data.copy(shuffled.data, reversed[i], spot, spot + 3),
        );
      }
    }
    assert.notDeepEqual(shuffled.data, picture.data);
    const work: MarkUp = {
      width: 120,
      height: 90,
      marks: [{ kind: 'blur', box }],
      crop: null,
    };
    const one = await pixels(
      (await run(saved('a.png', await pngOf(picture)), work)).file!,
    );
    const two = await pixels(
      (await run(saved('b.png', await pngOf(shuffled)), work)).file!,
    );
    for (let y = box[1]; y < box[1] + box[3]; y++) {
      for (let x = box[0]; x < box[0] + box[2]; x++) {
        assert.deepEqual(at(one, x, y), at(two, x, y), `${x},${y}`);
      }
    }
    // And it was changed: no pixel of the noise is left as it was.
    let same = 0;
    for (let y = box[1]; y < box[1] + box[3]; y++) {
      for (let x = box[0]; x < box[0] + box[2]; x++) {
        if (at(one, x, y).join() === at(picture, x, y).join()) same++;
      }
    }
    assert.ok(same < 10, `${same} pixels as they were`);
    // Outside the box, nothing changed.
    assert.deepEqual(at(one, 0, 0), at(picture, 0, 0));
    assert.deepEqual(at(one, 119, 89), at(picture, 119, 89));
  });

  test('the location and every other hidden detail are gone', async () => {
    const photo = await sharp(await pngOf(noise(64, 48)))
      .jpeg()
      .withExif({
        IFD0: { Make: 'Camera Maker', Copyright: 'Someone' },
        IFD3: { GPSLatitudeRef: 'N', GPSLatitude: '51/1 30/1 0/1' },
      })
      .withXmp('<x:xmpmeta xmlns:x="adobe:ns:meta/"><secret/></x:xmpmeta>')
      .toBuffer();
    assert.ok((await sharp(photo).metadata()).exif);
    const result = await run(saved('photo.jpg', photo), {
      width: 64,
      height: 48,
      marks: [{ kind: 'blur', box: [0, 0, 32, 24] }],
      crop: null,
    });
    assert.equal(result.ext, 'jpg');
    const meta = await sharp(result.file!).metadata();
    assert.equal(meta.exif, undefined);
    assert.equal(meta.xmp, undefined);
    assert.equal(meta.iptc, undefined);
    assert.match(
      result.note ?? '',
      /location, camera details and other hidden details were removed/,
    );
  });

  test('a camera’s turn is applied first, so marks land where they were seen', async () => {
    // Stored 40 wide and 20 high, seen 20 wide and 40 high.
    const turned = await sharp(await pngOf(noise(40, 20)))
      .jpeg({ quality: 100 })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    const result = await run(saved('turned.jpg', turned), {
      width: 20,
      height: 40,
      marks: [{ kind: 'cover', box: [0, 30, 20, 10], colour: '#ffffff' }],
      crop: null,
    });
    const out = await pixels(result.file!);
    assert.deepEqual([out.width, out.height], [20, 40]);
    const corner = at(out, 10, 35);
    assert.ok(
      corner.every((c) => c > 245),
      `${corner}`,
    );
    assert.equal((await sharp(result.file!).metadata()).orientation, undefined);
  });
});

describe('the rest of a save', () => {
  test('a crop keeps only its part', async () => {
    const picture = noise(100, 60);
    const result = await run(saved('crop.png', await pngOf(picture)), {
      width: 100,
      height: 60,
      marks: [],
      crop: [10, 5, 50, 40],
    });
    const out = await pixels(result.file!);
    assert.deepEqual([out.width, out.height], [50, 40]);
    assert.deepEqual(at(out, 0, 0), at(picture, 10, 5));
    assert.deepEqual(at(out, 49, 39), at(picture, 59, 44));
  });

  test('a picture of another size is refused, not marked in the wrong place', async () => {
    const input = saved('other.png', await pngOf(noise(50, 50)));
    await assert.rejects(
      run(input, { width: 60, height: 50, marks: drawn, crop: null }),
      { message: SIZE_CHANGED },
    );
  });

  test('a letter no face has is named, and nothing is saved', async () => {
    const input = saved('emoji.png', await pngOf(noise(50, 50)));
    await assert.rejects(
      run(input, {
        width: 50,
        height: 50,
        marks: [
          {
            kind: 'text',
            at: [1, 1],
            text: 'Done 😀',
            colour: '#000000',
            size: 12,
          },
        ],
        crop: null,
      }),
      { message: noLetter('😀') },
    );
  });

  test('letters that can’t be read are said plainly', async () => {
    await assert.rejects(appLetters(null), { message: LETTERS_BROKEN });
    await assert.rejects(appLetters(fresh('no-fonts')), {
      message: LETTERS_BROKEN,
    });
  });

  test('a transparent picture stays transparent', async () => {
    const clear = await sharp({
      create: {
        width: 40,
        height: 40,
        channels: 4,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      },
    })
      .png()
      .toBuffer();
    const result = await run(saved('clear.png', clear), {
      width: 40,
      height: 40,
      marks: [{ kind: 'cover', box: [0, 0, 10, 10], colour: '#ff0000' }],
      crop: null,
    });
    const { data, info } = await sharp(result.file!)
      .raw()
      .toBuffer({ resolveWithObject: true });
    assert.equal(info.channels, 4);
    assert.deepEqual([...data.subarray(0, 4)], [255, 0, 0, 255]);
    assert.equal(data[(39 * 40 + 39) * 4 + 3], 0);
  });

  test('an animation keeps its first frame, and says so', async () => {
    const frames = await Promise.all(
      ['#ff0000', '#00ff00'].map((background) =>
        sharp({ create: { width: 30, height: 20, channels: 3, background } })
          .png()
          .toBuffer(),
      ),
    );
    const gif = await sharp(frames, { join: { animated: true } })
      .gif()
      .toBuffer();
    const result = await run(saved('moving.gif', gif), {
      width: 30,
      height: 20,
      marks: [{ kind: 'cover', box: [0, 0, 5, 5], colour: '#0000ff' }],
      crop: null,
    });
    assert.equal(result.ext, 'gif');
    const meta = await sharp(result.file!).metadata();
    assert.equal(meta.pages ?? 1, 1);
    const out = await pixels(result.file!);
    assert.ok(at(out, 20, 10)[0] > 200, 'the first frame, red');
    assert.match(result.note ?? '', /Only the first frame was kept/);
  });

  test('a picture 12,000 pixels tall is marked at its full size', async () => {
    const tall = await sharp({
      create: {
        width: 400,
        height: 12_000,
        channels: 3,
        background: '#ffffff',
      },
    })
      .png()
      .toBuffer();
    const result = await run(saved('tall.png', tall), {
      width: 400,
      height: 12_000,
      marks: [
        {
          kind: 'arrow',
          from: [10, 11_900],
          to: [300, 11_950],
          colour: '#e5383b',
          width: 8,
        },
        { kind: 'blur', box: [0, 5000, 400, 200] },
        {
          kind: 'step',
          at: [200, 100],
          number: 1,
          colour: '#e5383b',
          size: 40,
        },
      ],
      crop: null,
    });
    const out = await pixels(result.file!);
    assert.deepEqual([out.width, out.height], [400, 12_000]);
    assert.deepEqual(at(out, 200, 85), [0xe5, 0x38, 0x3b]);
  });

  test('a cancelled save says so', async () => {
    const input = saved('cancel.png', await pngOf(noise(20, 20)));
    const stop = new AbortController();
    stop.abort();
    await assert.rejects(
      run(
        input,
        { width: 20, height: 20, marks: drawn, crop: null },
        stop.signal,
      ),
      { message: 'Cancelled' },
    );
  });
});

describe('the letters', () => {
  test('outlines and widths come from the app’s Noto Sans', async () => {
    const letters = await appLetters();
    assert.ok(letters.ascent > 1 && letters.descent > 0.2);
    assert.ok(letters.capHeight > 0.6 && letters.capHeight < 0.8);
    assert.ok(letters.advance('M') > letters.advance('i'));
    assert.equal(letters.outline(' '), '');
    assert.ok(letters.advance(' ') > 0);
    assert.match(letters.outline('A') ?? '', /^M[-\d. ]+L/);
    // A letter made of others has the parts of both.
    assert.ok(
      (letters.outline('Ä') ?? '').length > (letters.outline('A') ?? '').length,
    );
    assert.ok(letters.outline('Ж'));
    assert.ok(letters.outline('λ'));
    assert.equal(letters.outline('😀'), null);
    assert.equal(letters.advance('😀'), 0);
  });
});

describe('through the queue', () => {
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

  async function save(input: string, values: { marks: string; name: string }) {
    const folder = fresh('save');
    const queue = new ToolQueue({
      handlers: new Map([['mark-up-image', handler as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => folder,
    });
    const [job] = queue.run('mark-up-image', {
      files: [input],
      links: [],
      values,
    });
    return { job: await ended(queue, job.id), folder };
  }

  const work: MarkUp = {
    width: 60,
    height: 40,
    marks: [{ kind: 'cover', box: [0, 0, 10, 10], colour: '#000000' }],
    crop: null,
  };

  test('saved beside as <name>-marked, the original untouched', async () => {
    const bytes = await pngOf(noise(60, 40));
    const input = saved('Screen Shot.png', bytes);
    const { job, folder } = await save(input, runValues(work, ''));
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(folder), ['Screen Shot-marked.png']);
    assert.deepEqual((await pixels(input)).data, (await pixels(bytes)).data);
  });

  test('saved as the name typed', async () => {
    const input = saved('IMG_1.png', await pngOf(noise(60, 40)));
    const { job, folder } = await save(
      input,
      runValues(work, 'For Sam: step 1'),
    );
    assert.equal(job.status, 'done', job.error ?? '');
    assert.deepEqual(readdirSync(folder), ['For Sam- step 1.png']);
  });

  test('marks that can’t be read fail in words, and nothing is saved', async () => {
    const input = saved('IMG_2.png', await pngOf(noise(60, 40)));
    const { job, folder } = await save(input, {
      marks: '{"marks":"x"}',
      name: '',
    });
    assert.equal(job.status, 'failed');
    assert.equal(job.error, UNREADABLE);
    assert.deepEqual(readdirSync(folder), []);
  });

  test('a picture changed since it was marked fails, and nothing is saved', async () => {
    const input = saved('IMG_3.png', await pngOf(noise(61, 40)));
    const { job, folder } = await save(input, runValues(work, ''));
    assert.equal(job.status, 'failed');
    assert.equal(job.error, SIZE_CHANGED);
    assert.deepEqual(readdirSync(folder), []);
  });
});
