import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { renameInfo } from '../../main/tools/renameInfo';

describe('what Batch Rename’s list is told of its files', () => {
  let dir: string;
  let other: string;

  before(async () => {
    // Reached through a link on macOS: the real path, so names match.
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'rename-info-')));
    other = path.join(dir, 'Other Folder');
    await mkdir(other);
    await writeFile(path.join(dir, 'IMG_0412.HEIC'), 'a');
    await writeFile(path.join(dir, 'notes.txt'), 'notes');
    await writeFile(path.join(other, 'IMG_0001.HEIC'), 'b');
  });
  after(() => rm(dir, { recursive: true, force: true }));

  test('each file’s folder by a key, its dates, and the names beside it', async () => {
    const answer = await renameInfo([
      path.join(dir, 'IMG_0412.HEIC'),
      path.join(dir, 'notes.txt'),
      path.join(other, 'IMG_0001.HEIC'),
    ]);
    const [first, second, third] = answer.files;
    assert.ok(first && second && third);
    assert.equal(first.name, 'IMG_0412.HEIC');
    assert.equal(first.folder, second.folder);
    assert.notEqual(first.folder, third.folder);
    assert.equal(first.isFolder, false);
    assert.equal(typeof first.modified, 'number');
    assert.deepEqual(answer.folders[first.folder].sort(), [
      'IMG_0412.HEIC',
      'Other Folder',
      'notes.txt',
    ]);
    assert.deepEqual(answer.folders[third.folder], ['IMG_0001.HEIC']);
  });

  test('nothing in the answer is a path', async () => {
    const answer = await renameInfo([
      path.join(dir, 'notes.txt'),
      path.join(other, 'IMG_0001.HEIC'),
    ]);
    const text = JSON.stringify(answer);
    assert.ok(!text.includes(dir), text);
    assert.ok(!text.includes(path.sep + 'notes'), text);
  });

  test('the same folder has the same key from one answer to the next', async () => {
    const one = await renameInfo([path.join(dir, 'notes.txt')]);
    const two = await renameInfo([path.join(dir, 'IMG_0412.HEIC')]);
    assert.equal(one.files[0]?.folder, two.files[0]?.folder);
  });

  test('a folder is told as a folder, renamed as itself', async () => {
    const [folder] = (await renameInfo([other])).files;
    assert.equal(folder?.isFolder, true);
    assert.equal(folder?.name, 'Other Folder');
  });

  test('a file that isn’t there is null; the others still answer', async () => {
    const answer = await renameInfo([
      path.join(dir, 'gone.txt'),
      path.join(dir, 'notes.txt'),
      // A saved file main no longer knows the path of.
      null,
    ]);
    assert.equal(answer.files[0], null);
    assert.equal(answer.files[1]?.name, 'notes.txt');
    assert.equal(answer.files[2], null);
    assert.equal(answer.files.length, 3);
  });

  test('a file changed or swapped for another gets a new stamp', async () => {
    const file = path.join(dir, 'stamp.txt');
    await writeFile(file, 'one');
    const first = (await renameInfo([file])).files[0]!.stamp;
    assert.equal((await renameInfo([file])).files[0]!.stamp, first);
    await writeFile(file, 'longer');
    const changed = (await renameInfo([file])).files[0]!.stamp;
    assert.notEqual(changed, first);
    // Another file saved in its place, as apps save: written beside it,
    // then moved over it, with the same size and time.
    const swap = path.join(dir, 'swap.txt');
    await writeFile(swap, 'longer');
    const when = new Date(Date.now() - 60_000);
    await utimes(file, when, when);
    await utimes(swap, when, when);
    const before = (await renameInfo([file])).files[0]!.stamp;
    await rename(swap, file);
    assert.notEqual((await renameInfo([file])).files[0]!.stamp, before);
  });

  test('a link is told as the link, not what it points to', async () => {
    const link = path.join(dir, 'to-other');
    await symlink(other, link);
    const [info] = (await renameInfo([link])).files;
    assert.equal(info?.name, 'to-other');
    assert.equal(info?.isFolder, false);
  });

  test('a folder with more names than will be listed is left out', async () => {
    const answer = await renameInfo([path.join(dir, 'notes.txt')], {
      most: 2,
    });
    assert.ok(answer.files[0]);
    assert.deepEqual(answer.folders, {});
  });

  test('names stop being listed once the answer holds enough of them', async () => {
    const answer = await renameInfo(
      [path.join(other, 'IMG_0001.HEIC'), path.join(dir, 'notes.txt')],
      { total: 1 },
    );
    // The first folder's one name fills it; the second is left out, though
    // its files are still told of.
    assert.deepEqual(Object.values(answer.folders), [['IMG_0001.HEIC']]);
    assert.equal(answer.files[1]?.name, 'notes.txt');
  });

  test('the top of the disk has no name to change', async () => {
    assert.deepEqual((await renameInfo(['/'])).files, [null]);
  });
});
