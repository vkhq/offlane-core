// SPDX-License-Identifier: GPL-3.0-or-later
// The disk filling up as the core writes what it keeps: the connected apps,
// the lists it saves on a timer, the tool runs, an install's resume marker.
// A full disk is made by having the file system write half of what it is
// given and then fail as a full disk does (ENOSPC), so each write is cut off
// part way. Each must leave the last whole file as it was, no half-written
// file beside it, and say so plainly; and once there is room again, the
// next write must work.

import assert from 'node:assert/strict';
import fs, { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, mock, test } from 'node:test';

import { writeTextAtomic } from '../../src/files';
import { GrantStore } from '../../src/grants/store';
import { JsonFile } from '../../src/storage/json-file';
import { composeAt, placeIn, runTool, sleep, statusOf, until } from './harness';

let base = '';
before(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-d-')));
});
after(() => rm(base, { recursive: true, force: true }));

let made = 0;
const fresh = async () => {
  const dir = path.join(base, `d${(made += 1)}`);
  await mkdir(dir, { recursive: true });
  return dir;
};

const full = () =>
  Object.assign(new Error('ENOSPC: no space left on device, write'), {
    code: 'ENOSPC',
  });

/**
 * Fills the disk: from now until the returned function is called, every
 * write to a file in `dir` writes half of what it is given and fails.
 */
function fillDisk(dir: string): () => void {
  const inside = (file: unknown) =>
    typeof file === 'string' && file.startsWith(dir);
  const open = new Set<number>();
  const realOpen = fs.openSync;
  const realWrite = fs.writeSync;
  const realWriteFile = fs.writeFileSync;
  const realClose = fs.closeSync;
  const realPromised = fs.promises.writeFile;
  const half = (data: unknown): Buffer => {
    const bytes = Buffer.from(data as string);
    return bytes.subarray(0, bytes.length >> 1);
  };
  const mocks = [
    mock.method(fs, 'openSync', (file: fs.PathLike, ...rest: unknown[]) => {
      const fd = (realOpen as (...args: unknown[]) => number)(file, ...rest);
      if (inside(file)) open.add(fd);
      return fd;
    }),
    mock.method(fs, 'closeSync', (fd: number) => {
      open.delete(fd);
      realClose(fd);
    }),
    mock.method(
      fs,
      'writeSync',
      (fd: number, data: unknown, ...rest: unknown[]) => {
        if (!open.has(fd)) {
          return (realWrite as (...args: unknown[]) => number)(
            fd,
            data,
            ...rest,
          );
        }
        realWrite(fd, half(data));
        throw full();
      },
    ),
    mock.method(
      fs,
      'writeFileSync',
      (file: fs.PathOrFileDescriptor, data: unknown, ...rest: unknown[]) => {
        if (!inside(file)) {
          (realWriteFile as (...args: unknown[]) => void)(file, data, ...rest);
          return;
        }
        realWriteFile(file, half(data));
        throw full();
      },
    ),
    mock.method(
      fs.promises,
      'writeFile',
      async (file: fs.PathLike, data: unknown, options?: unknown) => {
        if (!inside(String(file))) {
          return (realPromised as (...args: unknown[]) => Promise<void>)(
            file,
            data,
            options,
          );
        }
        await rm(String(file), { force: true });
        realWriteFile(String(file), half(data), options as fs.WriteFileOptions);
        throw full();
      },
    ),
  ];
  return () => {
    for (const one of mocks) one.mock.restore();
  };
}

/** What is in `dir` besides `keep`. */
const besides = (dir: string, ...keep: string[]) =>
  readdirSync(dir).filter((name) => !keep.includes(name));

