import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import { hashDistance, telling } from '../../../shared/tidy/duplicates';
import {
  type DuplicateFinderDeps,
  DuplicateFinder,
} from '../../../src/tidy/duplicates';
import { hashPicture, type PictureHash } from '../../../src/tidy/pictureHash';
import { dngLike } from '../../fixtures/tiff';

// The temporary folder is reached through a link on macOS: resolved, so
// paths compare as the finder sees them.
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), 'dups-')));
after(() => rmSync(ROOT, { recursive: true, force: true }));

let homes = 0;

/** Contents that differ by their seed, as many bytes as asked. */
function contents(seed: number, bytes: number): Buffer {
  const buffer = Buffer.alloc(bytes);
  for (let at = 0; at < bytes; at += 1) buffer[at] = (at * 31 + seed * 7) % 251;
  return buffer;
}

function put(file: string, data: Buffer) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
}

const BIG = 300_000;

/** A home folder with copies in several places, and what looks like a copy
 *  but isn't. */
function fixture() {
  const home = path.join(ROOT, `home-${(homes += 1)}`);
  const outside = path.join(ROOT, `outside-${homes}`);
  const at = (...parts: string[]) => path.join(home, ...parts);
  const same = contents(1, BIG);
  put(at('Documents/report.bin'), same);
  put(at('Downloads/report.bin'), same);
  put(at('Desktop/old/report copy.bin'), same);
  // The same size, but other contents throughout.
  put(at('Documents/other.bin'), contents(2, BIG));
  // The same two ends, but a different middle: only the full hash tells.
  const middle = Buffer.from(same);
  middle[BIG / 2] ^= 0xff;
  put(at('Documents/middle.bin'), middle);
  // The same start and middle, but a different end.
  const end = Buffer.from(same);
  end[BIG - 1] ^= 0xff;
  put(at('Documents/end.bin'), end);
  // Small copies, only found when the smallest size allows.
  put(at('Documents/small-a.txt'), contents(3, 20_000));
  put(at('Music/small-b.txt'), contents(3, 20_000));
  // Copies inside places never looked in.
  put(at('Pictures/Photos Library.photoslibrary/originals/report.bin'), same);
  put(at('Documents/site/node_modules/pkg/report.bin'), same);
  put(at('Music/Music/Media/report.bin'), same);
  put(at('Documents/.hidden/report.bin'), same);
  put(at('Library/Caches/report.bin'), same);
  // A link to a copy is never a copy.
  symlinkSync(at('Documents/report.bin'), at('Desktop/report-link.bin'));
  // A copy outside the home folder, and a place that is a link to it.
  put(path.join(outside, 'report.bin'), same);
  symlinkSync(outside, at('Movies'));
  return { home, at, outside };
}

/** Old enough that every file's time is told apart from the next. */
function age(file: string, seconds: number) {
  utimesSync(file, seconds, seconds);
}

function makeFinder(home: string, patch: Partial<DuplicateFinderDeps> = {}) {
  const trashed: string[] = [];
  const deps: DuplicateFinderDeps = {
    home,
    appName: 'Offlane',
    trash: async (file) => {
      trashed.push(file);
      rmSync(file, { force: true });
    },
    hashPicture: async () => null,
    now: () => 1_000,
    ...patch,
  };
  return { finder: new DuplicateFinder(deps), trashed };
}

/** Every group of a kind, all pages read. */
function everything(finder: DuplicateFinder, kind?: 'same' | 'similar') {
  const all = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = finder.groups({ kind, offset, limit: 1 });
    all.push(...page.groups);
    offset = page.next;
  }
  return all;
}

const labels = (group: { files: { label: string }[] }) =>
  group.files.map(({ label }) => label);

