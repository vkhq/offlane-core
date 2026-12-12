// SPDX-License-Identifier: GPL-3.0-or-later
// BiRefNet Lite, the downloaded engine for Remove Background: the model's
// input and what is made of its answer, then the engine on a fake
// `ort-run` (src/tests/fakes/ort-run.mjs), which "finds" what is red, and
// Remove Background run through the queue on it.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, afterEach, describe, test } from 'node:test';

import sharp from 'sharp';

import { EngineError, Engines, setEngines } from '../../src/engines';
import { BIREFNET, ModelError, SubjectEngine } from '../../src/engines/subject';
import type { OsImage } from '../../src/images/os-image';
import { setImageRunner } from '../../src/images/pool';
import { processImage } from '../../src/images/work';
import { type ToolHandler, ToolQueue } from '../../src/tools/queue';
import { publishedParts } from '../../src/toolkits/publishedParts';
import type { Capabilities } from '../../shared/helper/protocol';
import type { MacState } from '../../shared/helper/reasons';
import {
  type ModelInput,
  inputShape,
  maskFromOutput,
  maskHasSubject,
  outputFits,
  planarInput,
  readPreprocessor,
} from '../../shared/images/birefnet';
import type { ToolJob } from '../../shared/tools';
import handler from '../../tools/images/remove-background/handler';

// The temporary folder is reached through a link on macOS.
const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'birefnet-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const freshDir = (name = 'case') => {
  const dir = path.join(root, `${name}-${made++}`);
  mkdirSync(dir);
  return dir;
};

/** The preprocessor file as BiRefNet Lite's release publishes it, byte
 *  for byte (its hash is checked against the pinned one below). */
const PUBLISHED_CONFIG = `{
  "do_normalize": true,
  "do_rescale": true,
  "do_resize": true,
  "feature_extractor_type": "ViTFeatureExtractor",
  "image_mean": [
    0.485,
    0.456,
    0.406
  ],
  "image_processor_type": "ViTFeatureExtractor",
  "image_std": [
    0.229,
    0.224,
    0.225
  ],
  "resample": 2,
  "rescale_factor": 0.00392156862745098,
  "size": {
    "height": 1024,
    "width": 1024
  }
}`;

const published = readPreprocessor(JSON.parse(PUBLISHED_CONFIG))!;

