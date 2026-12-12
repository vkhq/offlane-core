// SPDX-License-Identifier: GPL-3.0-or-later
// The camera RAW reader: offlane-raw's answers checked whole, its exit codes
// told in plain words, cancel sent as SIGTERM, and a preview it writes
// checked before it is used. The program is a fake.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  apertureText,
  cameraName,
  exposureText,
  megapixelsText,
  shownText,
  shutterText,
  takenText,
} from '../../shared/images/camera';
import type { run } from '../../src/engine/runner';
import { RawError, RawReader, rawWords } from '../../src/engines/libraw';
import { parseIdentify, parsePreview } from '../../src/images/raw/answers';

const tmp = realpathSync(mkdtempSync(path.join(tmpdir(), 'libraw-')));
after(() => rmSync(tmp, { recursive: true, force: true }));

/** An answer as the program gives one for a Canon R5. */
const r5 = {
  make: 'Canon',
  model: 'Canon EOS R5',
  lens: 'RF24-105mm F4 L IS USM',
  iso: 400,
  shutter: 0.004,
  aperture: 4,
  focalLength: 50,
  takenAt: '2026-12-12T09:30:05',
  gps: null,
  width: 8192,
  height: 5464,
  orientation: 1,
  previews: [
    { width: 160, height: 120, format: 'bitmap', bytes: 57600 },
    { width: 8192, height: 5464, format: 'jpeg', bytes: 2_400_000 },
  ],
  decodable: true,
  decoder: 'crx_load_raw',
};

describe('what identify says, checked', () => {
  test('a real answer is taken as it is', () => {
    assert.deepEqual(parseIdentify(JSON.stringify(r5)), r5);
  });

  test('what isn’t known is null, and a missing field counts as unknown', () => {
    const facts = parseIdentify(
      JSON.stringify({ make: null, previews: [], decodable: false }),
    );
    assert.equal(facts?.make, null);
    assert.equal(facts?.model, null);
    assert.equal(facts?.width, null);
    assert.equal(facts?.decodable, false);
    assert.deepEqual(facts?.previews, []);
  });

  test('anything else is refused whole', () => {
    const bad: unknown[] = [
      'not json',
      '[]',
      'null',
      '{}{}',
      JSON.stringify({ ...r5, make: 'x'.repeat(201) }),
      JSON.stringify({ ...r5, model: 'EOS\u0007R5' }),
      JSON.stringify({ ...r5, lens: 'a b' }),
      JSON.stringify({ ...r5, iso: '400' }),
      JSON.stringify({ ...r5, iso: -1 }),
      JSON.stringify({ ...r5, shutter: 1e9 }),
      JSON.stringify({ ...r5, shutter: 1e-300 }),
      JSON.stringify({ ...r5, takenAt: '2026-02-30T10:00:00' }),
      JSON.stringify({ ...r5, takenAt: '2026-12-12 09:30:05' }),
      JSON.stringify({ ...r5, takenAt: '2026-12-12T09:30:05Z' }),
      JSON.stringify({ ...r5, width: 1.5 }),
      JSON.stringify({ ...r5, width: 20000, height: 20000 }),
      JSON.stringify({ ...r5, height: null }),
      JSON.stringify({ ...r5, orientation: 9 }),
      JSON.stringify({ ...r5, gps: { lat: 91, lon: 0, alt: null } }),
      JSON.stringify({ ...r5, gps: { lat: 'N', lon: 0 } }),
      JSON.stringify({ ...r5, previews: {} }),
      JSON.stringify({
        ...r5,
        previews: [{ width: 1, height: 1, format: 'heic', bytes: 1 }],
      }),
      JSON.stringify({ ...r5, previews: Array(33).fill(r5.previews[0]) }),
      JSON.stringify({ ...r5, decodable: 'yes' }),
      JSON.stringify({ ...r5, decoder: 7 }),
      `{"make":"${'x'.repeat(70_000)}"}`,
    ];
    for (const answer of bad) {
      assert.equal(parseIdentify(answer as string), null, String(answer));
    }
  });

  test('a preview’s answer must say its size and bytes', () => {
    assert.deepEqual(
      parsePreview('{"width":8192,"height":5464,"orientation":6,"bytes":9}'),
      { width: 8192, height: 5464, orientation: 6, bytes: 9 },
    );
    // No orientation said is upright.
    assert.equal(
      parsePreview('{"width":2,"height":2,"bytes":9}')?.orientation,
      1,
    );
    for (const answer of [
      '{"width":2,"height":2}',
      '{"width":2,"height":2,"bytes":0}',
      '{"width":2,"height":2,"bytes":9,"orientation":0}',
      '[1]',
    ]) {
      assert.equal(parsePreview(answer), null, answer);
    }
  });
});

