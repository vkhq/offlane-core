// SPDX-License-Identifier: GPL-3.0-or-later
// The file index's native part itself, on a Mac, with real folders and real
// FSEvents: a folder read in bulk, changes heard as they come and heard
// again from a number, and the calls that put the process's disk use last
// and keep a file out of Time Machine. The addon is looked for where
// OFFLANE_FILE_INDEX_ADDON says, else in native-out/; anywhere else these
// tests are skipped.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

import { readFolderNatively } from '../../src/launcher/fileIndex/crawl';
import {
  type FileEvent,
  nativeEvents,
} from '../../src/launcher/fileIndex/watch';
import {
  type FileIndexNative,
  fileIndexNative,
} from '../../src/native/fileIndex';

const file =
  process.env.OFFLANE_FILE_INDEX_ADDON ??
  path.join(__dirname, '..', '..', 'native-out', 'file_index.node');
const skip =
  process.platform !== 'darwin'
    ? 'the addon runs only on a Mac'
    : !existsSync(file)
      ? 'the addon is not built (scripts/build-file-index.sh)'
      : false;

let native: FileIndexNative | null = null;
let dir = '';

before(async () => {
  if (skip) return;
  native = fileIndexNative(file);
  assert.ok(native, 'the addon loads');
  dir = await realpath(await mkdtemp(path.join(tmpdir(), 'olf-')));
});

after(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** Makes a file from another process: the stream is told never of its own
 *  process's writes, which are the index's own, so a file this process
 *  wrote would never be heard. */
async function touchElsewhere(file: string): Promise<void> {
  await promisify(execFile)('/usr/bin/touch', [file]);
}

/** Waits until `ok` holds, for at most `ms`. */
async function until(ok: () => boolean, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error('Waited too long');
    await sleep(50);
  }
}

test(
  'a folder is read whole, each thing with its kind and time',
  { skip },
  async () => {
    const folder = path.join(dir, 'read');
    await mkdir(path.join(folder, 'Inner'), { recursive: true });
    await writeFile(path.join(folder, 'Notes.txt'), 'hello');
    await symlink(path.join(folder, 'Inner'), path.join(folder, 'Link'));
    const when = new Date('2024-05-06T07:08:09.000Z');
    await utimes(path.join(folder, 'Notes.txt'), when, when);
    const found = await native!.readFolder(folder);
    assert.ok(Array.isArray(found));
    const byName = new Map(found.map((one) => [one[0], one]));
    assert.deepEqual([...byName.keys()].sort(), ['Inner', 'Link', 'Notes.txt']);
    assert.equal(byName.get('Inner')?.[1], true);
    // A link to a folder is never followed.
    assert.equal(byName.get('Link')?.[1], false);
    assert.equal(byName.get('Notes.txt')?.[1], false);
    assert.equal(Math.round(byName.get('Notes.txt')?.[2] ?? 0), when.getTime());
    const read = readFolderNatively(native!);
    assert.equal((await read(folder)).length, 3);
  },
);

test(
  'a folder gone, or a file, is gone; an absurd path is refused',
  { skip },
  async () => {
    assert.equal(
      await native!.readFolder(path.join(dir, 'nothing here')),
      'gone',
    );
    await writeFile(path.join(dir, 'plain.txt'), 'x');
    assert.equal(await native!.readFolder(path.join(dir, 'plain.txt')), 'gone');
    assert.throws(() => native!.readFolder('relative'), TypeError);
    assert.throws(() => native!.readFolder(`/${'x'.repeat(2000)}`), TypeError);
  },
);

test('a big folder is read whole, each name once', { skip }, async () => {
  const folder = path.join(dir, 'big');
  await mkdir(folder);
  for (let at = 0; at < 3000; at++) {
    await writeFile(path.join(folder, `file ${at}.txt`), '');
  }
  const found = await native!.readFolder(folder);
  assert.ok(Array.isArray(found));
  assert.equal(found.length, 3000);
  assert.equal(new Set(found.map((one) => one[0])).size, 3000);
});

test(
  'changes are heard as they come, and again from a number',
  { skip },
  async () => {
    const events = nativeEvents(native!);
    const folder = path.join(dir, 'watched');
    await mkdir(folder);
    const volume = events.volume(folder);
    assert.equal(typeof volume, 'string');
    const start = events.latestId();
    assert.ok(start !== null && start > 0);

    const heard: FileEvent[] = [];
    const stop = events.watch(
      [folder],
      null,
      (list) => heard.push(...list),
      () => {
        assert.fail('lost');
      },
    );
    await sleep(500);
    await touchElsewhere(path.join(folder, 'First.txt'));
    await until(() => heard.some((one) => one.path.endsWith('/First.txt')));
    stop();
    const after = heard.at(-1)?.id ?? 0;
    assert.ok(after > start);

    // Made while nothing listened: heard again from the number before it.
    await touchElsewhere(path.join(folder, 'Second.txt'));
    await sleep(1000);
    const replayed: FileEvent[] = [];
    const again = events.watch(
      [folder],
      after,
      (list) => replayed.push(...list),
      () => {
        assert.fail('lost');
      },
    );
    await until(() => replayed.some((one) => one.path.endsWith('/Second.txt')));
    await until(() => replayed.some((one) => one.flags & 0x10));
    again();
    assert.ok(!replayed.some((one) => one.path.endsWith('/First.txt')));
  },
);

test(
  'the process’s disk use is put last, and a file kept out of Time Machine',
  { skip },
  async () => {
    assert.equal(native!.throttleDisk(), true);
    const kept = path.join(dir, 'index.db');
    await writeFile(kept, '');
    assert.equal(native!.excludeFromBackup(kept), true);
  },
);
