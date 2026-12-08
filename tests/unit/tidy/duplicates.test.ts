import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  blockedText,
  copyKeeperOrder,
  DEFAULT_DUPLICATE_SIZE,
  dHash,
  DUPLICATE_PLACES,
  DUPLICATE_SECTIONS,
  duplicatePlaces,
  duplicateRefusal,
  duplicateSize,
  foundText,
  groupTitle,
  hashDistance,
  isPicture,
  keeperText,
  lookInside,
  PARTIAL_CHUNK,
  partialIsWhole,
  partialRanges,
  type PictureFacts,
  sameSizeSets,
  similarSets,
  spareBytes,
  splitBy,
  telling,
  tickedFirst,
} from '../../../shared/tidy/duplicates';

describe('where copies are looked for', () => {
  test('every place when none are named, each once in its own order', () => {
    assert.deepEqual(duplicatePlaces(undefined), [...DUPLICATE_PLACES]);
    assert.deepEqual(duplicatePlaces(['Pictures', 'Desktop', 'Pictures']), [
      'Desktop',
      'Pictures',
    ]);
  });

  test('anything but a list of known places is refused', () => {
    for (const bad of [
      [],
      ['Library'],
      ['../Library'],
      ['Desktop', 7],
      'Desktop',
      null,
      { 0: 'Desktop' },
    ]) {
      assert.throws(() => duplicatePlaces(bad), /can’t be looked in/);
    }
    assert.ok(!(DUPLICATE_PLACES as readonly string[]).includes('Library'));
  });

  test('the smallest size is one offered, or the default', () => {
    assert.equal(duplicateSize(10_000), 10_000);
    assert.equal(duplicateSize(10_000_000), 10_000_000);
    for (const bad of [undefined, 0, 1, '10000', -1, Number.NaN]) {
      assert.equal(duplicateSize(bad), DEFAULT_DUPLICATE_SIZE);
    }
  });

  test('packages, managed libraries and tools’ folders aren’t looked inside', () => {
    assert.equal(lookInside('Holiday', 'Pictures/Holiday'), true);
    assert.equal(
      lookInside(
        'Photos Library.photoslibrary',
        'Pictures/Photos Library.photoslibrary',
      ),
      false,
    );
    assert.equal(lookInside('Maker.app', 'Downloads/Maker.app'), false);
    assert.equal(lookInside('Talk.KEY', 'Documents/Talk.KEY'), false);
    assert.equal(
      lookInside('Proj.xcodeproj', 'Documents/Proj.xcodeproj'),
      false,
    );
    assert.equal(
      lookInside('node_modules', 'Documents/site/node_modules'),
      false,
    );
    assert.equal(lookInside('Music', 'Music/Music'), false);
    assert.equal(lookInside('TV', 'Movies/TV'), false);
    assert.equal(lookInside('Music', 'Documents/Music'), true);
  });

  test('pictures by their names; HEIC is left out', () => {
    assert.equal(isPicture('a.JPG'), true);
    assert.equal(isPicture('b.png'), true);
    assert.equal(isPicture('c.webp'), true);
    assert.equal(isPicture('d.heic'), false);
    assert.equal(isPicture('e.pdf'), false);
    assert.equal(isPicture('jpg'), false);
  });
});

