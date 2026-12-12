// SPDX-License-Identifier: GPL-3.0-or-later
// "Preparing Offlane" in main search, through the core put together for
// real with a stand-in for Electron and a file index process driven by
// hand: the index starts on the turn after the core's own start, with no
// wait; main search says so while the first look, or one the person asked
// for, runs; the files view and the other views don't; and it goes as the
// look ends.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import {
  connectionOf,
  LOCAL_CONNECTION,
  localOwner,
} from '../../../shared/core/owner';
import {
  type FileIndexProgress,
  NOTHING_YET,
} from '../../../shared/launcher/fileIndex';
import type { SearchResponse } from '../../../shared/launcher/types';
import type { CallContext } from '../../../src/api/method';
import { composeCore, type ToolModules } from '../../../src/compose';
import type { CoreElectron } from '../../../src/electron/types';
import type { IndexProcessHandle } from '../../../src/launcher/fileIndex/client';

let root = '';
before(async () => {
  // As it really is: macOS's temporary folder is reached through a link.
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-prep-')));
});
const cleanups: (() => unknown)[] = [];
after(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await rm(root, { recursive: true, force: true, maxRetries: 10 });
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(ready: () => boolean, ms = 5000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 10) {
    if (ready()) return true;
    await wait(10);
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

/** The index's process, as the core sees it, answered by the test. */
class HandProcess extends EventEmitter implements IndexProcessHandle {
  readonly pid = undefined;
  readonly heard: { type: string }[] = [];
  postMessage(message: unknown): void {
    const one = message as { type: string };
    this.heard.push(one);
    // Answered as the real one answers, so the core goes on.
    if (one.type === 'start') {
      queueMicrotask(() => this.emit('message', { type: 'ready', ok: true }));
    }
    if (one.type === 'stop') {
      queueMicrotask(() => {
        this.emit('message', { type: 'stopped' });
        this.emit('exit', 0);
      });
    }
    if (one.type === 'ping') {
      queueMicrotask(() => this.emit('message', { type: 'pong' }));
    }
  }
  kill(): boolean {
    this.emit('exit', 0);
    return true;
  }
  say(progress: Partial<FileIndexProgress>): void {
    this.emit('message', {
      type: 'progress',
      progress: { ...NOTHING_YET, answers: 'current', ...progress },
    });
  }
}

let made = 0;

/** The core with its launcher on, the index asked for before, and its
 *  process in the test's hands. */
function headless() {
  const dir = path.join(root, `c${(made += 1)}`);
  mkdirSync(path.join(dir, 'userData', 'launcher'), { recursive: true });
  const processes: HandProcess[] = [];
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
    fork: unused,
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
        checkAccess: async () => true,
        fork: () => {
          const one = new HandProcess();
          processes.push(one);
          return one;
        },
      },
    },
  });
  cleanups.push(() => core.shutdown());
  const service = core.launcher!.service;
  // Asked for in an earlier run.
  service.store.setSettings({ fileIndex: true });
  const ctx: CallContext = {
    principal: { kind: 'app' },
    scopes: new Set(['launcher']),
    owner: localOwner(1),
    signal: new AbortController().signal,
    audit: () => {},
  };
  let seq = 0;
  const call = async (method: string, params: unknown) => {
    const answer = await core.registry.call(method, ctx, params);
    assert.ok('result' in answer, JSON.stringify(answer));
    return answer.result;
  };
  return {
    core,
    processes,
    process: () => processes.at(-1)!,
    async search(query: string): Promise<SearchResponse> {
      return (await call('launcher.search', {
        requestId: (seq += 1),
        query,
      })) as SearchResponse;
    },
    lookAgain: () => call('launcher.fileIndex.lookAgain', {}),
  };
}

describe('“Preparing Offlane” in main search', { timeout: 30_000 }, () => {
  test('the index starts on the turn after the core’s start, with no wait', async () => {
    const one = headless();
    one.core.start();
    // The core's own start, and whatever follows it on the same turn
    // (saying it is running), doesn't wait for the index's process.
    assert.equal(one.processes.length, 0);
    assert.ok(await until(() => one.processes.length === 1, 1000));
    assert.ok(
      await until(() =>
        one.process().heard.some(({ type }) => type === 'start'),
      ),
    );
  });

  test('said while the first look runs, with nothing typed or a query, and not in the files view', async () => {
    const one = headless();
    one.core.start();
    assert.ok(await until(() => one.processes.length === 1));
    assert.equal((await one.search('')).preparing, undefined);
    one.process().say({ state: 'looking', firstLook: true, files: 34_000 });
    assert.deepEqual((await one.search('')).preparing, { files: 34_000 });
    assert.deepEqual((await one.search('safari')).preparing, {
      files: 34_000,
    });
    // Not in the files view, which has its own line, nor the others.
    assert.equal((await one.search('f plan')).preparing, undefined);
    assert.equal((await one.search('f ')).preparing, undefined);
    assert.equal((await one.search('a safari')).preparing, undefined);
    // Its count follows the index.
    one.process().say({ state: 'looking', firstLook: true, files: 48_210 });
    assert.deepEqual((await one.search('')).preparing, { files: 48_210 });
    // Gone as the look ends.
    one.process().say({ state: 'ready', files: 92_735 });
    assert.equal((await one.search('')).preparing, undefined);
    assert.equal((await one.search('safari')).preparing, undefined);
  });

  test('said for Look Again, and not for a look the index makes itself', async () => {
    const one = headless();
    one.core.start();
    assert.ok(await until(() => one.processes.length === 1));
    one.process().say({ state: 'ready', files: 10 });
    one.process().say({ state: 'looking', files: 10 });
    assert.equal((await one.search('')).preparing, undefined);
    one.process().say({ state: 'ready', files: 10 });
    await one.lookAgain();
    assert.ok(one.process().heard.some(({ type }) => type === 'lookAgain'));
    one.process().say({ state: 'looking', files: 11 });
    assert.deepEqual((await one.search('')).preparing, { files: 11 });
    one.process().say({ state: 'ready', files: 12 });
    assert.equal((await one.search('')).preparing, undefined);
  });

  test('never asked for: no process, and nothing said', async () => {
    const one = headless();
    one.core.launcher!.service.store.setSettings({ fileIndex: false });
    one.core.start();
    await wait(50);
    assert.equal(one.processes.length, 0);
    assert.equal((await one.search('')).preparing, undefined);
  });
});
