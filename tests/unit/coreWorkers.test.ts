// SPDX-License-Identifier: GPL-3.0-or-later
// The core's workers come only from its own files, through one wrapper
// (src/electron/fork.ts): what they write goes to the core's log, never to
// streams the core may have outlived, and once the core stops each one
// still running is ended and no other starts.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { appProcesses } from '../../src/appProcesses';
import { composeCore } from '../../src/compose';
import {
  coreWorkers,
  insideFolder,
  isNodeWarning,
  lineSplitter,
} from '../../src/electron/fork';
import type { CoreElectron, CoreFork } from '../../src/electron/types';
import { appFork } from '../../src/pdf/pool';
import { bundledTools } from '../../src/tools/registry';

const coreDir = path.resolve('/opt/core');

/** A worker as Electron gives one, with nothing behind it. */
class FakeWorker extends EventEmitter {
  stdout = new PassThrough();
  stderr = new PassThrough();
  kills = 0;
  spawned = false;
  exited = false;
  /** Electron does nothing when asked to stop one not yet started. */
  kill() {
    if (!this.spawned || this.exited) return false;
    this.kills += 1;
    this.end();
    return true;
  }
  spawn() {
    this.spawned = true;
    this.emit('spawn');
  }
  end() {
    this.exited = true;
    this.emit('exit', 0);
  }
}

function fakeStart() {
  const started: {
    file: string;
    args: string[];
    options: Parameters<CoreFork>[2];
    worker: FakeWorker;
  }[] = [];
  const start = ((
    file: string,
    args: string[],
    options: Parameters<CoreFork>[2],
  ) => {
    const worker = new FakeWorker();
    started.push({ file, args, options, worker });
    return worker;
  }) as unknown as CoreFork;
  return { start, started };
}