describe('narrowing down to copies', () => {
  const file = (key: string, bytes: number, inode = key) => ({
    key,
    bytes,
    inode,
  });

  test('sets of the same size, the biggest first', () => {
    const sets = sameSizeSets(
      [
        file('a', 5_000),
        file('b', 9_000),
        file('c', 5_000),
        file('d', 9_000),
        file('e', 7_000),
      ],
      1_000,
    );
    assert.deepEqual(
      sets.map((set) => set.map(({ key }) => key)),
      [
        ['b', 'd'],
        ['a', 'c'],
      ],
    );
  });

  test('smaller than the smallest size, or empty, is never a copy', () => {
    assert.deepEqual(sameSizeSets([file('a', 500), file('b', 500)], 1_000), []);
    assert.deepEqual(sameSizeSets([file('a', 0), file('b', 0)], 0), []);
  });

  test('two names of one file count once', () => {
    assert.deepEqual(
      sameSizeSets([file('a', 5_000, '1:9'), file('b', 5_000, '1:9')], 1),
      [],
    );
    const sets = sameSizeSets(
      [file('a', 5_000, '1:9'), file('b', 5_000, '1:9'), file('c', 5_000)],
      1,
    );
    assert.deepEqual(
      sets.map((set) => set.map(({ key }) => key)),
      [['a', 'c']],
    );
  });

  test('a split keeps sets of two or more, and drops what couldn’t be read', () => {
    const hashes: Record<string, string | null> = {
      a: 'x',
      b: 'y',
      c: 'x',
      d: null,
      e: null,
    };
    assert.deepEqual(
      splitBy(['a', 'b', 'c', 'd', 'e'], (one) => hashes[one]),
      [['a', 'c']],
    );
  });

  test('the partial hash reads both ends, or all of a small file', () => {
    assert.deepEqual(partialRanges(10), [{ start: 0, length: 10 }]);
    assert.deepEqual(partialRanges(2 * PARTIAL_CHUNK), [
      { start: 0, length: 2 * PARTIAL_CHUNK },
    ]);
    assert.equal(partialIsWhole(2 * PARTIAL_CHUNK), true);
    assert.equal(partialIsWhole(2 * PARTIAL_CHUNK + 1), false);
    assert.deepEqual(partialRanges(1_000_000), [
      { start: 0, length: PARTIAL_CHUNK },
      { start: 1_000_000 - PARTIAL_CHUNK, length: PARTIAL_CHUNK },
    ]);
  });

  test('the copy kept is outside Downloads, then the first made', () => {
    const files = [
      { label: '~/Downloads/a.pdf', createdMs: 1 },
      { label: '~/Documents/b.pdf', createdMs: 30 },
      { label: '~/Desktop/c.pdf', createdMs: 20 },
      { label: '~/Desktop/a.pdf', createdMs: 20 },
    ];
    assert.deepEqual(
      files.sort(copyKeeperOrder).map(({ label }) => label),
      [
        '~/Desktop/a.pdf',
        '~/Desktop/c.pdf',
        '~/Documents/b.pdf',
        '~/Downloads/a.pdf',
      ],
    );
  });
});

describe('the difference hash', () => {
  test('each bit says whether a pixel is brighter than the next', () => {
    // Every row falls from left to right: every bit is set.
    const falling = Array.from({ length: 72 }, (_, at) => 100 - (at % 9));
    assert.equal(dHash(falling), 'ffffffffffffffff');
    const rising = Array.from({ length: 72 }, (_, at) => at % 9);
    assert.equal(dHash(rising), '0000000000000000');
    // Only the first pixel of the first row is brighter than its neighbour.
    const one = Array.from({ length: 72 }, (_, at) => (at === 0 ? 9 : 0));
    assert.equal(dHash(one), '8000000000000000');
  });

  test('pixels that aren’t 9 × 8 have no hash', () => {
    assert.equal(dHash(new Uint8Array(64)), null);
    assert.equal(dHash([]), null);
  });

  test('distance counts the bits that differ', () => {
    assert.equal(hashDistance('ffffffffffffffff', 'ffffffffffffffff'), 0);
    assert.equal(hashDistance('ffffffffffffffff', '0000000000000000'), 64);
    assert.equal(hashDistance('8000000000000001', '0000000000000000'), 2);
    assert.equal(hashDistance('00000000f0000000', '0000000000000000'), 4);
  });

  test('something that isn’t a hash is never close', () => {
    assert.equal(hashDistance('nothex', 'nothex'), 64);
    assert.equal(hashDistance('FFFFFFFFFFFFFFFF', 'ffffffffffffffff'), 64);
    assert.equal(hashDistance('fff', 'fff'), 64);
  });

  test('a plain picture’s hash says too little to compare', () => {
    assert.equal(telling('0000000000000000'), false);
    assert.equal(telling('ffffffffffffffff'), false);
    assert.equal(telling('0000000000000007'), false);
    assert.equal(telling('a5a5a5a5a5a5a5a5'), true);
  });
});

