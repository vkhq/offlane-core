// SPDX-License-Identifier: GPL-3.0-or-later
// What other parts keep out of the Offlane folder, decided on made-up paths
// (nothing here is read), and the core's note of which folder is in use,
// on a real temporary folder.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import {
  eraseSteps,
  inside,
  inSupport,
  leftAlone,
  reachesTheFolder,
  readFolderOnErase,
  RESETS_THAT_REACH_THE_FOLDER,
} from '../../../shared/folder/keptOut';
import { isStorageItemId } from '../../../shared/storage';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';

const ROOT = '/Users/someone/Offlane';
const folder = { root: ROOT };

describe('which paths are kept out', () => {
  test('inside compares whole names, in any case or Unicode form', () => {
    assert.ok(inside('/a/b', '/a'));
    assert.ok(inside('/a', '/a/'));
    assert.ok(inside('/A/B', '/a'));
    assert.ok(!inside('/ab', '/a'));
    assert.ok(!inside('/a', '/a/b'));
    // é written as one character and as e with a mark.
    assert.ok(inside('/café/x', '/café'));
    // A path that climbs, or isn't absolute, is taken to be inside.
    assert.ok(inside('/a/../b', '/a'));
    assert.ok(inside('a/b', '/a'));
    assert.ok(!inside('/a/b', 'a'));
  });

  test('support and all in it, never data nor what is beside the folder', () => {
    for (const file of [
      `${ROOT}/support`,
      `${ROOT}/support/`,
      `${ROOT}/support/scripts/hello.sh`,
      `${ROOT}/Support/settings.json`,
      `${ROOT}/support/history/2026/2026-12-15.locked`,
    ]) {
      assert.ok(inSupport(file, folder), file);
    }
    for (const file of [
      ROOT,
      `${ROOT}/data/clip.mp4`,
      `${ROOT}/supporting/file`,
      '/Users/someone/support/file',
      '/Users/someone',
    ]) {
      assert.ok(!inSupport(file, folder), file);
    }
    assert.ok(!inSupport(`${ROOT}/support/x`, null));
  });

  test('a folder known by two paths is kept out by both', () => {
    const linked = { root: '/Users/someone/Link', real: ROOT };
    assert.ok(inSupport('/Users/someone/Link/support/x', linked));
    assert.ok(inSupport(`${ROOT}/support/x`, linked));
  });

  test('Disk Tidy and Batch Rename leave all but data’s files alone', () => {
    for (const file of [
      ROOT,
      `${ROOT}/data`,
      `${ROOT}/support`,
      `${ROOT}/support/scripts/hello.sh`,
      `${ROOT}/README.txt`,
      `${ROOT}/something-new`,
      // What holds the folder: moving it takes the folder along.
      '/Users/someone',
      '/Users',
      '/',
    ]) {
      assert.ok(leftAlone(file, folder), file);
    }
    for (const file of [
      `${ROOT}/data/clip.mp4`,
      `${ROOT}/data/Holiday`,
      `${ROOT}/data/Holiday/a.jpg`,
      '/Users/someone/Downloads/old.zip',
      '/Users/someone/Offlane 2',
    ]) {
      assert.ok(!leftAlone(file, folder), file);
    }
    assert.ok(!leftAlone(ROOT, null));
  });
});

describe('erasing and resetting', () => {
  test('the choice is keep unless the caller says too', () => {
    assert.equal(readFolderOnErase(undefined), 'keep');
    assert.equal(readFolderOnErase(null), 'keep');
    assert.equal(readFolderOnErase('keep'), 'keep');
    assert.equal(readFolderOnErase('too'), 'too');
    for (const raw of ['TOO', 'yes', true, 1, {}, ['too'], '']) {
      assert.throws(() => readFolderOnErase(raw), /Invalid request/);
    }
  });

  test('what reaches the folder lets go of it first, and only then', () => {
    assert.deepEqual(eraseSteps(true, true, 'keep'), {
      stop: true,
      trashSupport: false,
    });
    assert.deepEqual(eraseSteps(true, true, 'too'), {
      stop: true,
      trashSupport: true,
    });
    for (const [reaches, inUse] of [
      [false, true],
      [true, false],
      [false, false],
    ]) {
      assert.deepEqual(eraseSteps(reaches, inUse, 'too'), {
        stop: false,
        trashSupport: false,
      });
    }
  });

  test('the resets that reach the folder are things Storage clears', () => {
    for (const id of RESETS_THAT_REACH_THE_FOLDER) {
      assert.ok(isStorageItemId(id), id);
      assert.ok(reachesTheFolder(id), id);
    }
    for (const id of ['toolkits', 'lookups', 'web-cache', 'saved-files']) {
      assert.ok(!reachesTheFolder(id), id);
    }
  });
});