describe('the model’s input', () => {
  test('the published preprocessor file is the one pinned', () => {
    const part = publishedParts.find((one) => one.id === BIREFNET.model)!;
    const pinned = part.files.find(
      (file) => file.name === BIREFNET.preprocessor,
    )!;
    assert.ok('sha256' in pinned.hash);
    assert.equal(
      createHash('sha256').update(PUBLISHED_CONFIG).digest('hex'),
      pinned.hash.sha256,
    );
    assert.ok(part.contents.includes(BIREFNET.weights));
    const program = publishedParts.find((one) => one.id === BIREFNET.program)!;
    assert.ok(program.contents.includes(BIREFNET.runner));
  });

  test('read from it: a 1,024 square, scaled to 0–1, ImageNet’s colours', () => {
    assert.deepEqual(published, {
      width: 1024,
      height: 1024,
      rescale: 1 / 255,
      mean: [0.485, 0.456, 0.406],
      std: [0.229, 0.224, 0.225],
    });
    assert.equal(inputShape(published), '1x3x1024x1024');
  });

  test('a file it doesn’t understand is refused, never guessed at', () => {
    const config = JSON.parse(PUBLISHED_CONFIG) as Record<string, unknown>;
    const changed = (change: Record<string, unknown>) =>
      readPreprocessor({ ...config, ...change });
    assert.equal(readPreprocessor(null), null);
    assert.equal(readPreprocessor('size'), null);
    assert.equal(changed({ do_resize: false }), null);
    assert.equal(changed({ size: { height: 1024 } }), null);
    assert.equal(changed({ size: { height: 1e6, width: 1e6 } }), null);
    assert.equal(changed({ size: { height: 1024.5, width: 1024 } }), null);
    assert.equal(changed({ image_std: [0.229, 0, 0.225] }), null);
    assert.equal(changed({ image_mean: [0.485, 0.456] }), null);
    assert.equal(changed({ image_mean: [0.485, 0.456, 'x'] }), null);
    assert.equal(changed({ rescale_factor: -1 }), null);
    // Steps it says are off are left out.
    assert.deepEqual(changed({ do_normalize: false, do_rescale: false }), {
      width: 1024,
      height: 1024,
      rescale: 1,
      mean: [0, 0, 0],
      std: [1, 1, 1],
    });
  });

  test('colours are normalised and laid out a plane at a time', () => {
    const input: ModelInput = { ...published, width: 2, height: 1 };
    // Two pixels, RGBA: pure red, then white.
    const rgb = new Uint8Array([255, 0, 0, 9, 255, 255, 255, 9]);
    const bytes = planarInput(rgb, 4, input)!;
    assert.equal(bytes.length, 2 * 3 * 4);
    const view = new DataView(bytes.buffer);
    const at = (index: number) => view.getFloat32(index * 4, true);
    const norm = (value: number, colour: number) =>
      (value / 255 - published.mean[colour]) / published.std[colour];
    const expected = [
      norm(255, 0),
      norm(255, 0),
      norm(0, 1),
      norm(255, 1),
      norm(0, 2),
      norm(255, 2),
    ];
    expected.forEach((value, index) =>
      assert.ok(Math.abs(at(index) - value) < 1e-5, `${index}`),
    );
    // A picture not of the square's size, or of too few channels.
    assert.equal(planarInput(rgb.subarray(4), 4, input), null);
    assert.equal(planarInput(new Uint8Array(4), 2, input), null);
  });

  test('only an output of one plane of the square fits', () => {
    const fits = (printed: string) => outputFits(printed, published);
    assert.ok(fits('{"shape":[1,1,1024,1024]}\n'));
    assert.ok(fits('loading\n{"shape":[1,1024,1024]}\n\n'));
    assert.ok(fits('{"shape":[1024,1024]}'));
    assert.ok(!fits('{"shape":[1,2,1024,1024]}'));
    assert.ok(!fits('{"shape":[1,1,512,512]}'));
    assert.ok(!fits('{"shape":[1,1,1024,"1024"]}'));
    assert.ok(!fits('{"shape":[1,1,1,1,1024,1024]}'));
    assert.ok(!fits('{"shape":[1,1,1024,1024]}\nsomething after'));
    assert.ok(!fits(''));
    assert.ok(!fits('not json'));
  });

  test('scores become a mask; one that isn’t a number is behind', () => {
    const scores = new Uint8Array(5 * 4);
    const view = new DataView(scores.buffer);
    [0, 20, -20, Number.NaN, Number.POSITIVE_INFINITY].forEach((value, i) =>
      view.setFloat32(i * 4, value, true),
    );
    assert.deepEqual([...maskFromOutput(scores, 5)!], [128, 255, 0, 0, 255]);
    assert.equal(maskFromOutput(scores, 4), null);
    assert.equal(maskFromOutput(scores.subarray(1), 5), null);
  });

  test('a few stray pixels are no subject', () => {
    const mask = new Uint8Array(10_000);
    assert.ok(!maskHasSubject(mask));
    mask.fill(127, 0, 5000);
    assert.ok(!maskHasSubject(mask), 'not sure enough');
    mask[0] = 255;
    assert.ok(!maskHasSubject(mask), 'one pixel');
    mask.fill(200, 100, 110);
    assert.ok(maskHasSubject(mask));
  });
});

// --- The engine, on a fake ort-run ---------------------------------------

/** A fake install: the program (the fake, run by this Node) and the
 *  model's two files, as `file` would give them once checked. */
function fakeInstall(config = PUBLISHED_CONFIG) {
  const dir = freshDir('install');
  const runner = path.join(dir, 'ort-run');
  const fake = readFileSync(
    path.resolve(__dirname, '../fakes/ort-run.mjs'),
    'utf8',
  );
  writeFileSync(runner, `#!${process.execPath}\n${fake}`);
  chmodSync(runner, 0o755);
  const weights = path.join(dir, 'model.onnx');
  writeFileSync(weights, 'fake birefnet weights');
  const preprocessor = path.join(dir, 'preprocessor.json');
  writeFileSync(preprocessor, config);
  const files: Record<string, string> = {
    [`${BIREFNET.program}/${BIREFNET.runner}`]: runner,
    [`${BIREFNET.model}/${BIREFNET.weights}`]: weights,
    [`${BIREFNET.model}/${BIREFNET.preprocessor}`]: preprocessor,
  };
  return { files, dir };
}

function engineOn(
  options: {
    env?: Record<string, string>;
    files?: Record<string, string>;
    verified?: boolean;
    timeoutMs?: number;
  } = {},
) {
  const files = options.files ?? fakeInstall().files;
  const log = path.join(freshDir('log'), 'runs.jsonl');
  const engine = new SubjectEngine({
    file: async (part, relative) => files[`${part}/${relative}`] ?? null,
    verify: async (part) =>
      part === BIREFNET.program && (options.verified ?? true),
    env: { FAKE_ORT_LOG: log, ...options.env },
    timeoutMs: options.timeoutMs,
    graceMs: 200,
  });
  const runs = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map(
            (line) =>
              JSON.parse(line) as {
                args: string[];
                pid: number;
                env: string[];
                began: number;
                ended: number | null;
              },
          )
      : [];
  return { engine, runs };
}

