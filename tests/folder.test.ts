// SPDX-License-Identifier: GPL-3.0-or-later
// The socket's path, the private folder around it and the lock beside it.
// The folder is refused rather than repaired whenever it isn't exactly what
// the core makes, and the lock is taken from a crashed core but never from a
// living one.

import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

import {
  decideLock,
  excludeFromTimeMachine,
  judgeRunFolder,
  LOCK_STALE_MS,
  MAX_SOCKET_PATH_BYTES,
  prepareRunFolder,
  processAlive,
  releaseLock,
  RunFolderError,
  socketPath,
  takeLock,
  touchLock,
} from '../src/transport/folder';

const uid = process.getuid?.() ?? 0;
let root = '';

before(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'olc-folder-')));
});
after(async () => {
  await rm(root, { recursive: true, force: true });
});

const faultIs = (fault: string) => (error: unknown) =>
  error instanceof RunFolderError && error.fault === fault;

let count = 0;
const fresh = async () => {
  const dir = path.join(root, `case-${(count += 1)}`);
  await mkdir(dir);
  return dir;
};

test('the socket is in the run folder when its path fits', () => {
  assert.equal(
    socketPath('/Users/someone/Library/Application Support/Offlane', '/t', 501),
    '/Users/someone/Library/Application Support/Offlane/run/core.sock',
  );
});

test('a path of 103 bytes fits; one of 104 falls back', () => {
  const tail = '/run/core.sock';
  const fits = '/' + 'a'.repeat(MAX_SOCKET_PATH_BYTES - tail.length - 1);
  assert.equal(socketPath(fits, '/t', 7), fits + tail);
  const over = fits + 'a';
  assert.equal(socketPath(over, '/t', 7), '/t/offlane-7/core.sock');
});

test('the length is counted in bytes, not characters', () => {
  // Each é is two bytes: under the limit in characters, over it in bytes.
  const name = '/' + 'é'.repeat(50);
  assert.ok(name.length + '/run/core.sock'.length <= MAX_SOCKET_PATH_BYTES);
  assert.equal(socketPath(name, '/tmp', 501), '/tmp/offlane-501/core.sock');
});

test('with both paths too long the core refuses, naming no path', () => {
  const long = '/' + 'x'.repeat(200);
  assert.throws(
    () => socketPath(long, long, 501),
    (error: unknown) => {
      assert.ok(faultIs('too-long')(error));
      assert.ok(!(error as Error).message.includes('xxxx'));
      return true;
    },
  );
});

test('a user id that is not a whole number is refused', () => {
  for (const bad of [-1, 1.5, Number.NaN]) {
    assert.throws(() => socketPath('/a', '/b', bad), RangeError);
  }
});

const stat = (
  over: Partial<{ link: boolean; dir: boolean; uid: number; mode: number }>,
) => ({
  isSymbolicLink: () => over.link ?? false,
  isDirectory: () => over.dir ?? true,
  uid: over.uid ?? 501,
  mode: over.mode ?? 0o40700,
});

test('a folder is judged: a link, not a folder, another owner, a loose mode', () => {
  assert.equal(judgeRunFolder(stat({}), 501), null);
  assert.equal(judgeRunFolder(stat({ link: true }), 501), 'link');
  assert.equal(judgeRunFolder(stat({ dir: false }), 501), 'not-folder');
  assert.equal(judgeRunFolder(stat({ uid: 0 }), 501), 'owner');
  assert.equal(judgeRunFolder(stat({ uid: 502 }), 501), 'owner');
  for (const mode of [0o40755, 0o40750, 0o40701, 0o40710, 0o40777]) {
    assert.equal(judgeRunFolder(stat({ mode }), 501), 'mode', mode.toString(8));
  }
  // Special bits are refused too, and so is a mode the owner can't use.
  for (const mode of [0o41700, 0o42700, 0o44700, 0o40500, 0o40600]) {
    assert.equal(judgeRunFolder(stat({ mode }), 501), 'mode', mode.toString(8));
  }
});

