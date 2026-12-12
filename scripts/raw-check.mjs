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
//
// With `--reader <path to offlane-raw>`, a file macOS can't open is made by
// LibRaw, as the app makes it once the Media toolkit has the reader; with
// `--force-libraw` as well, every file is, macOS or not. Each line then
// also says how the file was made, and for LibRaw how its tones were found:
// the mean CIEDE2000 difference from the camera's own preview before and
// after the match, the saturation, and how long the match took. Where
// macOS can open the file too, it is made that way as well, and the mean
// CIEDE2000 difference between the two JPEGs is printed ("vs macOS").
//
//   node scripts/raw-check.mjs --reader ~/offlane-raw ~/Pictures/RAW
//   node scripts/raw-check.mjs --reader ~/offlane-raw --force-libraw ~/Pictures/RAW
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
const { meanDeltaE, smallCopy } = await load('../src/images/raw/tone.ts');
const { LIBRAW_MATCHED, LIBRAW_UNMATCHED, LIBRAW_PREVIEW } = await load(
  '../src/images/raw/render.ts',
);

/** Whether a JPEG's EXIF holds the camera's details (its maker, or when
 *  the photo was taken), not only what sharp writes into any JPEG. */
function hasCameraDetails(exif) {
  const listed = exif ? listExif(exif) : null;
  return Boolean(
    listed && (listed.ifd0.includes(0x010f) || listed.exif.includes(0x9003)),
  );
}

const usage =
  'Usage: node scripts/raw-check.mjs [--reader <offlane-raw> [--force-libraw]] <folder of RAW files>';
let reader = null;
let forceLibRaw = false;
let folder = null;
const args = process.argv.slice(2);
for (let at = 0; at < args.length; at++) {
  if (args[at] === '--reader' && args[at + 1])
    reader = path.resolve(args[++at]);
  else if (args[at] === '--force-libraw') forceLibRaw = true;
  else if (!folder && !args[at].startsWith('--')) folder = args[at];
  else {
    console.error(usage);
    process.exit(2);
  }
}
if (!folder || (forceLibRaw && !reader)) {
  console.error(usage);
  process.exit(2);
}
if (process.platform !== 'darwin' && !forceLibRaw) {
  console.error('This check needs macOS: it decodes RAW files with sips.');
  process.exit(2);
}

/** How the image work made a file, from its note. */
function wayOf(note) {
  if (note?.includes(LIBRAW_MATCHED)) return 'LibRaw, matched';
  if (note?.includes(LIBRAW_UNMATCHED)) return 'LibRaw, stretched';
  if (note?.includes(LIBRAW_PREVIEW)) return 'camera preview';
  return 'macOS';
}

/** What a tone report says, in a few words. */
function toneWords(report) {
  if (!report) return '';
  const ms = `${Math.round(report.ms)} ms`;
  if (report.way === 'stretched') return `stretched (${report.why}), ${ms}`;
  return [
    `ΔE ${report.before.toFixed(1)} → ${report.after.toFixed(1)}`,
    `sat ${report.saturation.toFixed(2)}`,
    report.quarters ? `preview turned ${report.quarters * 90}°` : '',
    report.grey ? 'grey preview' : '',
    ms,
  ]
    .filter(Boolean)
    .join(', ');
}

/** A JPEG as the small copy the tone match compares, at `aspect`. */
async function small(file, aspect) {
  const { data, info } = await sharp(file)
    .autoOrient()
    .resize({ width: 600, height: 600, fit: 'inside' })
    .removeAlpha()
    .toColourspace('srgb')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const picture = {
    width: info.width,
    height: info.height,
    data: Float32Array.from(data, (value) => value / 255),
  };
  return smallCopy(picture, aspect);
}

/** The mean CIEDE2000 difference between two JPEGs of one photo. */
async function difference(a, b) {
  const meta = await sharp(b).autoOrient().metadata();
  const aspect =
    (meta.autoOrient?.width ?? meta.width) /
    (meta.autoOrient?.height ?? meta.height);
  const [one, two] = await Promise.all([small(a, aspect), small(b, aspect)]);
  if (one.height !== two.height) return null;
  return meanDeltaE(one, two);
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
  let report = null;
  try {
    const result = await processImage(
      { input, dir, op: { kind: 'convert', format: 'jpeg' } },
      {
        os: osImage,
        ...(reader && { raw: { program: reader } }),
        libRawOnly: forceLibRaw,
        onTone: (said) => {
          report = said;
        },
      },
    );
    const seconds = (performance.now() - started) / 1000;
    let versus = '';
    if (forceLibRaw && result.file && osImage.available()) {
      // macOS's own JPEG of it, where it can make one, to compare with.
      const own = await mkdtemp(path.join(dir, 'macos-'));
      const mac = await processImage(
        { input, dir: own, op: { kind: 'convert', format: 'jpeg' } },
        { os: osImage },
      ).catch(() => null);
      const found = mac?.file ? await difference(result.file, mac.file) : null;
      versus =
        found === null ? 'vs macOS: none' : `vs macOS ΔE ${found.toFixed(1)}`;
    }
    if (!result.file) throw new Error('Nothing was made.');
    const meta = await sharp(result.file).metadata();
    const { width = 0, height = 0 } = meta;
    const megapixels = (width * height) / 1e6;
    const tooSmall = megapixels < 1;
    if (tooSmall) failed++;
    console.log(
      [
        name,
        `${width} × ${height} (${megapixels.toFixed(1)} MP)`,
        hasCameraDetails(meta.exif) ? 'EXIF' : 'no EXIF',
        `${seconds.toFixed(1)} s`,
        ...(reader ? [wayOf(result.note), toneWords(report), versus] : []),
        tooSmall ? 'UNDER 1 MP' : '',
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
