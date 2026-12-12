#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks camera RAW files through the real image work on a Mac: each file
// in a folder whose name is a RAW file's is converted to a JPEG, one at a
// time, as Convert Images converts it (macOS's sips, then sharp), and a
// line is printed for it:
//
//   name   width × height (megapixels)   EXIF   orientation   seconds   upright
//
// "EXIF" means the JPEG kept the camera's details: its maker, or when the
// photo was taken.
// "orientation" is the RAW file's own, as macOS reads it; "upright" says
// whether the JPEG is the way round that orientation says it should be, so
// a picture turned twice, or not at all, shows. The JPEG is written in a
// temporary folder and deleted; the RAW files are only read.
//
// It exits 1 if any JPEG is under one megapixel (a preview, not the
// photo), if any comes out the wrong way round, or if any file fails.
//
//   node scripts/raw-check.mjs ~/Pictures/RAW
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import sharp from 'sharp';
// The image work is TypeScript: it is loaded as the tests load it.
import 'tsx';

const { processImage } = await import('../src/images/work.ts');
const { sipsImage, sipsPath } = await import('../src/images/os-image.ts');
const { isRawName } = await import('../shared/images/raw.ts');
const { listExif } = await import('../src/images/exif.ts');

/** Whether a JPEG's EXIF holds the camera's details (its maker, or when
 *  the photo was taken), not only what sharp writes into any JPEG. */
function hasCameraDetails(exif) {
  const listed = exif ? listExif(exif) : null;
  return Boolean(
    listed && (listed.ifd0.includes(0x010f) || listed.exif.includes(0x9003)),
  );
}

const run = promisify(execFile);

/** What macOS says of a RAW file as it is stored: its size and the way up
 *  its camera saw it. Null for what sips can't say. */
async function stored(file) {
  try {
    const { stdout } = await run(sipsPath, [
      '-g',
      'pixelWidth',
      '-g',
      'pixelHeight',
      '-g',
      'orientation',
      file,
    ]);
    const value = (key) => {
      const found = new RegExp(`^\\s*${key}: (\\d+)`, 'm').exec(stdout);
      return found ? Number(found[1]) : null;
    };
    return {
      width: value('pixelWidth'),
      height: value('pixelHeight'),
      orientation: value('orientation') ?? 1,
    };
  } catch {
    return null;
  }
}

/** Whether a picture of `width` × `height` is the right way round for a
 *  RAW file stored as `raw`: turned on its side when its orientation says
 *  so (5 to 8), else as stored. Null when it can't be told. */
function upright(raw, width, height) {
  if (!raw?.width || !raw?.height || raw.width === raw.height) return null;
  if (width === height) return null;
  const sideways = raw.orientation >= 5 && raw.orientation <= 8;
  const storedWide = raw.width > raw.height;
  const madeWide = width > height;
  return sideways ? storedWide !== madeWide : storedWide === madeWide;
}

const folder = process.argv[2];
if (!folder) {
  console.error('Usage: node scripts/raw-check.mjs <folder of RAW files>');
  process.exit(2);
}
if (process.platform !== 'darwin') {
  console.error('This check needs macOS: it decodes RAW files with sips.');
  process.exit(2);
}

const names = (await readdir(folder, { withFileTypes: true }))
  .filter((entry) => entry.isFile() && isRawName(entry.name))
  .map((entry) => entry.name)
  .sort((a, b) => a.localeCompare(b));
if (names.length === 0) {
  console.error('There are no RAW files in that folder.');
  process.exit(2);
}

const osImage = sipsImage();
let failed = 0;
for (const name of names) {
  const input = path.resolve(folder, name);
  const dir = await mkdtemp(path.join(os.tmpdir(), 'raw-check-'));
  const started = performance.now();
  try {
    const result = await processImage(
      { input, dir, op: { kind: 'convert', format: 'jpeg' } },
      { os: osImage },
    );
    const seconds = (performance.now() - started) / 1000;
    if (!result.file) throw new Error('Nothing was made.');
    const meta = await sharp(result.file).metadata();
    const { width = 0, height = 0 } = meta;
    const megapixels = (width * height) / 1e6;
    const raw = await stored(input);
    const right = upright(raw, width, height);
    const small = megapixels < 1;
    if (small || right === false) failed++;
    console.log(
      [
        name,
        `${width} × ${height} (${megapixels.toFixed(1)} MP)`,
        hasCameraDetails(meta.exif) ? 'EXIF' : 'no EXIF',
        `orientation ${raw?.orientation ?? '?'}`,
        `${seconds.toFixed(1)} s`,
        right === null ? 'upright ?' : right ? 'upright' : 'TURNED WRONG',
        small ? 'UNDER 1 MP' : '',
      ]
        .filter(Boolean)
        .join('\t'),
    );
  } catch (error) {
    failed++;
    const seconds = (performance.now() - started) / 1000;
    console.log(
      `${name}\tFAILED: ${error instanceof Error ? error.message : error}\t${seconds.toFixed(1)} s`,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
console.log(
  failed === 0
    ? `All ${names.length} converted at full size, the right way round.`
    : `${failed} of ${names.length} need a look.`,
);
process.exit(failed === 0 ? 0 : 1);