describe('finding copies', () => {
  test('exact copies, found wherever they are in the places looked in', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    const report = await finder.scan({ smallest: 100_000 });
    const groups = everything(finder, 'same');
    assert.equal(groups.length, 1);
    assert.deepEqual(labels(groups[0]).sort(), [
      '~/Desktop/old/report copy.bin',
      '~/Documents/report.bin',
      '~/Downloads/report.bin',
    ]);
    assert.equal(groups[0].count, 3);
    assert.equal(groups[0].bytes, 3 * BIG);
    assert.equal(groups[0].spareBytes, 2 * BIG);
    assert.equal(groups[0].title, '3 Copies');
    assert.deepEqual(report.same, {
      groups: 1,
      files: 3,
      spareBytes: 2 * BIG,
    });
    assert.equal(report.whole, true);
    assert.equal(report.blocked, null);
  });

  test('the same size and the same ends are not enough', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    await finder.scan();
    const all = everything(finder).flatMap(labels);
    for (const label of [
      '~/Documents/other.bin',
      '~/Documents/middle.bin',
      '~/Documents/end.bin',
    ]) {
      assert.ok(!all.includes(label), label);
    }
  });

  test('never inside packages, managed libraries, tools’ folders, hidden folders or Library', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    await finder.scan();
    const all = everything(finder).flatMap(labels);
    assert.ok(!all.some((label) => label.includes('photoslibrary')));
    assert.ok(!all.some((label) => label.includes('node_modules')));
    assert.ok(!all.some((label) => label.startsWith('~/Music/Music/')));
    assert.ok(!all.some((label) => label.includes('.hidden')));
    assert.ok(!all.some((label) => label.startsWith('~/Library')));
  });

  test('links aren’t followed, and a place linked outside isn’t read', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    const report = await finder.scan();
    const all = everything(finder).flatMap(labels);
    assert.ok(!all.includes('~/Desktop/report-link.bin'));
    assert.ok(!all.some((label) => label.startsWith('~/Movies')));
    assert.equal(
      report.places.find(({ place }) => place === 'Movies')?.state,
      'empty',
    );
  });

  test('two names of one file are one file', async () => {
    const { home, at } = fixture();
    linkSync(at('Documents/other.bin'), at('Desktop/other-again.bin'));
    const { finder } = makeFinder(home);
    await finder.scan();
    const all = everything(finder).flatMap(labels);
    assert.ok(!all.includes('~/Desktop/other-again.bin'));
    assert.ok(!all.includes('~/Documents/other.bin'));
  });

  test('small copies only when the smallest size allows', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    assert.equal((await finder.scan()).smallest, 1_000_000);
    // The default is 1 MB, and the copies above are smaller.
    assert.equal(everything(finder).length, 0);
    await finder.scan({ smallest: 100_000 });
    assert.equal(everything(finder).length, 1);
    await finder.scan({ smallest: 10_000 });
    const groups = everything(finder);
    assert.equal(groups.length, 2);
    assert.deepEqual(labels(groups[1]), [
      '~/Documents/small-a.txt',
      '~/Music/small-b.txt',
    ]);
    // A size not offered is the default.
    assert.equal((await finder.scan({ smallest: 1 })).smallest, 1_000_000);
  });

  test('only the places asked for, and none but those offered', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    await finder.scan({ places: ['Documents', 'Desktop'], smallest: 100_000 });
    assert.deepEqual(labels(everything(finder)[0]).sort(), [
      '~/Desktop/old/report copy.bin',
      '~/Documents/report.bin',
    ]);
    await assert.rejects(
      finder.scan({ places: ['Library'] }),
      /can’t be looked in/,
    );
    await assert.rejects(finder.scan({ places: [] }), /can’t be looked in/);
    await assert.rejects(
      finder.scan({ places: '../../etc' }),
      /can’t be looked in/,
    );
  });

  test('the copy suggested to keep: outside Downloads, the first made', async () => {
    const { home, at } = fixture();
    const { finder } = makeFinder(home);
    await finder.scan({ smallest: 100_000 });
    const [group] = everything(finder, 'same');
    assert.equal(group.files[0].keep, true);
    assert.notEqual(group.files[0].label, '~/Downloads/report.bin');
    assert.equal(group.files.at(-1)?.label, '~/Downloads/report.bin');
    assert.deepEqual(
      group.files.map(({ ticked }) => ticked),
      [false, true, true],
    );
    assert.ok(group.files.slice(1).every(({ keep }) => !keep));
    // Nothing of where it is leaves the core but its label.
    assert.ok(
      group.files.every(
        (file) => !JSON.stringify(file).includes(home) && !('path' in file),
      ),
    );
    assert.ok(existsSync(at('Downloads/report.bin')));
  });

  test('a page is refused when it is asked for wrongly', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    assert.throws(() => finder.groups(), /Nothing has been looked at/);
    await finder.scan({ smallest: 10_000 });
    assert.throws(() => finder.groups({ kind: 'trash' }), /no such section/);
    assert.throws(() => finder.groups({ offset: -1 }), /isn’t there/);
    assert.throws(() => finder.groups({ offset: '1' }), /isn’t there/);
    assert.throws(() => finder.groups({ limit: 0 }), /too long/);
    assert.throws(() => finder.groups({ limit: 21 }), /too long/);
    const first = finder.groups({ limit: 1 });
    assert.equal(first.total, 2);
    assert.equal(first.next, 1);
    assert.equal(finder.groups({ offset: 1, limit: 1 }).next, null);
    // The most space won back comes first.
    assert.ok(
      first.groups[0].spareBytes >=
        finder.groups({ offset: 1 }).groups[0].spareBytes,
    );
  });

  test('one scan at a time', async () => {
    const { home } = fixture();
    const { finder } = makeFinder(home);
    const one = finder.scan();
    const two = finder.scan({ smallest: 10_000 });
    assert.equal(one, two);
    await one;
    assert.equal(finder.report()?.smallest, 1_000_000);
  });

  test('a home folder that isn’t one finds nothing', async () => {
    const { finder } = makeFinder('relative/home');
    const report = await finder.scan({ smallest: 10_000 });
    assert.equal(report.same.groups, 0);
    assert.ok(report.places.every(({ state }) => state === 'empty'));
    const { finder: root } = makeFinder('/');
    assert.equal((await root.scan()).same.groups, 0);
  });

  test(
    'a place macOS won’t let be read is said, with where to allow it',
    { skip: process.getuid?.() === 0 },
    async () => {
      const { home, at } = fixture();
      chmodSync(at('Documents'), 0o000);
      try {
        const { finder } = makeFinder(home);
        const report = await finder.scan({ smallest: 100_000 });
        assert.equal(
          report.places.find(({ place }) => place === 'Documents')?.state,
          'blocked',
        );
        assert.match(report.blocked ?? '', /look in Documents\./);
        assert.doesNotMatch(report.blocked ?? '', new RegExp(ROOT));
      } finally {
        chmodSync(at('Documents'), 0o700);
      }
    },
  );
});

