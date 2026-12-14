// The waveform of a file whose sound isn't as long as the file: its peaks
// are of the whole length, so they stay under the moments they were heard
// at. ffmpeg is a stand-in that says and writes what it is told to.
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { saidLength, waveform } from '../../src/media';

const dir = mkdtempSync(path.join(tmpdir(), 'offlane-waveform-'));
after(() => rmSync(dir, { recursive: true, force: true }));

/** A stand-in that says `said` and writes `seconds` of loud sound. */
function program(name: string, said: string, seconds: number, code = 0) {
  const file = path.join(dir, name);
  writeFileSync(
    file,
    `#!${process.execPath}
process.stderr.write(${JSON.stringify(said)});
const out = Buffer.alloc(${seconds} * 2000 * 2);
for (let at = 0; at < out.length; at += 2) out.writeInt16LE(8000, at);
process.stdout.write(out, () => { process.exitCode = ${code}; });
`,
  );
  chmodSync(file, 0o755);
  return file;
}

const describes = (length: string) =>
  `Input #0, mov, from 'file:a.mov':\n  Metadata:\n    title : x\n  Duration: ${length}, start: 0.000000, bitrate: 90 kb/s\n`;

describe('the length ffmpeg says', () => {
  test('is read in hours, minutes and seconds', () => {
    assert.equal(saidLength(describes('01:02:03.50')), 3723.5);
  });
  test('is none where it isn’t known, or is only a guess', () => {
    assert.equal(saidLength(describes('N/A')), 0);
    assert.equal(saidLength(''), 0);
    assert.equal(
      saidLength(
        `[mp3 @ 0x1] Estimating duration from bitrate, this may be inaccurate\n${describes('00:00:10.00')}`,
      ),
      0,
    );
  });
});

describe('a waveform', () => {
  test('is quiet after a sound that ends before its file does', async () => {
    const ffmpeg = program('short', describes('00:00:04.00'), 2);
    assert.deepEqual(await waveform(ffmpeg, 'a.mov', 4), [1, 1, 0, 0]);
  });
  test('keeps all of a sound longer than its file says', async () => {
    const ffmpeg = program('long', describes('00:00:01.00'), 2);
    assert.deepEqual(await waveform(ffmpeg, 'a.mov', 4), [1, 1, 1, 1]);
  });
  test('is the sound’s own length where the file’s isn’t said', async () => {
    const ffmpeg = program('unsaid', describes('N/A'), 2);
    assert.deepEqual(await waveform(ffmpeg, 'a.mov', 2), [1, 1]);
  });
  test('is none for a file without sound', async () => {
    const ffmpeg = program(
      'silent',
      `${describes('00:00:04.00')}Stream map '0:a:0' matches no streams.\n`,
      0,
      1,
    );
    assert.equal(await waveform(ffmpeg, 'a.mov', 2), null);
  });
});
