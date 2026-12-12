// SPDX-License-Identifier: GPL-3.0-or-later
// A held camera RAW file in the launcher: its camera, lens, exposure,
// megapixels and date where the camera RAW reader is installed, kept until
// the file changes; and its chip's picture from the camera's own JPEG. As
// any other picture without the reader.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { describe, test } from 'node:test';

import sharp from 'sharp';

import { factsDetails } from '../../shared/launcher/held';
import type { run } from '../../src/engine/runner';
import { RawReader } from '../../src/engines/libraw';
import {
  describeHeld,
  Facts,
  type RunProgram,
  rawHeldFacts,
} from '../../src/launcher/facts';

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
  previews: [{ width: 64, height: 48, format: 'jpeg', bytes: 1 }],
  decodable: true,
  decoder: 'crx_load_raw',
} as const;

/** A reader whose program says `r5`, and writes `jpeg` as its preview;
 *  `installed` says whether it is there now. */
function reader(jpeg?: Buffer) {
  const asked: string[] = [];
  let installed = true;
  const fake = (async (_file, args, opts) => {
    asked.push(args[0]);
    if (args[0] === 'preview') {
      if (!jpeg)
        return { code: 6, killed: false, timedOut: false, stderrTail: [] };
      writeFileSync(args[2], jpeg, { flag: 'wx' });
      opts?.onStdout?.(
        JSON.stringify({
          width: 64,
          height: 48,
          orientation: 6,
          bytes: jpeg.length,
        }),
      );
    } else {
      opts?.onStdout?.(JSON.stringify(r5));
    }
    return { code: 0, killed: false, timedOut: false, stderrTail: [] };
  }) as typeof run;
  return {
    raw: new RawReader({
      program: () => (installed ? '/kit/offlane-raw' : null),
      run: fake,
    }),
    asked,
    remove: () => {
      installed = false;
    },
  };
}

const sips: RunProgram = async () =>
  Buffer.from('  pixelWidth: 640\n  pixelHeight: 480\n');

describe('a held RAW file', () => {
  test('its camera, lens, exposure, megapixels and date, with the reader', async () => {
    const { raw } = reader();
    const facts = new Facts({
      ffmpeg: () => null,
      raw,
      run: sips,
      stat: async () => ({ size: 48_000_000, mtimeMs: 1 }),
    });
    const found = await facts.of(
      { path: '/photos/IMG_0001.CR3', kind: 'image' },
      new AbortController().signal,
    );
    assert.equal(found.camera, 'Canon EOS R5');
    assert.equal(found.width, 8192);
    assert.equal(
      factsDetails(found),
      'Canon EOS R5 · RF24-105mm F4 L IS USM · 1/250 s · f/4 · ISO 400 · 45 MP · 12 Dec 2026 · 48 MB',
    );
  });

  test('as today without it, or for a picture that isn’t RAW', async () => {
    const { raw, asked, remove } = reader();
    remove();
    const facts = new Facts({
      ffmpeg: () => null,
      raw,
      run: sips,
      stat: async () => ({ size: 48_000_000, mtimeMs: 1 }),
    });
    const signal = new AbortController().signal;
    const without = await facts.of(
      { path: '/p/IMG_0001.CR3', kind: 'image' },
      signal,
    );
    assert.equal(without.camera, undefined);
    assert.equal(factsDetails(without), '48 MB · 640 × 480');
    const plain = new Facts({
      ffmpeg: () => null,
      raw: reader().raw,
      run: sips,
      stat: async () => ({ size: 1000, mtimeMs: 1 }),
    });
    const jpeg = await plain.of(
      { path: '/p/IMG_0002.JPG', kind: 'image' },
      signal,
    );
    assert.equal(jpeg.camera, undefined);
    assert.deepEqual(asked, []);
  });

  test('kept until the file changes, or the reader comes or goes', async () => {
    const { raw, asked, remove } = reader();
    let mtimeMs = 1;
    const facts = new Facts({
      ffmpeg: () => null,
      raw,
      run: sips,
      stat: async () => ({ size: 48_000_000, mtimeMs }),
    });
    const signal = new AbortController().signal;
    const held = { path: '/p/IMG_0001.CR3', kind: 'image' as const };
    await facts.of(held, signal);
    await facts.of(held, signal);
    assert.equal(asked.length, 1);
    mtimeMs = 2;
    await facts.of(held, signal);
    assert.equal(asked.length, 2);
    remove();
    assert.equal((await facts.of(held, signal)).camera, undefined);
  });

  test('a camera the file doesn’t name still reads as a RAW file', () => {
    const found = rawHeldFacts({
      ...r5,
      make: null,
      model: null,
      lens: null,
      shutter: null,
      aperture: null,
      iso: null,
      takenAt: null,
      previews: [],
    });
    assert.deepEqual(found, { camera: '', width: 8192, height: 5464 });
    assert.equal(
      factsDetails({
        ...found,
        name: 'a.CR3',
        ext: 'cr3',
        kind: 'image',
        count: 1,
        size: 1000,
      }),
      '45 MP · 1.0 KB',
    );
  });

  test('its picture from the camera’s JPEG, the right way up, drawn once', async () => {
    const jpeg = await sharp({
      create: { width: 64, height: 48, channels: 3, background: '#3a7' },
    })
      .jpeg()
      .toBuffer();
    const { raw, asked } = reader(jpeg);
    const facts = new Facts({
      ffmpeg: () => null,
      raw,
      run: sips,
      stat: async () => ({ size: 48_000_000, mtimeMs: 1 }),
    });
    const drawn: number[] = [];
    const picture = async (file: string) => {
      drawn.push((await sharp(readFileSync(file)).metadata()).orientation ?? 0);
      return 'data:image/png;base64,AA==';
    };
    const said: string[] = [];
    for (let i = 0; i < 2; i++) {
      await describeHeld([{ path: '/p/IMG_0001.CR3', kind: 'image' }], {
        facts,
        signal: new AbortController().signal,
        tell: (found) => found.thumbnail && said.push(found.thumbnail),
        picture,
      });
    }
    assert.deepEqual(said, [
      'data:image/png;base64,AA==',
      'data:image/png;base64,AA==',
    ]);
    // Drawn from the preview once, turned as the camera said.
    assert.deepEqual(drawn, [6]);
    assert.equal(asked.filter((what) => what === 'preview').length, 1);
  });

  test('with no preview in it, drawn as any picture', async () => {
    const { raw } = reader();
    const facts = new Facts({
      ffmpeg: () => null,
      raw,
      run: sips,
      stat: async () => ({ size: 48_000_000, mtimeMs: 1 }),
    });
    const files: string[] = [];
    await describeHeld([{ path: '/p/IMG_0001.CR3', kind: 'image' }], {
      facts,
      signal: new AbortController().signal,
      tell: () => {},
      picture: async (file) => {
        files.push(file);
        return 'data:,';
      },
    });
    assert.deepEqual(files, ['/p/IMG_0001.CR3']);
  });
});
