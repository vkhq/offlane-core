// SPDX-License-Identifier: GPL-3.0-or-later
// The pieces of a paused and resumed recording: how they are found, and
// joined only where nothing is lost by it.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  joinPieces,
  nextRunDir,
  recordedPieces,
} from '../../src/downloads/pieces';
import { ffmpeg, ffprobe, noFfmpeg, probe } from '../fixtures/media';
import { piece, pictures } from '../fixtures/recorded';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'dl-pieces-')));
after(() => rmSync(root, { recursive: true, force: true }));

let made = 0;
const folder = () => {
  const dir = path.join(root, String((made += 1)));
  mkdirSync(dir);
  return dir;
};

/** Writes files under `dir`, each a second newer than the one before. */
const put = (dir: string, files: Record<string, string>) =>
  Object.entries(files).forEach(([name, text], at) => {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    utimesSync(file, 1_700_000_000 + at, 1_700_000_000 + at);
  });

const found = async (dir: string) =>
  (await recordedPieces(dir)).map((file) => path.relative(dir, file));

describe('what was recorded', () => {
  test('is given in the order of the runs, past the ninth too', async () => {
    const dir = folder();
    put(dir, {
      'run-10/Film.mp4.part': 'ten',
      'run-2/done/Film.mp4': 'two',
      'Film.mp4.part': 'one',
      'run-9/Film.mp4.part': 'nine',
    });
    assert.deepEqual(await found(dir), [
      'Film.mp4.part',
      'run-2/done/Film.mp4',
      'run-9/Film.mp4.part',
      'run-10/Film.mp4.part',
    ]);
  });

  test('of two in one folder, is given by when each was written', async () => {
    const dir = folder();
    put(dir, { 'done/Film 10.mp4': 'one', 'Film 11.mp4.part': 'two' });
    assert.deepEqual(await found(dir), [
      'done/Film 10.mp4',
      'Film 11.mp4.part',
    ]);
  });

  test('leaves out what isn’t a recording, and half-made copies', async () => {
    const dir = folder();
    put(dir, {
      'Film.mp4': 'the recording',
      'Film.temp.mp4': 'half',
      'Film.m4a': 'half',
      'Film.en.vtt': 'words, which may be many more',
      'Film.fr.vtt.part': 'words',
      'Film.mp4.ytdl': 'notes',
      'Film.mp4.part-Frag3.part': 'bit',
      'Empty.mp4.part': '',
      'joined/joined.mp4': 'half',
    });
    assert.deepEqual(await found(dir), ['Film.mp4']);
  });

  test('is nothing in a folder that isn’t there', async () => {
    assert.deepEqual(await found(path.join(folder(), 'none')), []);
  });

  test('is never written over by the next run', async () => {
    const dir = folder();
    assert.equal(await nextRunDir(dir), dir);
    put(dir, { 'Film.mp4.part': '' });
    assert.equal(await nextRunDir(dir), dir);
    put(dir, { 'Film.mp4.part': 'one' });
    assert.equal(await nextRunDir(dir), path.join(dir, 'run-2'));
    put(dir, { 'run-2/done/Film.mp4': 'two' });
    assert.equal(await nextRunDir(dir), path.join(dir, 'run-3'));
  });
});

describe('pieces', { skip: noFfmpeg ?? false }, () => {
  const join = (pieces: string[], ext = '.mp4', signal?: AbortSignal) =>
    joinPieces(
      { ffmpeg: ffmpeg!, ffprobe: ffprobe! },
      pieces,
      path.join(folder(), 'joined'),
      ext,
      signal ?? new AbortController().signal,
    );

  /** All of each piece is in the one file. */
  const whole = (file: string | null, pieces: string[]) => {
    assert.ok(file);
    const seconds = pieces.reduce((sum, one) => sum + probe(one).seconds, 0);
    assert.ok(Math.abs(probe(file).seconds - seconds) < 0.3);
    assert.equal(
      pictures(file),
      pieces.reduce((sum, one) => sum + pictures(one), 0),
    );
  };

  test('of one kind are joined, whatever times they start at', async () => {
    const pieces = [
      piece(2, { from: 900 }),
      piece(1, { from: 100 }),
      piece(3, { from: 5000 }),
    ];
    const before = pieces.map((file) => readFileSync(file));
    const joined = await join(pieces);
    whole(joined.file, pieces);
    pieces.forEach((file, at) =>
      assert.ok(readFileSync(file).equals(before[at])),
    );
  });

  test('of two kinds are joined, whichever comes first', async () => {
    const pieces = [
      piece(2, { finished: true }),
      piece(1, { from: 100 }),
      piece(1, { finished: true }),
    ];
    whole((await join(pieces)).file, pieces);
    whole((await join(pieces.toReversed())).file, pieces);
  });

  test('of another size aren’t joined', async () => {
    const pieces = [piece(1), piece(1, { size: [320, 240] })];
    assert.deepEqual(await join(pieces), { file: null, pieces });
  });

  test('aren’t joined into a kind of file that isn’t known', async () => {
    const pieces = [piece(1), piece(1)];
    assert.deepEqual(await join(pieces, '.xyz'), { file: null, pieces });
  });

  test('that can’t be read are kept, not taken for empty', async () => {
    const broken = path.join(folder(), 'broken');
    writeFileSync(broken, Buffer.alloc(5000, 7));
    const pieces = [piece(1), broken, piece(1)];
    assert.deepEqual(await join(pieces), { file: null, pieces });
  });

  test('that only list other files are never followed', async () => {
    const other = piece(1);
    const list = path.join(folder(), 'list');
    writeFileSync(
      list,
      `#EXTM3U\n#EXTINF:1,\nfile://${other}\n#EXT-X-ENDLIST\n`,
    );
    const pieces = [other, list];
    assert.deepEqual(await join(pieces), { file: null, pieces });
  });

  test('with nothing in them are left out', async () => {
    const [first, last] = [piece(1), piece(1, { from: 50 })];
    // The first three packets only say what will come.
    const empty = path.join(folder(), 'empty');
    writeFileSync(empty, readFileSync(first).subarray(0, 3 * 188));
    const joined = await join([first, empty, last]);
    assert.deepEqual(joined.pieces, [first, last]);
    whole(joined.file, [first, last]);
    assert.deepEqual(await join([first, empty]), {
      file: null,
      pieces: [first],
    });
  });

  test('cut short in the middle are joined, with all they have', async () => {
    const cut = path.join(folder(), 'cut');
    const full = readFileSync(piece(3));
    writeFileSync(cut, full.subarray(0, Math.floor(full.length / 2)));
    const pieces = [piece(1), cut, piece(1)];
    const { file } = await join(pieces);
    assert.ok(file);
    const all = pieces.reduce((sum, one) => sum + pictures(one), 0);
    assert.ok(pictures(file) >= all - 1);
  });

  test('are still there when it is stopped', async () => {
    const pieces = [piece(1), piece(1)];
    const joined = await join(pieces, '.mp4', AbortSignal.abort());
    assert.equal(joined.file, null);
    assert.deepEqual(joined.pieces, pieces);
    assert.ok(pieces.every((file) => existsSync(file)));
  });
});
