// SPDX-License-Identifier: GPL-3.0-or-later
// Paths saved as a place and the rest, so that they still mean something on
// a Mac where the person has another name or the folder is somewhere else,
// and never lead out of their place.
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';

import {
  fromPlace,
  MAX_PATH,
  type PlaceRoots,
  readPlace,
  toPlace,
} from '../../../shared/folder/places';

// Made-up places: these are only text here, and nothing on the disk is
// looked at except in the last test, which makes its own temporary folder.
const ANN: PlaceRoots = { home: '/Users/ann', folder: '/Users/ann/Offlane' };
const BEN: PlaceRoots = { home: '/Users/ben', folder: '/Volumes/Work/Offlane' };

describe('saving a path', () => {
  test('inside the Offlane folder, the home folder, or a disk', () => {
    assert.equal(
      toPlace('/Users/ann/Offlane/data/film.mp4', ANN),
      'offlane:/data/film.mp4',
    );
    assert.equal(toPlace('/Users/ann/Offlane', ANN), 'offlane:/');
    assert.equal(
      toPlace('/Users/ann/Movies/film.mp4', ANN),
      'home:/Movies/film.mp4',
    );
    assert.equal(
      toPlace('/Volumes/Work/film.mp4', ANN),
      'disk:/Volumes/Work/film.mp4',
    );
  });

  test('a name that only starts like a place is not inside it', () => {
    assert.equal(toPlace('/Users/ann2/x', ANN), 'disk:/Users/ann2/x');
    assert.equal(
      toPlace('/Users/ann/Offlane Old/x', ANN),
      'home:/Offlane Old/x',
    );
  });

  test('doubled and trailing slashes are dropped', () => {
    assert.equal(toPlace('/Users//ann/Movies/', ANN), 'home:/Movies');
  });

  test('accents written either way are one name', () => {
    const roots = { home: '/Users/Zé', folder: null };
    assert.equal(toPlace('/Users/Zé/a.txt', roots), 'home:/a.txt');
  });

  test('with no folder in use, nothing is inside it', () => {
    assert.equal(
      toPlace('/Users/ann/Offlane/data/a', { ...ANN, folder: null }),
      'home:/Offlane/data/a',
    );
  });

  test('a path that is not absolute, or could leave, is not saved', () => {
    for (const bad of [
      '',
      'film.mp4',
      '~/film.mp4',
      '/Users/ann/../ben/x',
      '/Users/ann/./x',
      '/Users/ann/\0x',
      `/${'x'.repeat(MAX_PATH)}`,
    ]) {
      assert.equal(toPlace(bad, ANN), null, bad);
    }
  });
});

describe('finding a saved path on this Mac', () => {
  test('on a Mac where the person has another name', () => {
    const saved = toPlace('/Users/ann/Movies/film.mp4', ANN);
    assert.equal(fromPlace(saved, BEN), '/Users/ben/Movies/film.mp4');
  });

  test('a result in the folder, wherever the folder is now', () => {
    const saved = toPlace('/Users/ann/Offlane/data/film.mp4', ANN);
    assert.equal(fromPlace(saved, BEN), '/Volumes/Work/Offlane/data/film.mp4');
    assert.equal(fromPlace('offlane:/', BEN), '/Volumes/Work/Offlane');
    assert.equal(fromPlace(saved, { ...BEN, folder: null }), null);
  });

  test('a path on a disk is as it was', () => {
    assert.equal(
      fromPlace('disk:/Volumes/Work/film.mp4', BEN),
      '/Volumes/Work/film.mp4',
    );
    assert.equal(fromPlace('disk:/', BEN), '/');
  });

  test('a path that tries to leave its place is refused', () => {
    for (const bad of [
      'home:/../ben/secret',
      'home:/Movies/../../ben/secret',
      'offlane:/data/../../../etc/passwd',
      'offlane:/./data',
      'offlane:/data/%2e%2e/x/..',
      'disk:/Volumes/../etc',
      'home:/a\0b',
      'home:Movies',
      'home:',
      'file:/etc/passwd',
      'HOME:/x',
      ' home:/x',
      '/Users/ann/x',
      `home:/${'x'.repeat(MAX_PATH)}`,
      7,
      null,
      { place: 'home' },
    ]) {
      assert.equal(fromPlace(bad, BEN), null, String(bad));
    }
    // Taken apart, a saved path never has a part that leaves.
    for (const part of readPlace('home:/a//b/')?.parts ?? []) {
      assert.ok(part !== '' && part !== '.' && part !== '..');
    }
  });

  test('a root that is not a folder below the top of a disk finds nothing', () => {
    assert.equal(fromPlace('home:/x', { home: '/', folder: null }), null);
    assert.equal(
      fromPlace('home:/x', { home: 'Users/ben', folder: null }),
      null,
    );
    assert.equal(
      fromPlace('offlane:/x', { home: '/Users/ben', folder: '/a/../b' }),
      null,
    );
  });

  test('every path saved here comes back the same', () => {
    for (const each of [
      '/Users/ann/Offlane/data/film.mp4',
      '/Users/ann/Offlane',
      '/Users/ann/Movies/Holiday 2026/clip (1).mov',
      '/Volumes/Work/film.mp4',
      '/Users/ann/名前/ファイル.txt',
    ]) {
      assert.equal(fromPlace(toPlace(each, ANN), ANN), each);
    }
  });

  test('a result copied to a new folder opens from it', async () => {
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'places-')));
    try {
      const before = path.join(root, 'old', 'Offlane');
      const after = path.join(root, 'new', 'Offlane');
      await mkdir(path.join(before, 'data'), { recursive: true });
      await mkdir(path.join(after, 'data'), { recursive: true });
      await writeFile(path.join(before, 'data', 'film.mp4'), 'film');
      await writeFile(path.join(after, 'data', 'film.mp4'), 'film');
      const saved = toPlace(path.join(before, 'data', 'film.mp4'), {
        home: path.join(root, 'home-a'),
        folder: before,
      });
      assert.equal(saved, 'offlane:/data/film.mp4');
      const found = fromPlace(saved, {
        home: path.join(root, 'home-b'),
        folder: after,
      });
      assert.equal(found, path.join(after, 'data', 'film.mp4'));
      assert.ok((await stat(found!)).isFile());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