describe('moving copies to the Trash', () => {
  async function scanned() {
    const made = fixture();
    // Each copy last changed long ago, so a change now is told apart.
    age(made.at('Documents/report.bin'), 1_000);
    age(made.at('Desktop/old/report copy.bin'), 2_000);
    age(made.at('Downloads/report.bin'), 500);
    const tidy = makeFinder(made.home);
    await tidy.finder.scan({ smallest: 100_000 });
    const [group] = everything(tidy.finder, 'same');
    return { ...made, ...tidy, group };
  }

  test('the copies ticked go, and the one kept stays', async () => {
    const { finder, trashed, group, at } = await scanned();
    const ticked = group.files.filter(({ ticked }) => ticked);
    const moved = await finder.moveToTrash(ticked.map(({ id }) => id));
    assert.equal(moved.moved, 2);
    assert.equal(moved.left, 0);
    assert.equal(moved.bytes, 2 * BIG);
    assert.match(moved.text, /2 items .* were moved to the Trash/);
    assert.deepEqual(
      trashed,
      ticked.map(({ label }) => at(label.slice(2))),
    );
    assert.ok(existsSync(at(group.files[0].label.slice(2))));
    // A group of one isn't a group.
    assert.equal(everything(finder).length, 0);
    assert.equal(finder.report()?.same.groups, 0);
  });

  test('every copy of a group asked for: none goes', async () => {
    const { finder, trashed, group } = await scanned();
    const moved = await finder.moveToTrash(group.files.map(({ id }) => id));
    assert.equal(moved.moved, 0);
    assert.equal(moved.left, 3);
    assert.deepEqual(trashed, []);
    assert.equal(everything(finder)[0].count, 3);
  });

  test('the one kept may go, if another stays', async () => {
    const { finder, trashed, group, at } = await scanned();
    const moved = await finder.moveToTrash([group.files[0].id]);
    assert.equal(moved.moved, 1);
    assert.deepEqual(trashed, [at(group.files[0].label.slice(2))]);
    // The next is suggested to keep now.
    const [left] = everything(finder);
    assert.equal(left.count, 2);
    assert.equal(left.files[0].label, group.files[1].label);
    assert.equal(left.files[0].keep, true);
  });

  test('a copy changed since the scan stays', async () => {
    const { finder, trashed, group, at } = await scanned();
    const downloads = group.files.find(
      ({ label }) => label === '~/Downloads/report.bin',
    );
    assert.ok(downloads);
    writeFileSync(at('Downloads/report.bin'), contents(9, BIG));
    const moved = await finder.moveToTrash([downloads.id]);
    assert.equal(moved.moved, 0);
    assert.equal(moved.left, 1);
    assert.deepEqual(trashed, []);
  });

  test('nothing goes whose copy that stays has changed or gone', async () => {
    const { finder, trashed, group, at } = await scanned();
    // Two of three asked for; the third, which would stay, is gone.
    const [keep, ...rest] = group.files;
    rmSync(at(keep.label.slice(2)));
    const moved = await finder.moveToTrash(rest.map(({ id }) => id));
    // The first of the two would leave only the second, which is about to
    // go, so it stays; the second then finds the first still there.
    assert.equal(moved.moved, 1);
    assert.equal(moved.left, 1);
    assert.equal(trashed.length, 1);
    assert.deepEqual(
      rest.map(({ label }) => existsSync(at(label.slice(2)))),
      [true, false],
    );
  });

  test('a copy whose folder became a link elsewhere stays', async () => {
    const { finder, trashed, group, at, outside } = await scanned();
    const desktop = group.files.find(({ label }) =>
      label.startsWith('~/Desktop/'),
    );
    assert.ok(desktop);
    rmSync(at('Desktop/old'), { recursive: true });
    mkdirSync(path.join(outside, 'old'));
    put(path.join(outside, 'old', 'report copy.bin'), contents(1, BIG));
    symlinkSync(path.join(outside, 'old'), at('Desktop/old'));
    const moved = await finder.moveToTrash([desktop.id]);
    assert.equal(moved.moved, 0);
    assert.deepEqual(trashed, []);
    assert.ok(existsSync(path.join(outside, 'old', 'report copy.bin')));
  });

  test('ids from nowhere stay, and what isn’t a list of ids is refused', async () => {
    const { finder, trashed } = await scanned();
    const moved = await finder.moveToTrash(['9-9', '../../etc/passwd']);
    assert.equal(moved.moved, 0);
    assert.equal(moved.left, 2);
    assert.deepEqual(trashed, []);
    for (const bad of [
      '1-1',
      [1],
      null,
      [{}],
      Array.from({ length: 10_001 }, () => 'x'),
    ]) {
      await assert.rejects(finder.moveToTrash(bad), /can’t be moved/);
    }
    const { finder: fresh } = makeFinder(ROOT);
    await assert.rejects(fresh.moveToTrash([]), /Nothing has been looked at/);
  });

  test('an id from an earlier scan stays', async () => {
    const { finder, trashed, group } = await scanned();
    await finder.scan({ smallest: 100_000 });
    const moved = await finder.moveToTrash([group.files[1].id]);
    assert.equal(moved.moved, 0);
    assert.deepEqual(trashed, []);
  });

  test('when the Trash refuses, the copy stays listed', async () => {
    const made = fixture();
    const { finder } = makeFinder(made.home, {
      trash: async () => {
        throw new Error('no');
      },
    });
    await finder.scan({ smallest: 100_000 });
    const [group] = everything(finder);
    const moved = await finder.moveToTrash([group.files[1].id]);
    assert.equal(moved.moved, 0);
    assert.equal(moved.left, 1);
    assert.equal(everything(finder)[0].count, 3);
  });
});

