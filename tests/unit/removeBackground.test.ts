// SPDX-License-Identifier: GPL-3.0-or-later
// Remove Background from end to end: its choices, the image worker's part
// (the picture made ready for the engine, then the subject put over its
// background), and runs and previews through the queue, on the fake Mac
// helper, which "finds" a subject in the middle half of any picture.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';

import sharp from 'sharp';

import { Engines, setEngines } from '../../src/engines';
import { HelperRunner } from '../../src/helper/run';
import { checkOp, checkToWorker } from '../../src/images/messages';
import type { OsImage } from '../../src/images/os-image';
import { setImageRunner } from '../../src/images/pool';
import { processImage } from '../../src/images/work';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import {
  BACKGROUNDS,
  CUTOUT_FORMATS,
  type CutoutOp,
  JPEG_NOT_CLEAR,
  cutoutChoice,
  cutoutProblem,
  fitPicture,
  noSubject,
  parseHex,
  subjectBox,
} from '../../shared/images/cutout';
import {
  type ToolJob,
  defaultValues,
  parseValues,
  summarizeOptions,
} from '../../shared/tools';
import handler from '../../tools/images/remove-background/handler';
import { options } from '../../tools/images/remove-background/options';

import { dngLike, tiff } from '../fixtures/tiff';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'remove-bg-')));
after(() => rmSync(root, { recursive: true, force: true }));

const fakeHelper = path.resolve(__dirname, '../fakes/helper.mjs');

/** No HEIC here: the operating system's codecs are a Mac's. */
const noOs: OsImage = {
  available: () => false,
  decode: () => Promise.reject(new Error('No sips here.')),
  decodeRaw: () => Promise.reject(new Error('No sips here.')),
  encodeHeic: () => Promise.reject(new Error('No sips here.')),
};

/** A Mac that can lift subjects, or one too old to. */
function mac(subject = true): MacState {
  const capabilities: Capabilities = {
    macos: subject ? '27.0.1' : '13.6',
    text: { available: true, languages: ['en-US'] },
    subject: { available: subject },
    speech: { available: false, languages: [], installed: [] },
    translation: { available: false, languages: [] },
    model: { availability: 'unsupported-os', contextSize: null },
  };
  return { status: 'known', capabilities };
}

let made = 0;
/** A new, empty folder. */
const freshDir = (name = 'case') => {
  const dir = path.join(root, `${name}-${made++}`);
  mkdirSync(dir);
  return dir;
};

/** A file of these bytes in a folder of its own. */
const saved = (name: string, bytes: Uint8Array) => {
  const file = path.join(freshDir('in'), name);
  writeFileSync(file, bytes);
  return file;
};

/** A picture of one colour. */
const plain = (width: number, height: number, alpha = 1) =>
  sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 30, g: 120, b: 200, alpha },
    },
  });

/** A see-through picture with an opaque red box at `box`. */
async function cutoutPng(
  width: number,
  height: number,
  box: { left: number; top: number; width: number; height: number } | null,
) {
  const base = plain(width, height, 0);
  if (!box) return base.png().toBuffer();
  const red = await sharp({
    create: {
      width: box.width,
      height: box.height,
      channels: 4,
      background: { r: 200, g: 40, b: 40, alpha: 1 },
    },
  })
    .png()
    .toBuffer();
  return base
    .composite([{ input: red, left: box.left, top: box.top }])
    .png()
    .toBuffer();
}

/** A pixel's channels, as RGBA. */
async function pixelAt(file: string, x: number, y: number) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [...data.subarray(at, at + 4)];
}

const work = (input: string, op: CutoutOp) =>
  processImage({ input, dir: freshDir('job'), op }, { os: noOs });

const values = (change: Record<string, unknown> = {}) => ({
  background: 'Transparent',
  colour: '#2f6feb',
  crop: false,
  format: 'PNG',
  ...change,
});

