// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's native part itself, on a Mac: that it loads, and that
// asking Finder for its selection answers, in time, without Finder in front
// and with bad arguments. A runner can't allow Offlane to control Finder, so
// what Finder itself says isn't tested here. The addon is looked for where
// OFFLANE_LAUNCHER_ADDON says, else in native-out/; anywhere else these
// tests are skipped.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { before, test } from 'node:test';

import type { LauncherNative } from '../../src/native/launcher';

const file =
  process.env.OFFLANE_LAUNCHER_ADDON ??
  path.join(__dirname, '..', '..', 'native-out', 'launcher_native.node');
const skip =
  process.platform !== 'darwin'
    ? 'the addon runs only on a Mac'
    : !existsSync(file)
      ? 'the addon is not built (scripts/build-launcher-native.sh)'
      : false;

let native: LauncherNative | null = null;

before(() => {
  if (skip) return;
  native = createRequire(__filename)(file) as LauncherNative;
});

/** What a promise gives, or 'late' if it takes longer than `ms`. */
const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([
    promise,
    new Promise<'late'>((resolve) =>
      setTimeout(() => resolve('late'), ms).unref(),
    ),
  ]);

test(
  'Finder’s selection: answered in time, and none unless Finder is in front',
  { skip },
  async () => {
    assert.equal(typeof native!.finderSelection, 'function');
    const front = native!.frontmostApp()?.bundleId;
    const answer = await within(native!.finderSelection!(501, 1500), 5000);
    assert.notEqual(answer, 'late');
    if (front !== 'com.apple.finder') assert.deepEqual(answer, []);
    else {
      // Here Offlane may not control Finder, and macOS must not ask.
      assert.ok(
        Array.isArray(answer) ||
          ['refused', 'failed'].includes(answer as string),
        String(answer),
      );
    }
  },
);

test(
  'Finder’s selection: bad arguments fail, without asking',
  { skip },
  async () => {
    const ask = native!.finderSelection! as (
      ...args: unknown[]
    ) => Promise<unknown>;
    assert.equal(await ask(), 'failed');
    assert.equal(await ask('many', 1500), 'failed');
    assert.equal(await ask(0, 1500), 'failed');
    assert.equal(await ask(1, -1), 'failed');
  },
);