describe('similar pictures', () => {
  const picture = (
    key: string,
    hash: string,
    more: Partial<PictureFacts> = {},
  ): PictureFacts => ({
    key,
    hash,
    width: 100,
    height: 100,
    bytes: 1_000,
    modifiedMs: 0,
    ...more,
  });
  const keys = (sets: PictureFacts[][]) =>
    sets.map((set) => set.map(({ key }) => key));

  test('pictures close to one another are grouped, the best first', () => {
    const sets = similarSets([
      picture('small', 'a5a5a5a5a5a5a5a5', { width: 50, height: 50 }),
      picture('big', 'a5a5a5a5a5a5a5a4', { width: 400, height: 300 }),
      picture('other', '5a5a5a5a5a5a5a5a'),
    ]);
    assert.deepEqual(keys(sets), [['big', 'small']]);
  });

  test('the one kept: most pixels, then the largest file, then the newest', () => {
    const hash = 'a5a5a5a5a5a5a5a5';
    const sets = similarSets([
      picture('old', hash, { modifiedMs: 1 }),
      picture('new', hash, { modifiedMs: 9 }),
      picture('heavy', hash, { bytes: 5_000 }),
      picture('wide', hash, { width: 200 }),
    ]);
    assert.deepEqual(keys(sets), [['wide', 'heavy', 'new', 'old']]);
  });

  test('a chain of small changes is never one group', () => {
    // Each is 4 bits from the last, so the ends are 8 apart.
    const sets = similarSets(
      [
        picture('a', 'a5a5a5a5a5a5a5a5', { width: 300 }),
        picture('b', 'a5a5a5a5a5a5a5aa', { width: 200 }),
        picture('c', 'a5a5a5a5a5a5a55a', { width: 100 }),
      ],
      6,
    );
    assert.deepEqual(keys(sets), [['a', 'b']]);
  });

  test('plain pictures are never grouped, however alike', () => {
    assert.deepEqual(
      similarSets([
        picture('white', '0000000000000000'),
        picture('grey', '0000000000000000'),
      ]),
      [],
    );
  });
});

describe('what the list says', () => {
  test('copies are ticked to go at first, similar pictures never', () => {
    assert.equal(tickedFirst('same', false), true);
    assert.equal(tickedFirst('same', true), false);
    assert.equal(tickedFirst('similar', false), false);
    assert.equal(tickedFirst('similar', true), false);
  });

  test('one of each group always stays', () => {
    assert.equal(duplicateRefusal({ count: 3 }, 2), null);
    assert.equal(
      duplicateRefusal({ count: 3 }, 3),
      'Keep at least one of these',
    );
  });

  test('what keeping only the first wins back', () => {
    assert.equal(spareBytes([{ bytes: 5 }, { bytes: 3 }, { bytes: 2 }]), 5);
    assert.equal(spareBytes([]), 0);
  });

  test('headings and sentences', () => {
    assert.equal(groupTitle('same', 3), '3 Copies');
    assert.equal(groupTitle('similar', 1_200), '1,200 Similar Pictures');
    assert.equal(DUPLICATE_SECTIONS.same.title, 'Duplicate Files');
    assert.equal(DUPLICATE_SECTIONS.similar.title, 'Similar Pictures');
    assert.match(keeperText('same'), /^Suggested to keep/);
    assert.match(keeperText('similar'), /largest/);
    assert.equal(
      foundText({ groups: 0, spareBytes: 0 }, { groups: 0 }),
      'No copies or similar pictures were found.',
    );
    assert.equal(
      foundText({ groups: 12, spareBytes: 1_400_000_000 }, { groups: 1 }),
      '12 groups of copies (1.4 GB spare) and 1 group of similar pictures.',
    );
    assert.equal(
      foundText({ groups: 1, spareBytes: 2_000 }, { groups: 0 }),
      '1 group of copies (2.0 KB spare) and no similar pictures.',
    );
  });

  test('places macOS kept back are named, with where to allow them', () => {
    assert.equal(
      blockedText('Offlane', [{ place: 'Desktop', state: 'found' }]),
      null,
    );
    const text = blockedText('Offlane', [
      { place: 'Desktop', state: 'blocked' },
      { place: 'Documents', state: 'blocked' },
      { place: 'Downloads', state: 'blocked' },
      { place: 'Pictures', state: 'empty' },
    ]);
    assert.match(text ?? '', /look in Desktop, Documents and Downloads\./);
    assert.match(text ?? '', /Files & Folders/);
    assert.doesNotMatch(text ?? '', /\//);
  });
});