describe('the disk full while writing grants.json', () => {
  test('adding an app is refused plainly, and the file and the apps stay as they were', async () => {
    const dir = await fresh();
    const file = path.join(dir, 'core', 'grants.json');
    const logs: string[] = [];
    const store = new GrantStore({
      file,
      knownTool: () => true,
      sweepMs: 0,
      log: (line) => logs.push(line),
    });
    const draft = (name: string) =>
      store.parseDraft({ name, tools: ['transcribe'], folders: [dir] });
    const first = store.create(draft('Assistant'));
    const before = readFileSync(file, 'utf8');

    const room = fillDisk(dir);
    try {
      assert.throws(() => store.create(draft('Another')), {
        message: 'Offlane couldn’t save its connected apps.',
      });
    } finally {
      room();
    }
    assert.equal(readFileSync(file, 'utf8'), before);
    assert.deepEqual(besides(path.dirname(file), 'grants.json'), []);
    assert.deepEqual(
      store.list().map((grant) => grant.id),
      [first.grant.id],
    );
    // Said in the log by its code, never by a path or a key.
    assert.ok(logs.some((line) => line.includes('ENOSPC')));
    assert.ok(
      !logs.some((line) => line.includes(dir) || line.includes(first.key)),
    );

    // With room again, the next change saves.
    store.create(draft('Another'));
    assert.equal(new GrantStore({ file, sweepMs: 0 }).list().length, 2);
    store.close();
  });

  test('a revoke takes effect at once, and is saved before the core stops', async () => {
    const dir = await fresh();
    const file = path.join(dir, 'core', 'grants.json');
    const store = new GrantStore({ file, knownTool: () => true, sweepMs: 0 });
    const { grant, key } = store.create(
      store.parseDraft({
        name: 'Assistant',
        tools: ['transcribe'],
        folders: [dir],
      }),
    );
    const room = fillDisk(dir);
    try {
      assert.throws(() => store.revoke(grant.id), /couldn’t save that/);
      // Cut off now, whatever the disk says.
      assert.equal(store.verifyKey(key), null);
    } finally {
      room();
    }
    assert.deepEqual(besides(path.dirname(file), 'grants.json'), []);
    // Stopping writes it, so the next start doesn't let the key in again.
    store.close();
    const next = new GrantStore({ file, sweepMs: 0 });
    assert.equal(next.verifyKey(key), null);
    assert.notEqual(next.list()[0].revokedAt, null);
    next.close();
  });
});

describe('the disk full while a list is saved on a timer', () => {
  test('nothing throws, the old file stays whole, and it is saved once there is room', async () => {
    const dir = await fresh();
    const file = path.join(dir, 'jobs.json');
    const list = new JsonFile<number[]>(file, 10);
    list.write([1]);
    list.flush();
    const errors = mock.method(console, 'error', () => {});
    const room = fillDisk(dir);
    try {
      list.write([1, 2]);
      // The timer's write fails: no uncaught error, nothing half written.
      await sleep(50);
      assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [1]);
      assert.deepEqual(besides(dir, 'jobs.json'), []);
      // A flush on quit says so too, without throwing.
      list.flush();
      assert.deepEqual(besides(dir, 'jobs.json'), []);
    } finally {
      room();
      errors.mock.restore();
    }
    // Tried again on its own, once there is room.
    await until(
      () => JSON.parse(readFileSync(file, 'utf8')).length === 2,
      5000,
    );
    assert.deepEqual(besides(dir, 'jobs.json'), []);
  });
});

describe('the disk full while the tool runs are kept', () => {
  test('the runs kept before stay whole, with no half list beside them', async () => {
    const place = await placeIn(await fresh());
    const { core } = composeAt(place);
    core.start();
    const first = runTool(core, place, 'quick');
    await until(() => statusOf(core, first.id) === 'done');
    const folder = path.join(place.userData, 'tools');
    const before = readFileSync(path.join(folder, 'jobs.json'), 'utf8');

    const errors = mock.method(console, 'error', () => {});
    const room = fillDisk(folder);
    let second: ReturnType<typeof runTool>;
    try {
      second = runTool(core, place, 'quick');
      await until(() => statusOf(core, second.id) === 'done');
    } finally {
      room();
      errors.mock.restore();
    }
    assert.equal(readFileSync(path.join(folder, 'jobs.json'), 'utf8'), before);
    assert.deepEqual(besides(folder, 'jobs.json'), []);
    await core.shutdown();
  });
});

describe('the disk full while an install’s marker is written', () => {
  test('no half marker is left, and the old one stays', async () => {
    const dir = await fresh();
    const marker = path.join(dir, '.resume-media');
    await writeTextAtomic(marker, 'gpl');
    const room = fillDisk(dir);
    try {
      await assert.rejects(writeTextAtomic(marker, 'lgpl'), /ENOSPC/);
    } finally {
      room();
    }
    assert.equal(readFileSync(marker, 'utf8'), 'gpl');
    assert.deepEqual(besides(dir, '.resume-media'), []);
    assert.ok(existsSync(marker));
  });
});