test('a missing folder is made 0700, and onMade runs once', async () => {
  const dir = path.join(await fresh(), 'run');
  const made: string[] = [];
  const onMade = async (d: string) => {
    made.push(d);
  };
  const before = process.umask(0);
  try {
    assert.deepEqual(await prepareRunFolder(dir, { uid, onMade }), {
      made: true,
    });
  } finally {
    process.umask(before);
  }
  assert.equal((await lstat(dir)).mode & 0o7777, 0o700);
  assert.deepEqual(await prepareRunFolder(dir, { uid, onMade }), {
    made: false,
  });
  assert.deepEqual(made, [dir]);
});

test('a folder with a loose mode is refused, not repaired', async () => {
  const dir = path.join(await fresh(), 'run');
  await mkdir(dir, { mode: 0o755 });
  await assert.rejects(prepareRunFolder(dir, { uid }), faultIs('mode'));
  assert.equal((await lstat(dir)).mode & 0o777, 0o755);
});

test('a link to a good folder is refused', async () => {
  const base = await fresh();
  const real = path.join(base, 'elsewhere');
  await mkdir(real, { mode: 0o700 });
  const dir = path.join(base, 'run');
  await symlink(real, dir);
  await assert.rejects(prepareRunFolder(dir, { uid }), faultIs('link'));
});

test('a file in the folder’s place is refused', async () => {
  const dir = path.join(await fresh(), 'run');
  await writeFile(dir, '');
  await assert.rejects(prepareRunFolder(dir, { uid }), faultIs('not-folder'));
});

test('a folder owned by someone else is refused', async () => {
  const dir = path.join(await fresh(), 'run');
  await mkdir(dir, { mode: 0o700 });
  await assert.rejects(
    prepareRunFolder(dir, { uid: uid + 1 }),
    faultIs('owner'),
  );
});

test('a folder whose parent is missing is refused', async () => {
  const dir = path.join(await fresh(), 'gone', 'run');
  await assert.rejects(prepareRunFolder(dir, { uid }), faultIs('missing'));
});

test('a failure to keep the folder out of backups does not stop the core', async () => {
  const dir = path.join(await fresh(), 'run');
  const result = await prepareRunFolder(dir, {
    uid,
    onMade: () => Promise.reject(new Error('no tmutil here')),
  });
  assert.deepEqual(result, { made: true });
});

test('an exclusion that throws at once does not stop the core either', async () => {
  const dir = path.join(await fresh(), 'run');
  const result = await prepareRunFolder(dir, {
    uid,
    onMade: () => {
      throw new Error('no tmutil here');
    },
  });
  assert.deepEqual(result, { made: true });
});

test('a slow exclusion does not hold up the core’s start', async () => {
  const dir = path.join(await fresh(), 'run');
  let finish = () => {};
  const began = Date.now();
  const result = await prepareRunFolder(dir, {
    uid,
    // Time Machine can take more than ten seconds to answer.
    onMade: () =>
      new Promise<void>((done) => {
        finish = done;
      }),
  });
  assert.deepEqual(result, { made: true });
  assert.ok(Date.now() - began < 1000);
  finish();
});

test('Time Machine is asked by argument, never through a shell', async () => {
  const calls: [string, readonly string[]][] = [];
  const dir = "/Users/some one's/Library/Application Support/Offlane/run";
  await excludeFromTimeMachine(dir, (file, args, done) => {
    calls.push([file, args]);
    done(null);
  });
  assert.deepEqual(calls, [['/usr/bin/tmutil', ['addexclusion', dir]]]);
  await assert.rejects(
    excludeFromTimeMachine(dir, (_file, _args, done) => done(new Error('no'))),
  );
});

test('the lock decision: replaced when dead or unreadable, waited on when alive', () => {
  const at = (holder: number | null, alive: boolean, ageMs = 0) =>
    decideLock({ holder, self: 10, alive, ageMs });
  assert.equal(at(null, false), 'replace');
  assert.equal(at(null, true), 'replace');
  assert.equal(at(10, true), 'mine');
  assert.equal(at(11, false), 'replace');
  assert.equal(at(11, true), 'wait');
  assert.equal(at(11, true, LOCK_STALE_MS - 1), 'wait');
  // A living holder that hasn't touched it for this long isn't a core: a
  // crashed core's id given to another program.
  assert.equal(at(11, true, LOCK_STALE_MS), 'replace');
});