describe('a camera and its exposure in words', () => {
  test('the camera as people say it', () => {
    assert.equal(cameraName('Canon', 'Canon EOS R5'), 'Canon EOS R5');
    assert.equal(cameraName('SONY', 'ILCE-7M4'), 'SONY ILCE-7M4');
    assert.equal(cameraName('NIKON CORPORATION', 'NIKON Z 8'), 'NIKON Z 8');
    assert.equal(cameraName('Apple', 'iPhone 15 Pro'), 'Apple iPhone 15 Pro');
    assert.equal(cameraName(null, 'X-T5'), 'X-T5');
    assert.equal(cameraName('FUJIFILM', null), 'FUJIFILM');
    assert.equal(cameraName(null, '  '), null);
    // What can’t be seen, or would turn the line round, goes.
    assert.equal(shownText('Leica‮ Q3\u0000'), 'Leica Q3');
    assert.equal([...shownText('x'.repeat(100))!].length, 64);
  });

  test('the exposure as cameras show it', () => {
    assert.equal(shutterText(0.004), '1/250 s');
    assert.equal(shutterText(1 / 8000), '1/8000 s');
    assert.equal(shutterText(0.5), '0.5 s');
    assert.equal(shutterText(30), '30 s');
    assert.equal(apertureText(2.8), 'f/2.8');
    assert.equal(
      exposureText({ shutter: 0.004, aperture: 4, iso: 400 }),
      '1/250 s · f/4 · ISO 400',
    );
    assert.equal(exposureText({ iso: 100 }), 'ISO 100');
    assert.equal(exposureText({}), null);
    assert.equal(megapixelsText(8192, 5464), '45 MP');
    assert.equal(megapixelsText(4032, 3024), '12.2 MP');
    assert.equal(takenText('2026-12-12T09:30:05'), '12 Dec 2026');
    assert.equal(takenText('2026-13-12T09:30:05'), null);
    assert.equal(takenText(null), null);
  });
});

type RunCall = { program: string; args: string[]; stop?: string };

/** A reader over a fake program: each run answers as `answer` says. */
function reader(
  answer: (
    args: string[],
    signal?: AbortSignal,
  ) => Promise<{
    code: number | null;
    stdout?: string;
    timedOut?: boolean;
  }>,
  program: string | null = '/Applications/Toolkits/offlane-raw',
) {
  const calls: RunCall[] = [];
  const fake = (async (file, args, options) => {
    calls.push({ program: file, args, stop: options?.stopSignal });
    const said = await answer(args, options?.signal);
    for (const line of (said.stdout ?? '').split('\n')) {
      if (line) options?.onStdout?.(line);
    }
    return {
      code: said.code,
      killed: options?.signal?.aborted ?? false,
      timedOut: said.timedOut ?? false,
      stderrTail: [],
    };
  }) as typeof run;
  return {
    reader: new RawReader({ program: () => program, run: fake }),
    calls,
  };
}

const file = path.join(tmp, 'IMG_0001.CR3');

