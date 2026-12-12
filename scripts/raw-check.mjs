#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Checks camera RAW files through the real image work on a Mac: each file
// in a folder whose name is a RAW file's is converted to a JPEG, one at a
// time, as Convert Images converts it (macOS's sips, then sharp), and a
// line is printed for it:
//
//   name   width × height (megapixels)   EXIF   seconds
//
// "EXIF" means the JPEG kept the camera's details: its maker, or when the
// photo was taken. The JPEG is written in a temporary folder and deleted;
// the RAW files are only read. Which way up a picture is isn't checked: sips
// doesn't say which way a RAW file is stored, so look at one taken sideways.
//
// It exits 1 if any JPEG is under one megapixel (a preview, not the
// photo), or if any file fails.
//
//   node scripts/raw-check.mjs ~/Pictures/RAW
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import sharp from 'sharp';
// The image work is TypeScript: it is loaded as the tests load it.
import 'tsx';

/** A module's exports, whichever way this version of Node hands over
 *  TypeScript compiled to CommonJS: by name, or all under `default`. */
const load = async (file) => {
  const found = await import(file);
  return { ...found.default, ...found };
};

const { processImage } = await load('../src/images/work.ts');
const { sipsImage } = await load('../src/images/os-image.ts');
const { isRawName } = await load('../shared/images/raw.ts');
const { listExif } = await load('../src/images/exif.ts');

/** Whether a JPEG's EXIF holds the camera's details (its maker, or when
 *  the photo was taken), not only what sharp writes into any JPEG. */
function hasCameraDetails(exif) {
  const listed = exif ? listExif(exif) : null;
  return Boolean(
    listed && (listed.ifd0.includes(0x010f) || listed.exif.includes(0x9003)),
  );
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
    const small = megapixels < 1;
    if (small) failed++;
    console.log(
      [
        name,
        `${width} × ${height} (${megapixels.toFixed(1)} MP)`,
        hasCameraDetails(meta.exif) ? 'EXIF' : 'no EXIF',
        `${seconds.toFixed(1)} s`,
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
    ? `All ${names.length} converted at full size.`
    : `${failed} of ${names.length} need a look.`,
);
process.exit(failed === 0 ? 0 : 1);