describe('choices', () => {
  test('each background and format is one a run takes', () => {
    for (const background of BACKGROUNDS) {
      for (const format of CUTOUT_FORMATS) {
        const choice = cutoutChoice(values({ background, format }));
        if (background === 'Transparent' && format === 'JPEG') {
          assert.deepEqual(choice, { problem: JPEG_NOT_CLEAR });
        } else assert.ok(!('problem' in choice), `${background} ${format}`);
      }
    }
  });

  test('backgrounds become colours, and Transparent none', () => {
    const background = (name: string) => {
      const choice = cutoutChoice(values({ background: name }));
      return 'problem' in choice ? choice.problem : choice.background;
    };
    assert.equal(background('Transparent'), null);
    assert.deepEqual(background('White'), [255, 255, 255]);
    assert.deepEqual(background('Black'), [0, 0, 0]);
    assert.deepEqual(background('Colour…'), [0x2f, 0x6f, 0xeb]);
  });

  test('JPEG is refused for Transparent, in words, and never changed', () => {
    assert.equal(cutoutProblem(values({ format: 'JPEG' })), JPEG_NOT_CLEAR);
    assert.equal(
      cutoutProblem(values({ format: 'JPEG', background: 'White' })),
      null,
    );
  });

  test('a forged background, colour or format is refused', () => {
    assert.ok(cutoutProblem(values({ background: 'Plaid' })));
    assert.ok(cutoutProblem(values({ format: 'GIF' })));
    assert.ok(cutoutProblem(values({ format: 'constructor' })));
    assert.ok(cutoutProblem(values({ background: 'Colour…', colour: 'red' })));
  });

  test('colours are read only as six hex digits', () => {
    assert.deepEqual(parseHex('#FFfF00'), [255, 255, 0]);
    for (const bad of ['fff', '#fff', '#12345g', '#1234567', ' #123456', 7]) {
      assert.equal(parseHex(bad), null, String(bad));
    }
  });

  test('the page’s values are checked: a forged colour keeps the default', () => {
    const parsed = parseValues(options, {
      background: 'Colour…',
      colour: 'url(javascript:alert(1))',
      format: 'JPEG',
      crop: 'yes',
    });
    assert.equal(parsed.colour, defaultValues(options).colour);
    assert.equal(parsed.crop, false);
    const kept = parseValues(options, {
      background: 'Colour…',
      colour: '#ABCDEF',
    });
    assert.equal(kept.colour, '#abcdef');
    // Hidden unless Colour… is chosen: then it is the default.
    const hidden = parseValues(options, {
      background: 'White',
      colour: '#abcdef',
    });
    assert.equal(hidden.colour, defaultValues(options).colour);
  });

  test('the summary says the background and the colour', () => {
    const summary = (change: Record<string, unknown>) =>
      summarizeOptions(
        options,
        parseValues(options, { ...values(), ...change }),
      );
    assert.ok(summary({}).includes('Transparent background'));
    const coloured = summary({ background: 'Colour…', colour: '#abcdef' });
    assert.ok(coloured.includes('Colour #ABCDEF'), coloured.join(', '));
    assert.ok(!coloured.includes('Colour…'));
  });
});

describe('the subject’s box', () => {
  /** An alpha channel of `width` × `height`, opaque at these points. */
  const alpha = (width: number, height: number, points: number[][]) => {
    const pixels = new Uint8Array(width * height);
    for (const [x, y, a = 255] of points) pixels[y * width + x] = a;
    return pixels;
  };

  test('the smallest box around every opaque pixel', () => {
    assert.deepEqual(
      subjectBox(
        alpha(10, 8, [
          [2, 3],
          [6, 5],
        ]),
        10,
        8,
        1,
      ),
      { left: 2, top: 3, width: 5, height: 3 },
    );
    assert.deepEqual(subjectBox(alpha(4, 4, [[3, 3]]), 4, 4, 1), {
      left: 3,
      top: 3,
      width: 1,
      height: 1,
    });
  });

  test('alpha is the last of each pixel’s channels', () => {
    const rgba = new Uint8Array(3 * 2 * 4);
    rgba[(1 * 3 + 2) * 4 + 3] = 255;
    // Colour without alpha is no subject.
    rgba[0] = 255;
    assert.deepEqual(subjectBox(rgba, 3, 2, 4), {
      left: 2,
      top: 1,
      width: 1,
      height: 1,
    });
  });

  test('nothing, or only the faintest edge, is no subject', () => {
    assert.equal(subjectBox(alpha(5, 5, []), 5, 5, 1), null);
    assert.equal(subjectBox(alpha(5, 5, [[1, 1, 3]]), 5, 5, 1), null);
  });

  test('sizes that don’t fit the pixels are no box', () => {
    assert.equal(subjectBox(new Uint8Array(4), 3, 3, 1), null);
    assert.equal(subjectBox(new Uint8Array(4), 0, 4, 1), null);
    assert.equal(subjectBox(new Uint8Array(4), 2.5, 1, 1), null);
  });
});