/** Lets a stream's data reach its listeners. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

test('only a file inside the core’s own folder is a worker of its own', () => {
  assert.equal(
    insideFolder(coreDir, path.join(coreDir, 'pdf-worker.cjs')),
    true,
  );
  assert.equal(
    insideFolder(coreDir, path.join(coreDir, 'pdf', 'pdf-worker.cjs')),
    true,
  );
  // The folder itself, a folder whose name only begins like it, a way out
  // of it, another folder, and a path that isn't whole.
  assert.equal(insideFolder(coreDir, coreDir), false);
  assert.equal(insideFolder(coreDir, `${coreDir}-old/pdf-worker.cjs`), false);
  assert.equal(
    insideFolder(coreDir, `${coreDir}/../app/pdf-worker.cjs`),
    false,
  );
  assert.equal(insideFolder(coreDir, '/tmp/pdf-worker.cjs'), false);
  assert.equal(insideFolder(coreDir, 'pdf-worker.cjs'), false);
  assert.equal(insideFolder('core', path.join(coreDir, 'a.cjs')), false);
});

test('a file from anywhere else is refused, and nothing is started', () => {
  const { start, started } = fakeStart();
  const workers = coreWorkers(start, { coreDir, log: () => {} });
  for (const file of [
    '/Applications/Other.app/Contents/Resources/worker.cjs',
    `${coreDir}-old/pdf-worker.cjs`,
    `${coreDir}/../pdf-worker.cjs`,
    'pdf-worker.cjs',
  ]) {
    assert.throws(
      () => workers.fork(file, [], { serviceName: 'Offlane PDF' }),
      (error: unknown) =>
        error instanceof Error &&
        error.message === 'That worker isn’t part of Offlane.',
    );
  }
  assert.equal(started.length, 0);
  assert.equal(workers.running(), 0);
});

test('a worker of its own starts with pipes, its name and its environment', () => {
  const { start, started } = fakeStart();
  const workers = coreWorkers(start, { coreDir, log: () => {} });
  const file = path.join(coreDir, 'image-worker.cjs');
  const env = { VIPS_WARNING: '0' };
  workers.fork(file, ['x'], { serviceName: 'Offlane Images', env });
  assert.equal(started.length, 1);
  assert.equal(started[0].file, file);
  assert.deepEqual(started[0].args, ['x']);
  assert.deepEqual(started[0].options, {
    serviceName: 'Offlane Images',
    env,
    stdio: 'pipe',
  });
  // Even when asked to share the core's streams: the core may outlive them.
  workers.fork(file, [], { serviceName: 'Offlane Images', stdio: 'inherit' });
  assert.equal(started[1].options.stdio, 'pipe');
  assert.equal(workers.running(), 2);
});

test('what a worker writes goes to the core’s log, line by line, with its name', async () => {
  const { start, started } = fakeStart();
  const lines: [string, string][] = [];
  const workers = coreWorkers(start, {
    coreDir,
    log: (line, level) => lines.push([line, level]),
  });
  workers.fork(path.join(coreDir, 'pdf-worker.cjs'), ['job'], {
    serviceName: 'Offlane PDF',
  });
  const { worker } = started[0];
  worker.spawn();
  worker.stdout.write('PDF engine loa');
  worker.stdout.write('ded in 12 ms.\r\n\n');
  worker.stderr.write('The PDF engine didn’t load (ENOENT).\nhalf a line');
  await settle();
  assert.deepEqual(lines, [
    ['[Offlane PDF] PDF engine loaded in 12 ms.', 'info'],
    ['[Offlane PDF] The PDF engine didn’t load (ENOENT).', 'error'],
  ]);
  // What is left is told when the worker ends.
  worker.end();
  assert.deepEqual(lines.at(-1), ['[Offlane PDF] half a line', 'error']);
  assert.equal(workers.running(), 0);
});

test('a warning Node prints for a worker is logged as a warning, and an error still as an error', async () => {
  const { start, started } = fakeStart();
  const lines: [string, string][] = [];
  const workers = coreWorkers(start, {
    coreDir,
    log: (line, level) => lines.push([line, level]),
  });
  workers.fork(path.join(coreDir, 'pdf-worker.cjs'), [], {
    serviceName: 'Offlane PDF',
  });
  const { worker } = started[0];
  worker.spawn();
  const deprecation =
    '(electron:412) [DEP0005] DeprecationWarning: Buffer() is deprecated due to security and usability issues.';
  const hint =
    '(Use `Offlane Helper --trace-deprecation ...` to show where the warning was created)';
  const experimental =
    '(node:413) ExperimentalWarning: WASI is an experimental feature and might change at any time';
  worker.stderr.write(`${deprecation}\n${hint}\n${experimental}\n`);
  worker.stderr.write('Error: The PDF engine didn’t load (ENOENT).\n');
  worker.stderr.write('    at load (pdf-worker.cjs:1:1)\n');
  // The same words where a worker prints what it is doing are no warning
  // of Node's: Node writes its own to the error stream only.
  worker.stdout.write(`${experimental}\n`);
  await settle();
  assert.deepEqual(lines, [
    [`[Offlane PDF] ${deprecation}`, 'warn'],
    [`[Offlane PDF] ${hint}`, 'warn'],
    [`[Offlane PDF] ${experimental}`, 'warn'],
    ['[Offlane PDF] Error: The PDF engine didn’t load (ENOENT).', 'error'],
    ['[Offlane PDF]     at load (pdf-worker.cjs:1:1)', 'error'],
    [`[Offlane PDF] ${experimental}`, 'info'],
  ]);
});

test('only Node’s own form of a warning is taken for one', () => {
  for (const line of [
    '(node:1) Warning: Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to 0 is unsafe.',
    '(node:98123) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.',
    '(electron:7) MaxListenersExceededWarning: Possible EventEmitter memory leak detected.',
    '(Use `node --trace-warnings ...` to show where the warning was created)',
    '(Use `Offlane Helper (Plugin) --trace-deprecation ...` to show where the warning was created)',
  ]) {
    assert.equal(isNodeWarning(line), true, line);
  }
  for (const line of [
    'Error: DeprecationWarning: this is an error that quotes a warning',
    '(node:1) Error: something broke',
    '(node:1) [DEP0005] DeprecationError: not a warning',
    ' (node:1) Warning: not at the start of the line',
    'Warning: a worker’s own words, not Node’s',
    '(node:x) Warning: no process number',
    '(Use `node --inspect ...` to show where the warning was created)',
    '(Use `node --trace-warnings ...` to show where the warning was created) and more',
    '',
  ]) {
    assert.equal(isNodeWarning(line), false, line);
  }
});

test('what this Node prints for a warning is taken for one, line by line', async () => {
  // A real process, so the form looked for is the one Node writes.
  const script = [
    "process.emitWarning('Old.', 'DeprecationWarning', 'DEP0005');",
    "process.emitWarning('New.', 'ExperimentalWarning');",
    "process.emitWarning('Plain.');",
  ].join('');
  const stderr = await new Promise<string>((resolve, reject) => {
    execFile(process.execPath, ['-e', script], (error, _stdout, written) =>
      error ? reject(error) : resolve(written),
    );
  });
  const lines = stderr.split('\n').filter((line) => line.trim() !== '');
  assert.ok(lines.length >= 3, stderr);
  for (const line of lines) assert.equal(isNodeWarning(line), true, line);
});

test('the core’s own console takes each level a worker’s line is logged at', async () => {
  const { start, started } = fakeStart();
  const said: [string, string][] = [];
  const kept = { log: console.log, warn: console.warn, error: console.error };
  console.log = (line: string) => void said.push(['log', line]);
  console.warn = (line: string) => void said.push(['warn', line]);
  console.error = (line: string) => void said.push(['error', line]);
  try {
    const workers = coreWorkers(start, { coreDir });
    workers.fork(path.join(coreDir, 'pandoc-worker.cjs'), [], {
      serviceName: 'Offlane Documents',
    });
    const { worker } = started[0];
    worker.spawn();
    worker.stdout.write('Ready.\n');
    worker.stderr.write('(node:5) ExperimentalWarning: WASI is experimental\n');
    worker.stderr.write('The converter stopped.\n');
    await settle();
  } finally {
    Object.assign(console, kept);
  }
  assert.deepEqual(said, [
    ['log', '[Offlane Documents] Ready.'],
    [
      'warn',
      '[Offlane Documents] (node:5) ExperimentalWarning: WASI is experimental',
    ],
    ['error', '[Offlane Documents] The converter stopped.'],
  ]);
});

test('a line with no end is cut, so a worker can’t fill the core’s memory', () => {
  const lines: string[] = [];
  const split = lineSplitter((line) => lines.push(line));
  split.push('x'.repeat(5000));
  split.push('y'.repeat(10));
  split.end();
  assert.deepEqual(
    lines.map((line) => line.length),
    [4096, 10],
  );
  lines.length = 0;
  split.push(`${'z'.repeat(5000)}\n`);
  assert.deepEqual(
    lines.map((line) => line.length),
    [4096],
  );
});

test('a log that fails loses the line, not the worker', async () => {
  const { start, started } = fakeStart();
  const workers = coreWorkers(start, {
    coreDir,
    log: () => {
      throw new Error('EPIPE');
    },
  });
  workers.fork(path.join(coreDir, 'pdf-worker.cjs'), [], {
    serviceName: 'Offlane PDF',
  });
  const { worker } = started[0];
  worker.spawn();
  worker.stdout.write('hello\n');
  worker.stdout.emit('error', new Error('EPIPE'));
  await settle();
  assert.equal(worker.kills, 0);
  assert.equal(workers.running(), 1);
});

test('stopping ends every worker still running, and starts none after', () => {
  const { start, started } = fakeStart();
  const workers = coreWorkers(start, { coreDir, log: () => {} });
  const file = path.join(coreDir, 'pdf-worker.cjs');
  for (let i = 0; i < 3; i += 1) {
    workers.fork(file, [], { serviceName: 'Offlane PDF' });
    started[i].worker.spawn();
  }
  // One that has ended already is left alone.
  started[2].worker.end();
  assert.equal(workers.running(), 2);
  workers.stopAll();
  assert.deepEqual(
    started.map(({ worker }) => worker.kills),
    [1, 1, 0],
  );
  assert.equal(workers.running(), 0);
  assert.throws(
    () => workers.fork(file, [], { serviceName: 'Offlane PDF' }),
    /Offlane is stopping/,
  );
  assert.equal(started.length, 3);
  // Stopping twice does nothing more.
  workers.stopAll();
  assert.deepEqual(
    started.map(({ worker }) => worker.kills),
    [1, 1, 0],
  );
});

test('one stopped before it has started is ended as soon as it starts', () => {
  const { start, started } = fakeStart();
  const workers = coreWorkers(start, { coreDir, log: () => {} });
  workers.fork(path.join(coreDir, 'pdf-worker.cjs'), [], {
    serviceName: 'Offlane PDF',
  });
  workers.stopAll();
  const { worker } = started[0];
  assert.equal(worker.exited, false);
  worker.spawn();
  assert.equal(worker.kills, 1);
  assert.equal(worker.exited, true);
});

test('the composed core starts its engines’ workers through it, and ends them when it stops', async () => {
  const home = await realpath(
    await mkdtemp(path.join(os.tmpdir(), 'core-workers-')),
  );
  const { start, started } = fakeStart();
  const unused = () => {
    throw new Error('Not part of this test.');
  };
  const electron: CoreElectron = {
    app: {
      version: () => '0.0.0',
      home,
      downloads: path.join(home, 'Downloads'),
      logs: path.join(home, 'logs'),
      appPath: home,
      resourcesPath: home,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.0.0',
      appForLink: unused,
      quit: () => {},
    },
    keychain: {
      available: async () => false,
      encrypt: unused,
      decrypt: unused,
    },
    fork: start,
    shell: { trashItem: unused },
    notifier: {} as CoreElectron['notifier'],
    clipboard: {} as CoreElectron['clipboard'],
    images: {} as CoreElectron['images'],
    onWake: () => {},
  };
  const core = composeCore({
    dataRoot: path.join(home, 'userData'),
    isPackaged: false,
    target: 'darwin-arm64',
    electron,
    tools: bundledTools(),
    launcher: false,
    pageOpen: () => true,
    tempDir: home,
    feed: null,
    env: {},
  });
  try {
    // Only through the wrapper: a file from elsewhere is refused.
    const given = appProcesses();
    assert.ok(given);
    assert.throws(() =>
      given.fork('/tmp/elsewhere.cjs', [], { serviceName: 'Offlane' }),
    );
    // A PDF worker, as the PDF tools start one, is the core's own.
    const startJob = appFork('job');
    assert.ok(startJob);
    startJob();
    assert.equal(started.length, 1);
    assert.equal(path.basename(started[0].file), 'pdf-worker.cjs');
    assert.equal(started[0].options.stdio, 'pipe');
    started[0].worker.spawn();
  } finally {
    await core.shutdown();
    await rm(home, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
  // Nothing held it, yet it ended with the core, and none starts after.
  assert.equal(started[0].worker.kills, 1);
  const again = appFork('job');
  assert.ok(again);
  assert.throws(() => again(), /Offlane is stopping/);
  assert.equal(started.length, 1);
});
