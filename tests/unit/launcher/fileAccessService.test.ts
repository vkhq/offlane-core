// SPDX-License-Identifier: GPL-3.0-or-later
// Asking for access to files, through the core put together for real with a
// stand-in for Electron, a fake home folder and the file index's process as
// a Node child: the files view shows the view that asks, and nothing is
// made or read, until the person answers; each answer then does what it
// says; and once answered the view never shows again, until the index is
// deleted.
import assert from 'node:assert/strict';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import type { NativeSearchAnswer } from '../../../shared/core/launcherApi';
import {
  connectionOf,
  LOCAL_CONNECTION,
  localOwner,
} from '../../../shared/core/owner';
import type { Effect } from '../../../shared/launcher/effects';
import {
  type FileAccessAnswer,
  fileAccessView,
  FULL_DISK_SETTINGS_URL,
} from '../../../shared/launcher/fileAccess';
import type { CallContext } from '../../../src/api/method';
import { composeCore, type ToolModules } from '../../../src/compose';
import type { CoreElectron } from '../../../src/electron/types';
import { INDEX_WORKER_FILE } from '../../../src/launcher/fileIndex/client';
import type { Clock } from '../../../src/launcher/scheduler';
import { REAL_ENTRY, startIndexChild } from '../../fakes/indexChild';

let root = '';
before(async () => {
  // As it really is: macOS's temporary folder is reached through a link.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-access-')));
});
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ready: () => boolean, ms = 5000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 20) {
    if (ready()) return true;
    await wait(20);
  }
  return ready();
}

const unused = () => {
  throw new Error('Not part of this test.');
};

const noTools: ToolModules = {
  handlers: new Map(),
  options: new Map(),
  names: new Map(),
  groups: new Map(),
  accepts: new Map(),
  needs: new Map(),
  requirements: new Map(),
  readiness: [],
  launches: new Map(),
};

/** A clock for the wait for Full Disk Access, moved on by hand. */
function handClock() {
  let now = 0;
  let timers: { at: number; run: () => void }[] = [];
  const clock: Clock = {
    now: () => now,
    wait: (ms, then) => {
      const timer = { at: now + ms, run: then };
      timers.push(timer);
      return () => {
        timers = timers.filter((one) => one !== timer);
      };
    },
  };
  return {
    clock,
    async pass(ms: number) {
      const end = now + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (!due || due.at > end) break;
        timers.shift();
        now = due.at;
        due.run();
        await wait(5);
      }
      now = end;
    },
  };
}

let made = 0;

/** The core with its launcher on and a home folder of its own. `access`
 *  says whether Full Disk Access is on, as many times as it is asked. */
function headless(access: { on: boolean }) {
  const dir = path.join(root, `c${(made += 1)}`);
  mkdirSync(path.join(dir, 'userData'), { recursive: true });
  const time = handClock();
  const electron: CoreElectron = {
    app: {
      version: () => '0.0.0',
      home: dir,
      downloads: path.join(dir, 'Downloads'),
      logs: path.join(dir, 'logs'),
      appPath: dir,
      resourcesPath: dir,
      locale: () => 'en-GB',
      preferredLanguages: () => ['en-GB'],
      systemVersion: () => '15.0.0',
      appForLink: unused,
      quit: () => {},
    },
    keychain: {
      available: async () => true,
      encrypt: async (text: string) => Buffer.from(text, 'utf8').reverse(),
      decrypt: async (data: Buffer) =>
        Buffer.from(data).reverse().toString('utf8'),
    },
    // Only the file index's process is started, as a Node child.
    fork: (file) => {
      if (path.basename(file) !== INDEX_WORKER_FILE) return unused();
      return startIndexChild(REAL_ENTRY) as unknown as ReturnType<
        CoreElectron['fork']
      >;
    },
    shell: { trashItem: unused },
    notifier: { show: () => {}, make: unused },
    clipboard: {
      has: async () => false,
      filePaths: () => [],
      readPng: async () => null,
      readText: async () => '',
      changeCount: () => null,
      readImage: async () => null,
    },
    images: {
      thumbnail: unused,
      appIcon: unused,
      clipThumbnail: unused,
      aspectOf: () => null,
    },
    onWake: () => {},
  };
  const core = composeCore({
    dataRoot: path.join(dir, 'userData'),
    isPackaged: true,
    target: 'darwin-arm64',
    electron,
    tools: noTools,
    launcher: true,
    launcherAlone: true,
    pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
    tempDir: dir,
    feed: null,
    env: {},
    launcherFinders: {
      fileIndex: {
        checkAccess: async () => access.on,
        accessClock: time.clock,
      },
    },
  });
  cleanups.push(() => core.shutdown());
  core.start();
  const ctx: CallContext = {
    principal: { kind: 'app' },
    scopes: new Set(['launcher']),
    owner: localOwner(1),
    signal: new AbortController().signal,
    audit: () => {},
  };
  const launcherDir = path.join(dir, 'userData', 'launcher');
  return {
    core,
    dir,
    time,
    service: core.launcher!.service,
    indexFiles: () => {
      try {
        return readdirSync(launcherDir).filter((name) =>
          name.startsWith('file-index'),
        );
      } catch {
        return [];
      }
    },
    async search(text: string, seq = 1): Promise<NativeSearchAnswer> {
      const answer = await core.registry.call('launcher.native.search', ctx, {
        text,
        seq,
      });
      assert.ok('result' in answer, JSON.stringify(answer));
      return answer.result as NativeSearchAnswer;
    },
    async choose(
      choice: unknown,
    ): Promise<{ value: FileAccessAnswer; effects: Effect[] }> {
      const answer = await core.registry.call('launcher.fileAccess', ctx, {
        choice,
      });
      assert.ok('result' in answer, JSON.stringify(answer));
      return answer.result as { value: FileAccessAnswer; effects: Effect[] };
    },
  };
}

