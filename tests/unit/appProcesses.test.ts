// SPDX-License-Identifier: GPL-3.0-or-later
// The workers and the Mac helper come from the app only through what the
// core's composition gives (src/appProcesses.ts): with nothing given, as
// under plain Node, no engine starts a process; once given, each starts the
// app's own and is ended when the core shuts down.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { test } from 'node:test';

import { setAppProcesses } from '../../src/appProcesses';
import type { CoreFork } from '../../src/electron/types';
import { HelperError, runHelper } from '../../src/helper/run';
import { ImageError } from '../../src/images/plan';
import { imageRunner } from '../../src/images/pool';
import { appFork, pdfJobs, stopOnQuit } from '../../src/pdf/pool';

test('with nothing given, no engine starts a process', async () => {
  assert.equal(appFork('job'), null);
  assert.equal(appFork('reader'), null);
  assert.throws(() => pdfJobs(), /only run in the app/);
  assert.throws(() => imageRunner(), ImageError);
  await assert.rejects(
    runHelper('capabilities', {}),
    (error: unknown) =>
      error instanceof HelperError && error.code === 'unsupported-os',
  );
});

test('once given, a PDF worker is the app’s own, ended at shutdown', () => {
  const forked: { file: string; args: string[]; serviceName: string }[] = [];
  const fork = ((
    file: string,
    args: string[],
    options: { serviceName: string },
  ) => {
    forked.push({ file, args, serviceName: options.serviceName });
    return Object.assign(new EventEmitter(), { kill: () => true });
  }) as unknown as CoreFork;
  const stops: (() => void)[] = [];
  setAppProcesses({
    fork,
    onShutdown: (stop) => stops.push(stop),
    helper: '/nowhere/offlane-helper',
  });
  try {
    const start = appFork('reader');
    assert.ok(start);
    start();
    assert.equal(forked.length, 1);
    assert.equal(path.basename(forked[0].file), 'pdf-worker.cjs');
    assert.deepEqual(forked[0].args, ['reader']);
    assert.match(forked[0].serviceName, /PDF Reader$/);
    let stopped = false;
    stopOnQuit(() => (stopped = true));
    assert.equal(stops.length, 1);
    stops[0]();
    assert.equal(stopped, true);
  } finally {
    setAppProcesses(null);
  }
  assert.equal(appFork('job'), null);
});