describe('fitting the preview', () => {
  test('to the room, keeping its shape, never larger than itself', () => {
    assert.deepEqual(fitPicture(1024, 768, 600, 448), [597, 448]);
    assert.deepEqual(fitPicture(1024, 512, 600, 448), [600, 300]);
    assert.deepEqual(fitPicture(200, 100, 600, 448), [200, 100]);
    assert.deepEqual(fitPicture(10, 10_000, 600, 448), [1, 448]);
    assert.deepEqual(fitPicture(0, 10, 600, 448), [1, 1]);
  });
});

describe('what the image worker takes', () => {
  test('its operations, checked as untrusted', () => {
    assert.deepEqual(checkOp({ kind: 'cutout-source', longest: 1024 }), {
      kind: 'cutout-source',
      longest: 1024,
    });
    assert.deepEqual(checkOp({ kind: 'cutout-source', longest: null }), {
      kind: 'cutout-source',
      longest: null,
    });
    const good = {
      kind: 'cutout',
      background: [1, 2, 3],
      format: 'webp',
      crop: true,
      before: '/a/picture.png',
    };
    assert.deepEqual(checkOp(good), good);
    for (const bad of [
      { kind: 'cutout-source', longest: 5 },
      { kind: 'cutout-source', longest: 1e9 },
      { kind: 'cutout-source', longest: 10.5 },
      { ...good, background: [1, 2] },
      { ...good, background: [1, 2, 256] },
      { ...good, background: '#ffffff' },
      { ...good, format: 'gif' },
      { ...good, format: 'toString' },
      { ...good, crop: 1 },
      { ...good, before: 'picture.png' },
      { ...good, before: '/a/../b.png' },
      { ...good, before: '/a/b\0.png' },
    ]) {
      assert.equal(checkOp(bad), null, JSON.stringify(bad));
    }
    assert.equal(
      checkToWorker({
        type: 'run',
        id: 'a',
        job: { input: '/a.png', dir: '/b', op: { ...good, format: 'bmp' } },
      }),
      null,
    );
  });
});