describe('running the reader', () => {
  test('identify gives the checked facts, from an absolute path, stopped with SIGTERM', async () => {
    const { reader: raw, calls } = reader(async () => ({
      code: 0,
      stdout: JSON.stringify(r5, null, 2),
    }));
    assert.deepEqual(await raw.identify(file), r5);
    assert.deepEqual(calls, [
      {
        program: '/Applications/Toolkits/offlane-raw',
        args: ['identify', file],
        stop: 'SIGTERM',
      },
    ]);
  });

  test('a path that isn’t absolute and plain is never given to it, so none reads as an option', async () => {
    const { reader: raw, calls } = reader(async () => ({ code: 0 }));
    for (const bad of [
      '-version',
      '--help',
      'IMG_0001.CR3',
      '/tmp/../etc/x',
      '/tmp/a\0b',
    ]) {
      await assert.rejects(raw.identify(bad), RawError);
    }
    await assert.rejects(raw.preview(file, '-out.jpg'), RawError);
    assert.deepEqual(calls, []);
  });

  test('each exit code in plain words, never the program’s own', async () => {
    const cases: [number | null, string, string][] = [
      [1, 'failed', 'The camera RAW reader couldn’t read this file.'],
      [2, 'unsupported', 'LibRaw can’t read this camera’s RAW files yet.'],
      [3, 'damaged', 'This file is damaged, or isn’t a camera RAW file.'],
      [4, 'too-big', 'This RAW file is too large to open.'],
      [5, 'cancelled', 'Cancelled'],
      [6, 'no-preview', 'This RAW file has no preview picture in it.'],
      [139, 'failed', 'The camera RAW reader couldn’t read this file.'],
      [null, 'failed', 'The camera RAW reader couldn’t read this file.'],
    ];
    for (const [exit, code, words] of cases) {
      const { reader: raw } = reader(async () => ({
        code: exit,
        stdout: '/Users/someone/secret.cr3: crashed',
      }));
      await assert.rejects(
        raw.identify(file),
        (error: unknown) =>
          error instanceof RawError &&
          error.code === code &&
          error.message === words,
        String(exit),
      );
    }
  });

  test('the camera is named when it can’t be read', () => {
    assert.equal(
      rawWords('unsupported', {
        ...parseIdentify(JSON.stringify(r5))!,
        make: 'NIKON CORPORATION',
        model: 'NIKON Z 8',
        decodable: false,
        decoder: 'nikon_he_load_raw',
      }),
      'LibRaw can’t read this NIKON Z 8 file (high-efficiency RAW) yet.',
    );
  });

  test('an answer too long, or not one, is refused; too slow is said so', async () => {
    const long = reader(async () => ({
      code: 0,
      stdout: `{"make":"${'x'.repeat(100)}",\n`.repeat(1000),
    })).reader;
    await assert.rejects(long.identify(file), /couldn’t read this file/);
    const notJson = reader(async () => ({ code: 0, stdout: 'hello' })).reader;
    await assert.rejects(notJson.identify(file), /couldn’t read this file/);
    const slow = reader(async () => ({ code: null, timedOut: true })).reader;
    await assert.rejects(slow.identify(file), /took too long/);
  });

  test('not installed, it says so and runs nothing', async () => {
    const { reader: raw, calls } = reader(async () => ({ code: 0 }), null);
    assert.equal(raw.available(), false);
    await assert.rejects(raw.identify(file), /isn’t installed/);
    assert.deepEqual(calls, []);
  });

  test('a preview is the JPEG it said it wrote, else deleted and refused', async () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    const make =
      (bytes: Buffer, said = bytes.length) =>
      async (args: string[]) => {
        writeFileSync(args[2], bytes, { flag: 'wx' });
        return {
          code: 0,
          stdout: `{"width":10,"height":8,"orientation":6,"bytes":${said}}`,
        };
      };
    const out = path.join(tmp, 'preview.jpg');
    const good = reader(make(jpeg)).reader;
    assert.deepEqual(await good.preview(file, out), {
      width: 10,
      height: 8,
      orientation: 6,
      bytes: jpeg.length,
    });
    assert.deepEqual(readFileSync(out), jpeg);
    rmSync(out);

    for (const bad of [
      reader(make(jpeg, jpeg.length + 1)).reader,
      reader(make(Buffer.from('GIF89a-not-a-jpeg'))).reader,
    ]) {
      await assert.rejects(bad.preview(file, out), RawError);
      assert.ok(!existsSync(out));
    }

    // A link in its place is never read through.
    const target = path.join(tmp, 'elsewhere.jpg');
    writeFileSync(target, jpeg);
    const linked = reader(async (args) => {
      symlinkSync(target, args[2]);
      return {
        code: 0,
        stdout: `{"width":10,"height":8,"bytes":${jpeg.length}}`,
      };
    }).reader;
    await assert.rejects(linked.preview(file, out), RawError);
    assert.ok(!existsSync(out));
    assert.ok(existsSync(target));
  });

  test('cancelled, it says Cancelled, and leaves no preview', async () => {
    const controller = new AbortController();
    const out = path.join(tmp, 'cancelled.jpg');
    const { reader: raw } = reader(async (args) => {
      writeFileSync(args[2], 'partial');
      controller.abort();
      return { code: 5 };
    });
    await assert.rejects(
      raw.preview(file, out, controller.signal),
      (error: unknown) =>
        error instanceof RawError && error.code === 'cancelled',
    );
    assert.ok(!existsSync(out));
  });
});

describe(
  'stopping the real program',
  { skip: process.platform === 'win32' && 'POSIX signals' },
  () => {
    test('a cancel reaches it as SIGTERM', async () => {
      const marker = path.join(tmp, 'got-term');
      const program = path.join(tmp, 'fake-raw');
      writeFileSync(
        program,
        `#!/bin/sh\ntrap 'echo term > "${marker}"; exit 5' TERM\nwhile true; do sleep 0.05; done\n`,
        { mode: 0o755 },
      );
      const raw = new RawReader({ program: () => program });
      const controller = new AbortController();
      const going = raw.identify(file, controller.signal);
      setTimeout(() => controller.abort(), 300);
      await assert.rejects(
        going,
        (error: unknown) =>
          error instanceof RawError && error.code === 'cancelled',
      );
      for (let tries = 0; tries < 50 && !existsSync(marker); tries++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(readFileSync(marker, 'utf8').trim(), 'term');
    });

    test('endless output without a newline is cut, never held whole', async () => {
      const program = path.join(tmp, 'fake-raw-endless');
      // Five megabytes on one line, then a clean exit.
      writeFileSync(
        program,
        `#!/bin/sh\nhead -c 5000000 /dev/zero | tr '\\0' x\nexit 0\n`,
        { mode: 0o755 },
      );
      const raw = new RawReader({ program: () => program });
      await assert.rejects(
        raw.identify(file),
        (error: unknown) =>
          error instanceof RawError && error.code === 'failed',
      );
    });
  },
);