describe('asking for access to files', { timeout: 60_000 }, () => {
  test('the files view asks first, and nothing is made or read', async () => {
    const one = headless({ on: false });
    writeFileSync(path.join(one.dir, 'Plan for Spring.txt'), 'plan');
    const answer = await one.search('f plan');
    assert.deepEqual(answer.access, fileAccessView(false));
    assert.deepEqual(
      answer.sections.flatMap(({ items }) => items),
      [],
      'no files are listed under the view',
    );
    assert.deepEqual(answer.notes, []);
    assert.equal(answer.done, true);
    // Main search never shows it.
    assert.equal((await one.search('plan', 2)).access, undefined);
    assert.deepEqual(one.indexFiles(), []);
    assert.equal(one.service.store.getSettings().fileIndex, false);
    assert.equal(one.service.settings.state().fileIndexStatus.state, 'off');
  });

  test('Not Now goes back, and the view shows again next time', async () => {
    const one = headless({ on: false });
    const { value, effects } = await one.choose('notNow');
    assert.deepEqual(value, { next: 'back' });
    assert.deepEqual(effects, []);
    assert.deepEqual((await one.search('f ')).access, fileAccessView(false));
    assert.deepEqual(one.indexFiles(), []);
    assert.equal(one.service.store.getSettings().fileIndex, false);
  });

  test('Home Folder Only starts the index, and the view never shows again until it is deleted', async () => {
    const one = headless({ on: false });
    writeFileSync(path.join(one.dir, 'Plan for Spring.txt'), 'plan');
    const { value, effects } = await one.choose('homeOnly');
    assert.deepEqual(value, { next: 'files' });
    assert.deepEqual(effects, []);
    assert.equal(one.service.store.getSettings().fileIndex, true);
    assert.ok(
      await until(
        () => one.service.settings.state().fileIndexStatus.state === 'ready',
      ),
    );
    assert.equal((await one.search('f plan', 3)).access, undefined);
    // The files follow the first answer; asked again, they are in it.
    const listed = async () =>
      (await one.search('f plan', 3)).sections
        .flatMap(({ items }) => items)
        .some(({ title }) => title === 'Plan for Spring.txt');
    let found = false;
    for (let tries = 0; tries < 50 && !found; tries++) {
      found = await listed();
      if (!found) await wait(20);
    }
    assert.ok(found);
    // Deleting the index asks again.
    const ctx: CallContext = {
      principal: { kind: 'app' },
      scopes: new Set(['launcher']),
      owner: localOwner(1),
      signal: new AbortController().signal,
      audit: () => {},
    };
    assert.ok(
      'result' in
        (await one.core.registry.call('launcher.fileIndex.delete', ctx, {})),
    );
    assert.deepEqual(one.indexFiles(), []);
    assert.deepEqual(
      (await one.search('f plan', 4)).access,
      fileAccessView(false),
    );
  });

  test('Allow Full Disk Access opens Settings, and the index starts once it is on', async () => {
    const access = { on: false };
    const one = headless(access);
    const { value, effects } = await one.choose('fullDisk');
    assert.deepEqual(value, { next: 'view', view: fileAccessView(true) });
    assert.deepEqual(effects, [
      { kind: 'keepOpen' },
      { kind: 'open', url: FULL_DISK_SETTINGS_URL },
    ]);
    // Still asking while it waits, and nothing is made.
    assert.deepEqual((await one.search('f ')).access, fileAccessView(true));
    await one.time.pass(4_000);
    assert.deepEqual(one.indexFiles(), []);
    access.on = true;
    await one.time.pass(1_000);
    assert.equal(one.service.store.getSettings().fileIndex, true);
    assert.ok(
      await until(
        () => one.service.settings.state().fileIndexStatus.state === 'ready',
      ),
    );
    assert.equal((await one.search('f ', 2)).access, undefined);
  });

  test('never given: after three minutes it stops waiting, and nothing is indexed', async () => {
    const one = headless({ on: false });
    await one.choose('fullDisk');
    await one.time.pass(3 * 60_000);
    assert.deepEqual((await one.search('f ')).access, fileAccessView(false));
    assert.equal(one.service.store.getSettings().fileIndex, false);
    assert.deepEqual(one.indexFiles(), []);
  });

  test('the panel hiding ends the wait', async () => {
    const access = { on: false };
    const one = headless(access);
    await one.choose('fullDisk');
    one.service.hidden();
    access.on = true;
    await one.time.pass(10_000);
    assert.equal(one.service.store.getSettings().fileIndex, false);
    assert.deepEqual((await one.search('f ')).access, fileAccessView(false));
  });

  test('someone whose index was on before is never asked', async () => {
    const one = headless({ on: false });
    one.service.store.setSettings({ fileIndex: true });
    assert.equal((await one.search('f plan')).access, undefined);
  });
});