describe('similar pictures', () => {
  /** A home folder of pictures whose hashes are made up by name. */
  function pictures() {
    const home = path.join(ROOT, `home-${(homes += 1)}`);
    const at = (...parts: string[]) => path.join(home, ...parts);
    put(at('Pictures/beach.jpg'), contents(10, 50_000));
    put(at('Pictures/beach-small.jpg'), contents(11, 30_000));
    put(at('Desktop/beach-edit.png'), contents(12, 40_000));
    put(at('Pictures/forest.jpg'), contents(13, 50_000));
    put(at('Pictures/tiny.png'), contents(14, 5_000));
    put(at('Pictures/broken.jpg'), contents(15, 50_000));
    put(at('Pictures/notes.txt'), contents(16, 50_000));
    // An exact copy of the beach.
    put(at('Downloads/beach.jpg'), contents(10, 50_000));
    const looks: Record<string, PictureHash> = {
      'beach.jpg': { hash: 'a5a5a5a5a5a5a5a5', width: 4000, height: 3000 },
      'beach-small.jpg': { hash: 'a5a5a5a5a5a5a5a4', width: 400, height: 300 },
      'beach-edit.png': { hash: 'a5a5a5a5a5a5a5a7', width: 4000, height: 3000 },
      'forest.jpg': { hash: '5a5a5a5a5a5a5a5a', width: 4000, height: 3000 },
      'tiny.png': { hash: 'a5a5a5a5a5a5a5a5', width: 40, height: 30 },
    };
    const asked: string[] = [];
    const hashPictureFake = async (file: string) => {
      asked.push(path.relative(home, file));
      if (file.endsWith('broken.jpg')) throw new Error('bad picture');
      return looks[path.basename(file)] ?? null;
    };
    return { home, at, asked, hashPicture: hashPictureFake };
  }

  test('pictures that look alike are grouped, the largest kept', async () => {
    const { home, hashPicture: fake, asked } = pictures();
    const { finder } = makeFinder(home, { hashPicture: fake });
    const report = await finder.scan({ smallest: 10_000 });
    const [alike] = everything(finder, 'similar');
    assert.equal(report.similar.groups, 1);
    assert.equal(alike.title, '3 Similar Pictures');
    assert.equal(alike.files[0].keep, true);
    assert.deepEqual(
      alike.files.map(({ label }) => label),
      [
        '~/Pictures/beach.jpg',
        '~/Desktop/beach-edit.png',
        '~/Pictures/beach-small.jpg',
      ],
    );
    assert.equal(alike.files[0].width, 4000);
    assert.equal(alike.files[0].height, 3000);
    // None is ticked at first: they may differ.
    assert.ok(alike.files.every(({ ticked }) => !ticked));
    // Small pictures and what isn't a picture are never looked at; the
    // copy that isn't kept isn't looked at twice.
    assert.ok(!asked.includes('Pictures/tiny.png'));
    assert.ok(!asked.includes('Pictures/notes.txt'));
    assert.ok(!asked.includes('Downloads/beach.jpg'));
    // The exact copy is still found as one.
    const [copies] = everything(finder, 'same');
    assert.deepEqual(labels(copies), [
      '~/Pictures/beach.jpg',
      '~/Downloads/beach.jpg',
    ]);
  });

  test('pictures can be left out of the scan', async () => {
    const { home, hashPicture: fake, asked } = pictures();
    const { finder } = makeFinder(home, { hashPicture: fake });
    const report = await finder.scan({ smallest: 10_000, pictures: false });
    assert.equal(report.pictures, false);
    assert.equal(report.similar.groups, 0);
    assert.deepEqual(asked, []);
  });

  test('every similar picture asked for: none goes', async () => {
    const { home, hashPicture: fake } = pictures();
    const { finder, trashed } = makeFinder(home, { hashPicture: fake });
    await finder.scan({ smallest: 10_000 });
    const [alike] = everything(finder, 'similar');
    const all = await finder.moveToTrash(alike.files.map(({ id }) => id));
    assert.equal(all.moved, 0);
    assert.deepEqual(trashed, []);
    const some = await finder.moveToTrash([alike.files[2].id]);
    assert.equal(some.moved, 1);
    assert.equal(everything(finder, 'similar')[0].count, 2);
  });

  test('a file in two groups goes from both', async () => {
    const { home, hashPicture: fake, at } = pictures();
    const { finder, trashed } = makeFinder(home, { hashPicture: fake });
    await finder.scan({ smallest: 10_000 });
    // The beach is the copy kept and the picture kept: moving it from the
    // copies leaves its copy, and the other two similar pictures.
    const [copies] = everything(finder, 'same');
    const moved = await finder.moveToTrash([copies.files[0].id]);
    assert.equal(moved.moved, 1);
    assert.deepEqual(trashed, [at('Pictures/beach.jpg')]);
    assert.equal(everything(finder, 'same').length, 0);
    const [alike] = everything(finder, 'similar');
    assert.deepEqual(labels(alike), [
      '~/Desktop/beach-edit.png',
      '~/Pictures/beach-small.jpg',
    ]);
  });
});

