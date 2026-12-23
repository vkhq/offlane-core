// SPDX-License-Identifier: GPL-3.0-or-later
// Putting a file in a new place, on real temporary folders: a file that is
// at the target already is a person's own, and stays whatever fails and
// whenever it came. Shared by folder rules, which move files, and recipes,
// which save results.
import assert from 'node:assert/strict';
import {
  chmodSync,
  constants,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { copyFile, link } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import { isUnfinished } from '../../shared/rules/check';
import { type PlacingDisk, placeNew } from '../../src/files';
import { placeFile } from '../../src/recipes/runner';
import { moveNew } from '../../src/rules/watcher';

const folders: string[] = [];
afterEach(() => {
  for (const dir of folders.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

const newFolder = (parent = tmpdir()) => {
  const dir = realpathSync(mkdtempSync(path.join(parent, 'offlane-place-')));
  folders.push(dir);
  return dir;
};

/** A folder with "from.txt" in it, and where that is to go. */
function setUp() {
  const dir = newFolder();
  const from = path.join(dir, 'from.txt');
  const to = path.join(dir, 'to.txt');
  writeFileSync(from, 'new');
  return { dir, from, to };
}

const failure = (code: string) => Object.assign(new Error(code), { code });

const exclusively: PlacingDisk['copyFile'] = (from, to) =>
  copyFile(from, to, constants.COPYFILE_EXCL);

/** Two disks: no link can be made from one to the other. */
const apart = (copy = exclusively): PlacingDisk => ({
  link: (from, to) =>
    path.basename(from) === 'from.txt'
      ? Promise.reject(failure('EXDEV'))
      : link(from, to),
  copyFile: copy,
});

/** A second disk that has no hard links at all. */
const noLinks = (copy = exclusively): PlacingDisk => ({
  link: () => Promise.reject(failure('ENOTSUP')),
  copyFile: copy,
});

const read = (file: string) => readFileSync(file, 'utf8');

for (const [name, move] of [
  ['a folder rule', moveNew],
  ['a recipe', placeFile],
] as const) {
  describe(`the move of ${name}`, () => {
    test('moves a file on one disk, keeping it the same file', async () => {
      const { dir, from, to } = setUp();
      const { ino } = statSync(from);
      await move(from, to);
      assert.deepEqual(readdirSync(dir), ['to.txt']);
      assert.equal(read(to), 'new');
      assert.equal(statSync(to).ino, ino);
    });

    test('leaves both files where the target is taken', async () => {
      const { from, to } = setUp();
      writeFileSync(to, 'theirs');
      await assert.rejects(move(from, to), { code: 'EEXIST' });
      assert.equal(read(to), 'theirs');
      assert.equal(read(from), 'new');
    });

    test('leaves the file at the target where the source has gone', async () => {
      const { dir, from, to } = setUp();
      rmSync(from);
      writeFileSync(to, 'theirs');
      await assert.rejects(move(from, to));
      assert.deepEqual(readdirSync(dir), ['to.txt']);
      assert.equal(read(to), 'theirs');
    });

    test('makes nothing where the source has gone', async () => {
      const { dir, from, to } = setUp();
      rmSync(from);
      await assert.rejects(move(from, to), { code: 'ENOENT' });
      assert.deepEqual(readdirSync(dir), []);
    });
  });
}

for (const [name, across] of [
  ['another disk', apart],
  ['another disk that has no links', noLinks],
] as const) {
  describe(`a move to ${name}`, () => {
    test('keeps the permissions, then lets the old go', async () => {
      for (const mode of [0o644, 0o600, 0o444, 0o755]) {
        const { dir, from, to } = setUp();
        chmodSync(from, mode);
        await moveNew(from, to, across());
        assert.deepEqual(readdirSync(dir), ['to.txt']);
        assert.equal(read(to), 'new');
        assert.equal(statSync(to).mode & 0o777, mode);
      }
    });

    test('leaves the file at the target where it is taken', async () => {
      const { dir, from, to } = setUp();
      writeFileSync(to, 'theirs');
      await assert.rejects(moveNew(from, to, across()), { code: 'EEXIST' });
      assert.deepEqual(readdirSync(dir).sort(), ['from.txt', 'to.txt']);
      assert.equal(read(to), 'theirs');
      assert.equal(read(from), 'new');
    });

    test('never writes through a link at the target', async () => {
      const { dir, from, to } = setUp();
      const kept = path.join(dir, 'kept.txt');
      writeFileSync(kept, 'theirs');
      symlinkSync(kept, to);
      await assert.rejects(moveNew(from, to, across()), { code: 'EEXIST' });
      assert.equal(read(kept), 'theirs');
      assert.ok(lstatSync(to).isSymbolicLink());
    });

    test('leaves the file at the target where the source can’t be read', async () => {
      const { dir, from, to } = setUp();
      writeFileSync(to, 'theirs');
      chmodSync(from, 0);
      // Root reads anything, so it is refused by hand.
      const refused = across(() => Promise.reject(failure('EACCES')));
      await assert.rejects(moveNew(from, to, refused));
      assert.deepEqual(readdirSync(dir).sort(), ['from.txt', 'to.txt']);
      assert.equal(read(to), 'theirs');
    });

    test('makes nothing where the source can’t be read', async () => {
      const { dir, from, to } = setUp();
      const refused = across(() => Promise.reject(failure('EACCES')));
      await assert.rejects(moveNew(from, to, refused), { code: 'EACCES' });
      assert.deepEqual(readdirSync(dir), ['from.txt']);
    });

    test('copies nothing where the target is taken already', async () => {
      const { from, to } = setUp();
      writeFileSync(to, 'theirs');
      const never = across(() => assert.fail('It was copied'));
      await assert.rejects(moveNew(from, to, never), { code: 'EEXIST' });
    });

    test('leaves nothing of a copy cut short, and keeps the source', async () => {
      const { dir, from, to } = setUp();
      const full = across(async (_, target) => {
        writeFileSync(target, 'ne');
        throw failure('ENOSPC');
      });
      await assert.rejects(moveNew(from, to, full), { code: 'ENOSPC' });
      assert.deepEqual(readdirSync(dir), ['from.txt']);
      assert.equal(read(from), 'new');
    });

    test('leaves a file put at the target while it copies', async () => {
      for (const fails of [false, true]) {
        const { dir, from, to } = setUp();
        const slow = across(async (source, target) => {
          await exclusively(source, target);
          writeFileSync(to, 'theirs');
          if (fails) throw failure('EIO');
        });
        await assert.rejects(moveNew(from, to, slow), {
          code: fails ? 'EIO' : 'EEXIST',
        });
        assert.deepEqual(readdirSync(dir).sort(), ['from.txt', 'to.txt']);
        assert.equal(read(to), 'theirs');
        assert.equal(read(from), 'new');
      }
    });

    test('keeps the source where its copy is taken away', async () => {
      const { dir, from, to } = setUp();
      const taken = across(async (source, target) => {
        await exclusively(source, target);
        rmSync(target);
      });
      await assert.rejects(moveNew(from, to, taken), { code: 'ENOENT' });
      assert.deepEqual(readdirSync(dir), ['from.txt']);
      assert.equal(read(from), 'new');
    });

    test('copies under a hidden name no folder rule takes', async () => {
      const { dir, from, to } = setUp();
      let name = '';
      const watched = across(async (source, target) => {
        name = path.relative(dir, target);
        await exclusively(source, target);
      });
      await moveNew(from, to, watched);
      assert.match(name, /^\.[^/]+$/);
      assert.ok(isUnfinished(name));
    });
  });
}

test('a move works between two real disks, where there are two', async (t) => {
  const { from } = setUp();
  let other: string;
  try {
    other = newFolder('/dev/shm');
  } catch {
    return t.skip('No second disk');
  }
  if (statSync(other).dev === statSync(from).dev) {
    return t.skip('No second disk');
  }
  const to = path.join(other, 'to.txt');
  await moveNew(from, to);
  assert.deepEqual(readdirSync(other), ['to.txt']);
  assert.equal(read(to), 'new');
  assert.throws(() => statSync(from), { code: 'ENOENT' });

  writeFileSync(from, 'newer');
  await assert.rejects(moveNew(from, to), { code: 'EEXIST' });
  assert.deepEqual(readdirSync(other), ['to.txt']);
  assert.equal(read(to), 'new');
  assert.equal(read(from), 'newer');
});

test('a file put in a second place stays in its first', async () => {
  for (const disk of [undefined, apart(), noLinks()]) {
    const { from, to } = setUp();
    await placeNew(from, to, disk);
    assert.equal(read(from), 'new');
    assert.equal(read(to), 'new');
  }
});