describe('the image worker’s part', () => {
  test('the picture made ready: a PNG, upright, of one frame', async () => {
    // Stored 60 × 40 and marked to be turned a quarter: 40 × 60 as seen.
    const turned = await plain(60, 40).jpeg().withMetadata({ orientation: 6 });
    const input = saved('turned.jpg', await turned.toBuffer());
    const result = await work(input, { kind: 'cutout-source', longest: null });
    assert.equal(result.ext, 'png');
    const meta = await sharp(result.file!).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['png', 40, 60]);
    assert.ok(!meta.orientation || meta.orientation === 1);

    const gif = await sharp(
      [
        await plain(20, 20).png().toBuffer(),
        await plain(20, 20).png().toBuffer(),
      ],
      { join: { animated: true } },
    )
      .gif()
      .toBuffer();
    const frames = await work(saved('moving.gif', gif), {
      kind: 'cutout-source',
      longest: null,
    });
    const still = await sharp(frames.file!).metadata();
    assert.equal(still.pages ?? 1, 1);
    assert.equal(still.height, 20);
  });

  test('a preview’s copy is no longer than asked along either side', async () => {
    const input = saved('tall.png', await plain(300, 1200).png().toBuffer());
    const result = await work(input, { kind: 'cutout-source', longest: 256 });
    const meta = await sharp(result.file!).metadata();
    assert.deepEqual([meta.width, meta.height], [64, 256]);
    // A small one is never made larger.
    const small = saved('small.png', await plain(30, 20).png().toBuffer());
    const kept = await sharp(
      (await work(small, { kind: 'cutout-source', longest: 256 })).file!,
    ).metadata();
    assert.deepEqual([kept.width, kept.height], [30, 20]);
  });

  test('a camera RAW file is decoded by macOS first, never read as its preview', async () => {
    const decoded: string[] = [];
    const rawOs: OsImage = {
      ...noOs,
      available: () => true,
      decodeRaw: async (input, output) => {
        decoded.push(path.basename(input));
        writeFileSync(
          output,
          tiff({ picture: { width: 64, height: 48 }, fields: [] }),
        );
      },
    };
    const input = saved('Phone.dng', dngLike());
    const result = await processImage(
      {
        input,
        dir: freshDir('job'),
        op: { kind: 'cutout-source', longest: null },
      },
      { os: rawOs },
    );
    assert.deepEqual(decoded, ['source.dng']);
    const meta = await sharp(result.file!).metadata();
    assert.deepEqual([meta.format, meta.width, meta.height], ['png', 64, 48]);
  });

  test('what isn’t a picture is refused in words', async () => {
    await assert.rejects(
      work(saved('notes.png', Buffer.from('not a picture at all')), {
        kind: 'cutout-source',
        longest: null,
      }),
      /isn’t an image Offlane can read/,
    );
  });

  const box = { left: 10, top: 5, width: 20, height: 10 };
  const cut = async () => saved('subject.png', await cutoutPng(40, 20, box));

  test('Transparent keeps the see-through parts', async () => {
    const result = await work(await cut(), {
      kind: 'cutout',
      background: null,
      format: 'png',
      crop: false,
      before: null,
    });
    assert.equal(path.basename(result.file!), 'cutout.png');
    assert.equal((await pixelAt(result.file!, 0, 0))[3], 0);
    assert.deepEqual(await pixelAt(result.file!, 20, 10), [200, 40, 40, 255]);
  });

  test('a background goes behind the subject', async () => {
    const result = await work(await cut(), {
      kind: 'cutout',
      background: [0, 255, 0],
      format: 'png',
      crop: false,
      before: null,
    });
    const corner = await pixelAt(result.file!, 0, 0);
    assert.deepEqual(corner.slice(0, 3), [0, 255, 0]);
    assert.equal(corner[3], 255);
    assert.deepEqual(
      (await pixelAt(result.file!, 20, 10)).slice(0, 3),
      [200, 40, 40],
    );
  });

  test('each format is written as itself', async () => {
    for (const [format, ext, name] of [
      ['png', 'png', 'png'],
      ['webp', 'webp', 'webp'],
      ['jpeg', 'jpg', 'jpeg'],
    ] as const) {
      const result = await work(await cut(), {
        kind: 'cutout',
        background: [255, 255, 255],
        format,
        crop: false,
        before: null,
      });
      assert.equal(result.ext, ext);
      assert.equal((await sharp(result.file!).metadata()).format, name);
    }
    // WebP keeps transparency too.
    const clear = await work(await cut(), {
      kind: 'cutout',
      background: null,
      format: 'webp',
      crop: false,
      before: null,
    });
    assert.equal((await pixelAt(clear.file!, 0, 0))[3], 0);
  });

  test('Crop to Subject cuts the picture down to the subject', async () => {
    const result = await work(await cut(), {
      kind: 'cutout',
      background: null,
      format: 'png',
      crop: true,
      before: null,
    });
    const meta = await sharp(result.file!).metadata();
    assert.deepEqual([meta.width, meta.height], [20, 10]);
    assert.equal((await pixelAt(result.file!, 0, 0))[3], 255);
  });

  test('cropping a picture with no subject says so', async () => {
    const empty = saved('empty.png', await cutoutPng(16, 16, null));
    await assert.rejects(
      work(empty, {
        kind: 'cutout',
        background: null,
        format: 'png',
        crop: true,
        before: null,
      }),
      /No subject was found/,
    );
  });

  test('a preview is the picture and its cut-out side by side', async () => {
    const picture = saved('picture.png', await plain(40, 20).png().toBuffer());
    const result = await work(await cut(), {
      kind: 'cutout',
      background: null,
      format: 'png',
      crop: true,
      before: picture,
    });
    const meta = await sharp(result.file!).metadata();
    assert.deepEqual([meta.width, meta.height], [40, 10]);
    // The picture as it was on the left, the subject on the right.
    assert.deepEqual(await pixelAt(result.file!, 0, 0), [30, 120, 200, 255]);
    assert.deepEqual(await pixelAt(result.file!, 20, 0), [200, 40, 40, 255]);
  });
});