/** A blue picture with an opaque red box at `box`; the blue as opaque
 *  as `alpha` says. */
async function picture(
  width: number,
  height: number,
  box: { left: number; top: number; width: number; height: number },
  alpha = 1,
) {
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
  const file = path.join(freshDir('picture'), 'picture.png');
  await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 30, g: 120, b: 200, alpha },
    },
  })
    .composite([{ input: red, left: box.left, top: box.top }])
    .png()
    .toFile(file);
  return file;
}

async function pixel(file: string, x: number, y: number) {
  const { data, info } = await sharp(file)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  return [...data.subarray(at, at + 4)];
}

const box = { left: 100, top: 50, width: 100, height: 80 };
const small = { left: 20, top: 10, width: 20, height: 20 };

/** Where the engine writes: a fresh folder of its own, as the handler
 *  gives it. */
const outIn = () => path.join(freshDir('subject'), 'subject.png');

const lift = (
  engine: SubjectEngine,
  image: string,
  out: string,
  options: { crop?: boolean; signal?: AbortSignal } = {},
) =>
  engine.run(
    'lift-subject',
    { image, out, crop: options.crop ?? false },
    { signal: options.signal },
  );

describe('the engine on a fake ort-run', () => {
  test('the subject keeps its colours; the rest becomes see-through', async () => {
    const { engine, runs } = engineOn();
    const image = await picture(300, 200, box);
    const out = outIn();
    const progress: (number | null)[] = [];
    const result = await engine.run(
      'lift-subject',
      { image, out, crop: false },
      { onProgress: (fraction) => progress.push(fraction) },
    );
    assert.deepEqual(result, { width: 300, height: 200, subjects: 1 });
    const meta = await sharp(out).metadata();
    assert.deepEqual([meta.width, meta.height, meta.channels], [300, 200, 4]);
    assert.deepEqual(await pixel(out, 150, 90), [200, 40, 40, 255]);
    assert.equal((await pixel(out, 10, 10))[3], 0);
    assert.equal((await pixel(out, 290, 190))[3], 0);
    // Its working files are gone; only the result is left.
    assert.deepEqual(readdirSync(path.dirname(out)), ['subject.png']);
    assert.deepEqual(progress, [0.1, null, 0.9, 1]);

    // The program is given the model, the floats, the shape and where to
    // write, and none of main's environment but what it needs.
    const [run] = runs().filter((one) => one.ended);
    assert.equal(run.args.length, 4);
    assert.ok(run.args[0].endsWith('model.onnx'));
    assert.equal(run.args[2], '1x3x1024x1024');
    for (const name of run.env) {
      assert.ok(
        ['FAKE_ORT_LOG', 'HOME', 'PATH', 'TMPDIR'].includes(name) ||
          // macOS's /bin/sh and Node add their own.
          ['_', 'PWD', 'SHLVL', '__CF_USER_TEXT_ENCODING'].includes(name),
        name,
      );
    }
  });

  test('crop cuts the picture down to the subject', async () => {
    const { engine } = engineOn();
    const out = outIn();
    const result = await lift(engine, await picture(300, 200, box), out, {
      crop: true,
    });
    assert.equal(result.subjects, 1);
    const meta = await sharp(out).metadata();
    // Scaled to 1,024 and back: within a pixel or two at each edge.
    assert.ok(Math.abs(meta.width! - box.width) <= 4, `${meta.width}`);
    assert.ok(Math.abs(meta.height! - box.height) <= 4, `${meta.height}`);
    assert.deepEqual([result.width, result.height], [meta.width, meta.height]);
  });

  test('what was see-through stays so, whatever the model says', async () => {
    const { engine } = engineOn({ env: { FAKE_ORT: 'everything' } });
    const out = outIn();
    await lift(engine, await picture(300, 200, box, 0), out);
    assert.equal((await pixel(out, 10, 10))[3], 0);
    assert.deepEqual(await pixel(out, 150, 90), [200, 40, 40, 255]);
  });

  test('nothing in front is no subject, and nothing is written', async () => {
    const { engine } = engineOn({ env: { FAKE_ORT: 'nothing' } });
    const out = outIn();
    const result = await lift(engine, await picture(300, 200, box), out);
    assert.deepEqual(result, { width: 300, height: 200, subjects: 0 });
    assert.deepEqual(readdirSync(path.dirname(out)), []);
  });

  test('not downloaded, or changed since, is said with what to do', async () => {
    const image = await picture(60, 40, small);
    const { files } = fakeInstall();
    for (const missing of Object.keys(files)) {
      const { engine, runs } = engineOn({
        files: { ...files, [missing]: '' },
      });
      await assert.rejects(
        lift(engine, image, outIn()),
        (error: Error) =>
          error instanceof EngineError &&
          /Download it again in Settings › Engines/.test(error.message),
        missing,
      );
      assert.equal(runs().length, 0);
    }
    // The program's library changed: its part doesn't verify.
    const { engine } = engineOn({ verified: false });
    await assert.rejects(lift(engine, image, outIn()), /isn’t downloaded/);
  });

  test('a preprocessor file it doesn’t understand stops before any work', async () => {
    const image = await picture(60, 40, small);
    for (const config of [
      '{"size":{"height":99999,"width":99999}}',
      'not json',
      ' '.repeat(100_000),
    ]) {
      const { engine, runs } = engineOn({ files: fakeInstall(config).files });
      await assert.rejects(
        lift(engine, image, outIn()),
        /aren’t the ones expected/,
      );
      assert.equal(runs().length, 0);
    }
  });

  test('the program’s failures are said in words, never its own', async () => {
    const image = await picture(60, 40, small);
    const cases: [string, RegExp][] = [
      ['fail', /couldn’t cut out the subject/],
      ['short', /couldn’t cut out the subject/],
      ['shape', /aren’t the ones expected/],
    ];
    for (const [mode, words] of cases) {
      const { engine } = engineOn({ env: { FAKE_ORT: mode } });
      const out = outIn();
      await assert.rejects(lift(engine, image, out), (error: Error) => {
        assert.match(error.message, words, mode);
        assert.ok(!error.message.includes('ort-run'), error.message);
        return error instanceof EngineError;
      });
      assert.deepEqual(readdirSync(path.dirname(out)), [], mode);
    }
    // What it wrote to stderr is kept for debugging, out of the words.
    const { engine } = engineOn({ env: { FAKE_ORT: 'fail' } });
    await assert.rejects(
      lift(engine, image, outIn()),
      (error: Error) =>
        error instanceof ModelError && error.stderr.includes('could not load'),
    );
  });

  test('a picture that can’t be read is refused before the model runs', async () => {
    const { engine, runs } = engineOn();
    const bad = path.join(freshDir('bad'), 'picture.png');
    writeFileSync(bad, 'not a picture');
    await assert.rejects(lift(engine, bad, outIn()), /couldn’t read/);
    assert.equal(runs().length, 0);
  });

  test('one that hangs is stopped after its time, and ended', async () => {
    const { engine, runs } = engineOn({
      env: { FAKE_ORT: 'hang' },
      timeoutMs: 1500,
    });
    const out = outIn();
    await assert.rejects(
      lift(engine, await picture(60, 40, small), out),
      /took too long/,
    );
    await gone(runs()[0].pid);
    assert.deepEqual(readdirSync(path.dirname(out)), []);
  });

  test('cancelling ends the program, and one waiting its turn at once', async () => {
    const { engine, runs } = engineOn({ env: { FAKE_ORT: 'hang' } });
    const image = await picture(60, 40, small);
    const first = new AbortController();
    const second = new AbortController();
    const running = lift(engine, image, outIn(), { signal: first.signal });
    const waiting = lift(engine, image, outIn(), { signal: second.signal });
    await until(() => runs().length === 1);
    // The second waits for the first: only one program is running.
    second.abort();
    await assert.rejects(waiting, /Cancelled/);
    assert.equal(runs().length, 1);
    first.abort();
    await assert.rejects(running, /Cancelled/);
    await gone(runs()[0].pid);
    // Nothing more starts for either.
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(runs().length, 1);
  });

  test('pictures run one at a time', async () => {
    const { engine, runs } = engineOn();
    const image = await picture(60, 40, small);
    const results = await Promise.all(
      [1, 2, 3].map(() => lift(engine, image, outIn())),
    );
    assert.ok(results.every((result) => result.subjects === 1));
    const finished = runs()
      .filter((run) => run.ended !== null)
      .sort((a, b) => a.began - b.began);
    assert.equal(finished.length, 3);
    for (let i = 1; i < finished.length; i++) {
      assert.ok(finished[i].began >= finished[i - 1].ended!, 'overlapped');
    }
  });

  test('requests are checked as the helper’s are; other work is refused', async () => {
    const { engine, runs } = engineOn();
    const image = await picture(60, 40, small);
    await assert.rejects(
      lift(engine, 'picture.png', outIn()),
      /turned away/,
      'a relative path',
    );
    await assert.rejects(lift(engine, image, image), /turned away/);
    await assert.rejects(
      engine.run('recognize-text', { images: [image], languages: 'auto' }),
      /can’t do that/,
    );
    assert.equal(runs().length, 0);
  });

  test('an existing file at the result’s place is never written over', async () => {
    const { engine } = engineOn();
    const out = outIn();
    writeFileSync(out, 'kept');
    await assert.rejects(lift(engine, await picture(60, 40, small), out));
    assert.equal(readFileSync(out, 'utf8'), 'kept');
  });
});