describe('the folder in use', () => {
  // The temporary folder is reached through a link on macOS.
  const temp = realpathSync(mkdtempSync(path.join(tmpdir(), 'kept-out-')));
  after(() => rmSync(temp, { recursive: true, force: true }));

  test('keeps out nothing until it is told where the folder is', async () => {
    const inUse = new OfflaneFolderInUse();
    const root = path.join(temp, 'none', 'Offlane');
    assert.equal(inUse.now(), null);
    assert.equal(inUse.inSupport(path.join(root, 'support')), false);
    assert.equal(inUse.leftAlone(root), false);
    await inUse.stopUsing();
    await assert.rejects(inUse.use('relative', async () => {}));
  });

  test('keeps out the folder as written and where it really is', async () => {
    const root = path.join(temp, 'real', 'Offlane');
    const support = path.join(root, 'support');
    mkdirSync(path.join(support, 'scripts'), { recursive: true });
    mkdirSync(path.join(root, 'data'), { recursive: true });
    const link = path.join(temp, 'link-to-offlane');
    symlinkSync(root, link);
    const elsewhere = path.join(temp, 'elsewhere');
    symlinkSync(path.join(support, 'scripts'), elsewhere);

    const inUse = new OfflaneFolderInUse();
    await inUse.use(link, async () => {});
    assert.deepEqual(inUse.now(), { root: link, real: root });
    assert.ok(inUse.inSupport(path.join(link, 'support', 'x')));
    assert.ok(inUse.inSupport(path.join(support, 'scripts')));
    // A link elsewhere that leads into it.
    assert.ok(inUse.inSupport(elsewhere));
    assert.ok(inUse.leftAlone(elsewhere));
    assert.ok(!inUse.inSupport(path.join(root, 'data')));
    assert.ok(inUse.leftAlone(path.join(root, 'data')));
    assert.ok(!inUse.leftAlone(path.join(root, 'data', 'clip.mp4')));
  });

  test('is forgotten only once its owner has stopped', async () => {
    const root = path.join(temp, 'stop', 'Offlane');
    const inUse = new OfflaneFolderInUse();
    let seenWhileStopping: unknown = 'not asked';
    await inUse.use(root, async () => {
      seenWhileStopping = inUse.now();
    });
    await inUse.stopUsing();
    assert.deepEqual(seenWhileStopping, { root });
    assert.equal(inUse.now(), null);
    assert.ok(!inUse.inSupport(path.join(root, 'support')));
  });

  test('stays in use when its owner couldn’t stop', async () => {
    const root = path.join(temp, 'stuck', 'Offlane');
    const inUse = new OfflaneFolderInUse();
    await inUse.use(root, () => Promise.reject(new Error('disk gone')));
    await assert.rejects(inUse.stopUsing(), /disk gone/);
    assert.deepEqual(inUse.now(), { root });
    assert.ok(inUse.inSupport(path.join(root, 'support', 'x')));
  });

  test('a folder let go of while it was being found is not taken back', async () => {
    const first = path.join(temp, 'first', 'Offlane');
    const inUse = new OfflaneFolderInUse();
    await inUse.use(first, async () => {});
    const using = inUse.use(
      path.join(temp, 'second', 'Offlane'),
      async () => {},
    );
    await inUse.stopUsing();
    await using;
    assert.equal(inUse.now(), null);
  });

  test('let go of while it is still being found, its owner is stopped', async () => {
    const root = path.join(temp, 'early', 'Offlane');
    const inUse = new OfflaneFolderInUse();
    let stopped = false;
    const using = inUse.use(root, async () => {
      stopped = true;
    });
    await inUse.stopUsing();
    await using;
    assert.ok(stopped);
    assert.equal(inUse.now(), null);
  });
});