describe('runs through the queue, on the fake helper', () => {
  let png = Buffer.alloc(0);
  before(async () => {
    png = await plain(64, 48).png().toBuffer();
  });

  /** The image worker in this process, and the engines on a fake helper
   *  told `env`, on `state`'s Mac. */
  function useEngines(env: Record<string, string> = {}, state = mac()) {
    setImageRunner({
      run: (job, { signal }) => processImage(job, { os: noOs, signal }),
    });
    const runner = new HelperRunner({
      program: () => ({ file: process.execPath, args: [fakeHelper] }),
      env,
    });
    const engines = new Engines({
      tools: [
        { id: 'remove-background', name: 'Remove Background', area: 'subject' },
      ],
      mac: () => state,
      run: (command, request, runOptions) =>
        runner.run(command, request, runOptions),
    });
    setEngines(engines);
    return { engines, runner };
  }

  let current: { engines: Engines; runner: HelperRunner } | null = null;
  afterEach(() => {
    setImageRunner(null);
    setEngines(null);
    current?.runner.stop();
    current = null;
  });

  function queueFor(save: string, engines: Engines) {
    return new ToolQueue({
      handlers: new Map([['remove-background', handler as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
      engineOffers: (id) => engines.offersFor(id),
    });
  }

  /** The job's end, however it ends. */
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
    files: string[],
    change: Record<string, unknown>,
    env: Record<string, string> = {},
    state = mac(),
    note?: string,
  ) {
    current = useEngines(env, state);
    // The worker saying how it made the picture, as it does of a RAW file
    // LibRaw made.
    if (note) {
      setImageRunner({
        run: async (job, { signal }) => {
          const result = await processImage(job, { os: noOs, signal });
          return job.op.kind === 'cutout-source' ? { ...result, note } : result;
        },
      });
    }
    const save = freshDir('save');
    const queue = queueFor(save, current.engines);
    const jobs = queue.run('remove-background', {
      files,
      links: [],
      values: { ...values(), ...change },
    });
    const done = await Promise.all(jobs.map((job) => ended(queue, job.id)));
    return { done, save, queue };
  }

  test('each picture is saved as <name>-cutout over its background', async () => {
    const input = saved('Holiday.png', png);
    const { done, save } = await runTool([input], {
      background: 'Colour…',
      colour: '#00ff00',
      format: 'JPEG',
    });
    assert.equal(done[0].status, 'done', done[0].error ?? '');
    assert.deepEqual(readdirSync(save), ['Holiday-cutout.jpg']);
    const out = path.join(save, 'Holiday-cutout.jpg');
    const corner = await pixelAt(out, 0, 0);
    // JPEG is close, not exact.
    assert.ok(corner[0] < 20 && corner[1] > 235 && corner[2] < 20, `${corner}`);
  });

  test('how the worker made the picture is said with the result', async () => {
    const input = saved('Camera.png', png);
    const said =
      'Made with LibRaw, as macOS can’t open this camera’s files yet.';
    const { done } = await runTool([input], {}, {}, mac(), said);
    assert.equal(done[0].status, 'done', done[0].error ?? '');
    assert.equal(done[0].note, said);
  });

  test('Transparent, cropped: only the subject is kept', async () => {
    const input = saved('Pet.png', png);
    const { done, save } = await runTool([input], { crop: true });
    assert.equal(done[0].status, 'done', done[0].error ?? '');
    const meta = await sharp(path.join(save, 'Pet-cutout.png')).metadata();
    // The fake's subject is the middle half of the picture.
    assert.deepEqual([meta.width, meta.height], [32, 24]);
  });

  test('JPEG with Transparent fails in words and saves nothing', async () => {
    const input = saved('Clear.png', png);
    const { done, save } = await runTool([input], { format: 'JPEG' });
    assert.equal(done[0].status, 'failed');
    assert.equal(done[0].error, JPEG_NOT_CLEAR);
    assert.deepEqual(readdirSync(save), []);
  });

  test('no subject found is said on the picture’s card; the others run', async () => {
    const one = saved('IMG_0412.png', png);
    const { done, save } = await runTool(
      [one],
      {},
      {
        FAKE_HELPER_SUBJECTS: '0',
      },
    );
    assert.equal(done[0].status, 'failed');
    assert.equal(done[0].error, noSubject('IMG_0412.png'));
    assert.deepEqual(readdirSync(save), []);

    // One that isn't a picture fails alone.
    const good = saved('Good.png', png);
    const bad = saved('Bad.png', Buffer.from('not a picture'));
    const both = await runTool([good, bad], {});
    const byName = Object.fromEntries(both.done.map((job) => [job.input, job]));
    assert.equal(byName['Good.png'].status, 'done');
    assert.equal(byName['Bad.png'].status, 'failed');
    assert.deepEqual(readdirSync(both.save), ['Good-cutout.png']);
  });

  test('the engine’s failure is said in words, never its own', async () => {
    const input = saved('Broken.png', png);
    const { done } = await runTool(
      [input],
      {},
      {
        FAKE_HELPER: 'error',
        FAKE_HELPER_ERROR: 'unreadable',
      },
    );
    assert.equal(done[0].status, 'failed');
    assert.equal(done[0].error, 'macOS couldn’t read Broken.png.');
  });

  test('a Mac too old to lift subjects is refused with the reason', async () => {
    const input = saved('Old.png', png);
    current = useEngines({}, mac(false));
    const queue = queueFor(freshDir('save'), current.engines);
    assert.throws(
      () =>
        queue.run('remove-background', {
          files: [input],
          links: [],
          values: values(),
        }),
      /needs macOS 14/,
    );
  });

  test('a forged engine is refused', async () => {
    const input = saved('Forged.png', png);
    current = useEngines();
    const queue = queueFor(freshDir('save'), current.engines);
    assert.throws(
      () =>
        queue.run('remove-background', {
          files: [input],
          links: [],
          values: { ...values(), engine: '/usr/bin/true' },
        }),
      /engine/,
    );
  });

  test('the preview: the picture at up to 1,024 px beside its cut-out', async () => {
    const big = saved(
      'Big.png',
      await plain(2048, 1024).png({ compressionLevel: 1 }).toBuffer(),
    );
    current = useEngines();
    const queue = queueFor(freshDir('save'), current.engines);
    const previews = freshDir('previews');
    const { output } = await queue.preview(
      'remove-background',
      { file: big, values: values({ background: 'White' }) },
      { dir: previews, signal: new AbortController().signal },
    );
    const meta = await sharp(output).metadata();
    assert.deepEqual(
      [meta.format, meta.width, meta.height],
      ['png', 2048, 512],
    );
    // Left: the picture; right: white where there was no subject.
    assert.deepEqual(await pixelAt(output, 0, 0), [30, 120, 200, 255]);
    assert.deepEqual(await pixelAt(output, 1024, 0), [255, 255, 255, 255]);
    assert.deepEqual(
      await pixelAt(output, 1024 + 512, 256),
      [200, 40, 40, 255],
    );
    // Nothing else is left behind.
    assert.deepEqual(readdirSync(previews), [path.basename(output)]);
  });

  test('a cancelled run leaves nothing', async () => {
    const input = saved('Slow.png', png);
    current = useEngines({ FAKE_HELPER: 'hang' });
    const save = freshDir('save');
    const queue = queueFor(save, current.engines);
    const [job] = queue.run('remove-background', {
      files: [input],
      links: [],
      values: values(),
    });
    const end = ended(queue, job.id);
    // Once the helper has been started.
    await new Promise((resolve) => setTimeout(resolve, 300));
    queue.cancel(job.id);
    assert.equal((await end).status, 'cancelled');
    assert.deepEqual(readdirSync(save), []);
  });
});
