// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import { running, stopChild } from '../../src/signal';

describe('stopping a program the core started', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'offlane-signal-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  test('one that never started is left alone, and the signal never reaches us', async () => {
    // A file that can't be run: its spawn fails a moment later.
    const file = path.join(dir, 'not-a-program');
    writeFileSync(file, 'nothing');
    chmodSync(file, 0o644);
    let signalled = 0;
    const count = () => {
      signalled += 1;
    };
    process.on('SIGTERM', count);
    try {
      const child = spawn(file, []);
      child.on('error', () => {});
      assert.equal(running(child), false);
      assert.equal(stopChild(child, 'SIGTERM'), false);
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(signalled, 0);
    } finally {
      process.off('SIGTERM', count);
    }
  });

  test('one that is running is stopped', async () => {
    const child = spawn('/bin/sleep', ['5']);
    await new Promise((resolve) => child.once('spawn', resolve));
    assert.equal(running(child), true);
    const ended = new Promise((resolve) =>
      child.once('exit', (_code, signal) => resolve(signal)),
    );
    assert.equal(stopChild(child, 'SIGTERM'), true);
    assert.equal(await ended, 'SIGTERM');
    assert.equal(running(child), false);
    assert.equal(stopChild(child), false);
  });
});