/** Waits until the process `pid` has ended. */
async function gone(pid: number) {
  await until(() => {
    try {
      process.kill(pid, 0);
      return false;
    } catch {
      return true;
    }
  });
}

async function until(check: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('Waited too long.');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// --- Remove Background on it, through the queue ---------------------------

describe('Remove Background on BiRefNet Lite', () => {
  /** No HEIC here: the operating system's codecs are a Mac's. */
  const noOs: OsImage = {
    available: () => false,
    decode: () => Promise.reject(new Error('No sips here.')),
    decodeRaw: () => Promise.reject(new Error('No sips here.')),
    encodeHeic: () => Promise.reject(new Error('No sips here.')),
  };

  /** A Mac too old for macOS's own subject lifting. */
  const oldMac: MacState = {
    status: 'known',
    capabilities: {
      macos: '13.6',
      text: { available: true, languages: ['en-US'] },
      subject: { available: false },
      speech: { available: false, languages: [], installed: [] },
      translation: { available: false, languages: [] },
      model: { availability: 'unsupported-os', contextSize: null },
    } satisfies Capabilities,
  };

  afterEach(() => {
    setImageRunner(null);
    setEngines(null);
  });

  function enginesWith(downloaded: boolean) {
    setImageRunner({
      run: (job, { signal }) => processImage(job, { os: noOs, signal }),
    });
    const engines = new Engines({
      tools: [
        { id: 'remove-background', name: 'Remove Background', area: 'subject' },
      ],
      mac: () => oldMac,
      run: () => Promise.reject(new Error('macOS’s engine isn’t used here.')),
      installed: (id) =>
        [BIREFNET.program, BIREFNET.model].includes(id as never) ? 1000 : null,
      downloaded: (id) =>
        downloaded && id === 'birefnet-lite' ? engineOn().engine.run : null,
    });
    setEngines(engines);
    return engines;
  }

  async function runOn(engines: Engines, file: string) {
    const save = freshDir('save');
    const queue = new ToolQueue({
      handlers: new Map([['remove-background', handler as ToolHandler]]),
      getFfmpeg: () => null,
      getOutputDir: () => save,
      engineOffers: (id) => engines.offersFor(id),
    });
    const [job] = queue.run('remove-background', {
      files: [file],
      links: [],
      values: {
        engine: 'birefnet-lite',
        background: 'White',
        colour: '#2f6feb',
        crop: false,
        format: 'PNG',
      },
    });
    const done = await new Promise<ToolJob>((resolve) => {
      const look = (one: ToolJob) => {
        if (one.id !== job.id) return;
        if (['done', 'failed', 'cancelled'].includes(one.status)) {
          queue.off('job-updated', look);
          resolve(one);
        }
      };
      queue.on('job-updated', look);
    });
    return { done, save };
  }

  test('a picture is cut out on it where macOS can’t', async () => {
    const engines = enginesWith(true);
    const offers = engines.offersFor('remove-background');
    assert.deepEqual(
      offers.map((offer) => [offer.id, offer.ready]),
      [
        ['macos', false],
        ['birefnet-lite', true],
      ],
    );
    const file = path.join(freshDir('in'), 'Product.png');
    writeFileSync(file, readFileSync(await picture(300, 200, box)));
    const { done, save } = await runOn(engines, file);
    assert.equal(done.status, 'done', done.error ?? '');
    const out = path.join(save, 'Product-cutout.png');
    assert.deepEqual(await pixel(out, 150, 90), [200, 40, 40, 255]);
    assert.deepEqual(await pixel(out, 10, 10), [255, 255, 255, 255]);
  });

  test('a downloaded engine with nothing to run it is said in words', async () => {
    const engines = enginesWith(false);
    await assert.rejects(
      engines.run('subject', 'birefnet-lite', {
        command: 'lift-subject',
        input: { image: '/a.png', out: '/b.png', crop: false },
      }),
      /BiRefNet Lite isn’t downloaded yet/,
    );
  });
});