describe('the picture hash', () => {
  /** A picture of soft shapes, the same at any size. */
  async function scene(width: number, height: number, flip = false) {
    const pixels = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const u = (flip ? width - 1 - x : x) / width;
        const v = y / height;
        const at = (y * width + x) * 3;
        pixels[at] = Math.round(127 + 120 * Math.sin(u * 9 + v * 3));
        pixels[at + 1] = Math.round(127 + 120 * Math.cos(v * 7 - u * 2));
        pixels[at + 2] = Math.round(127 + 120 * Math.sin((u + v) * 5));
      }
    }
    return sharp(pixels, { raw: { width, height, channels: 3 } });
  }

  test('resized, saved again or brightened looks alike; another doesn’t', async () => {
    const dir = path.join(ROOT, 'pictures');
    mkdirSync(dir, { recursive: true });
    const file = (name: string) => path.join(dir, name);
    await (await scene(640, 480)).png().toFile(file('original.png'));
    await (
      await scene(160, 120)
    )
      .jpeg({ quality: 60 })
      .toFile(file('small.jpg'));
    await (
      await scene(640, 480)
    )
      .modulate({ brightness: 1.1 })
      .webp()
      .toFile(file('bright.webp'));
    await (await scene(640, 480, true)).png().toFile(file('flipped.png'));
    await sharp({
      create: { width: 300, height: 200, channels: 4, background: '#ffffff80' },
    })
      .png()
      .toFile(file('plain.png'));
    writeFileSync(file('broken.jpg'), Buffer.from('not a picture'));

    const original = await hashPicture(file('original.png'));
    const small = await hashPicture(file('small.jpg'));
    const bright = await hashPicture(file('bright.webp'));
    const flipped = await hashPicture(file('flipped.png'));
    const plain = await hashPicture(file('plain.png'));
    assert.ok(original && small && bright && flipped && plain);
    assert.deepEqual(
      { width: original.width, height: original.height },
      { width: 640, height: 480 },
    );
    assert.equal(small.width, 160);
    assert.ok(telling(original.hash));
    assert.ok(hashDistance(original.hash, small.hash) <= 6);
    assert.ok(hashDistance(original.hash, bright.hash) <= 6);
    assert.ok(hashDistance(original.hash, flipped.hash) > 12);
    assert.equal(telling(plain.hash), false);
    assert.equal(await hashPicture(file('broken.jpg')), null);
    assert.equal(await hashPicture(file('missing.png')), null);
    // A DNG named as a TIFF would be read by sharp as its small preview:
    // it is a camera RAW file, and isn't hashed at all.
    writeFileSync(
      file('phone.tif'),
      dngLike({ preview: { width: 160, height: 120 } }),
    );
    assert.equal(await hashPicture(file('phone.tif')), null);
  });

  test('a picture turned by its camera is measured the way it is seen', async () => {
    const dir = path.join(ROOT, 'turned');
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'turned.jpg');
    await (
      await scene(300, 200)
    )
      .jpeg()
      .withMetadata({ orientation: 6 })
      .toFile(file);
    const turned = await hashPicture(file);
    assert.deepEqual(
      { width: turned?.width, height: turned?.height },
      { width: 200, height: 300 },
    );
  });
});