test('processAlive knows this process and a process that has gone', async () => {
  assert.equal(processAlive(process.pid), true);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid as number;
  await new Promise((resolve) => child.once('exit', resolve));
  assert.equal(processAlive(pid), false);
});

const lockIn = async () => path.join(await fresh(), 'core.lock');

test('a free lock is taken, holding the pid, private to the person', async () => {
  const file = await lockIn();
  assert.deepEqual(await takeLock(file, { pid: 4242 }), { held: true });
  assert.equal(await readFile(file, 'utf8'), '4242\n');
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  // Only the lock is left: the file it was made from is gone.
  const { readdir } = await import('node:fs/promises');
  assert.deepEqual(await readdir(path.dirname(file)), ['core.lock']);
});

test('a lock this process holds is still its own', async () => {
  const file = await lockIn();
  await writeFile(file, '4242\n');
  assert.deepEqual(await takeLock(file, { pid: 4242 }), { held: true });
});

test('a lock left by a process that has gone is taken over', async () => {
  const file = await lockIn();
  await writeFile(file, '999\n');
  const result = await takeLock(file, { pid: 4242, alive: () => false });
  assert.deepEqual(result, { held: true });
  assert.equal(await readFile(file, 'utf8'), '4242\n');
});

test('a lock a living process took moments ago is not taken', async () => {
  const file = await lockIn();
  await writeFile(file, '999\n');
  const result = await takeLock(file, { pid: 4242, alive: (p) => p === 999 });
  assert.equal(result.held, false);
  assert.equal(!result.held && result.by, 999);
  assert.equal(await readFile(file, 'utf8'), '999\n');
});

test('a living holder that has not touched its lock for long loses it', async () => {
  const file = await lockIn();
  await writeFile(file, '999\n');
  const old = new Date(Date.now() - LOCK_STALE_MS - 5_000);
  await utimes(file, old, old);
  assert.deepEqual(await takeLock(file, { pid: 4242, alive: () => true }), {
    held: true,
  });
  // Touching keeps a living holder's lock.
  await writeFile(file, '999\n');
  await utimes(file, old, old);
  await touchLock(file);
  assert.equal(
    (await takeLock(file, { pid: 4242, alive: () => true })).held,
    false,
  );
});

test('a lock that holds no pid, or is a link, is replaced', async () => {
  for (const content of [
    '',
    'abc',
    '12 13\n',
    '0\n',
    '-5\n',
    '99999999999\n',
  ]) {
    const file = await lockIn();
    await writeFile(file, content);
    assert.deepEqual(await takeLock(file, { pid: 4242, alive: () => true }), {
      held: true,
    });
  }
  const file = await lockIn();
  const target = path.join(path.dirname(file), 'target');
  await writeFile(target, '999\n');
  await symlink(target, file);
  assert.deepEqual(await takeLock(file, { pid: 4242, alive: () => true }), {
    held: true,
  });
  assert.equal(await readFile(target, 'utf8'), '999\n');
});

test('a dead lock retaken by another core in the meantime is put back', async () => {
  const file = await lockIn();
  await writeFile(file, '999\n');
  // While this core judges 999 dead, another core replaces the lock with
  // its own; this core must not then throw that one away.
  const result = await takeLock(file, {
    pid: 4242,
    alive: (pid) => {
      if (pid === 999) {
        writeFileSync(file, '777\n');
        return false;
      }
      return true;
    },
  });
  assert.deepEqual(result, { held: false, by: 777, ageMs: 0 });
  assert.equal(await readFile(file, 'utf8'), '777\n');
});

test('releasing removes only a lock this process holds', async () => {
  const file = await lockIn();
  await writeFile(file, '999\n');
  await releaseLock(file, 4242);
  assert.equal(await readFile(file, 'utf8'), '999\n');
  await releaseLock(file, 999);
  await assert.rejects(lstat(file), { code: 'ENOENT' });
  // Releasing a lock that is gone is not an error.
  await releaseLock(file, 999);
});
