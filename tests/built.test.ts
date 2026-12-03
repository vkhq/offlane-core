// SPDX-License-Identifier: GPL-3.0-or-later
// The built core, as a program that runs it gets it: dist/ is built for
// real, core.js is loaded under plain Node with a stand-in for Electron, the
// core is put together from it and answers a call, and the PDF worker starts
// from beside it with its engine and fonts. What the bundler leaves out or
// gets wrong shows here, not in the app.

import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { scopesFor } from '../shared/core/principal';
import { ownerKey } from '../shared/core/owner';
import {
  ASSETS,
  buildCore,
  CORE_TYPES,
  ENTRIES,
  EXTERNALS,
} from '../scripts/build';
import type * as CoreModule from '../src/index';
import type { CoreElectron } from '../src/electron/types';
import { builtEngine } from '../src/pdf/worker/engine';
import { fontFolder } from '../src/pdf/worker/fonts';
import { launcherNativePath } from '../src/native/launcher';
import { helperBinaryPath } from '../src/helper/run';

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));

/** Something Electron would give that this test never reaches. */
const unused = (what: string) => () => {
  throw new Error(`${what} isn't part of this test.`);
};

/** Electron's part, as the core asks for it, with nothing of Electron's. */
function fakeElectron(home: string): CoreElectron {
  return {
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
      appForLink: unused('appForLink'),
      quit: () => {},
    },
    keychain: {
      available: async () => false,
      encrypt: unused('encrypt'),
      decrypt: unused('decrypt'),
    },
    fork: unused('fork'),
    shell: { trashItem: unused('trashItem') },
    notifier: {} as CoreElectron['notifier'],
    clipboard: {} as CoreElectron['clipboard'],
    images: {} as CoreElectron['images'],
    onWake: () => {},
  };
}

describe('the built core', { timeout: 120_000 }, () => {
  let dist: string;
  let home: string;
  let core: typeof CoreModule;

  before(async () => {
    // Built inside the project, so what the bundle leaves to Node (sharp)
    // is found in node_modules as it is in the app.
    await mkdir(path.join(root, '.cache'), { recursive: true });
    dist = path.join(root, '.cache', `built-${randomUUID()}`);
    await buildCore(root, dist);
    home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'built-')));
    // Electron is the one thing the program running the core supplies.
    const load = (Module as unknown as { _load: Function })._load;
    (Module as unknown as { _load: Function })._load = function (
      request: string,
      ...rest: unknown[]
    ) {
      if (request === 'electron') return { powerMonitor: { on: () => {} } };
      return load.call(this, request, ...rest);
    };
    core = require(path.join(dist, 'core.js')) as typeof CoreModule;
  });

  after(async () => {
    await rm(dist, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  test('holds every entry, its files and its types', () => {
    for (const entry of ENTRIES) {
      assert.ok(existsSync(path.join(dist, entry.to)), entry.to);
    }
    for (const asset of ASSETS) {
      assert.ok(existsSync(path.join(dist, asset.to)), asset.to);
    }
    assert.ok(existsSync(path.join(dist, CORE_TYPES)));
    assert.ok(existsSync(path.join(dist, 'types', 'src', 'index.d.ts')));
  });

  test('leaves out only what it must, and never bundles Electron', () => {
    const code = readFileSync(path.join(dist, 'core.js'), 'utf8');
    assert.match(code, /require\("electron"\)/);
    // A second Electron inside the bundle would be the npm package's
    // launcher script, not the running Electron.
    assert.doesNotMatch(code, /ELECTRON_OVERRIDE_DIST_PATH/);
    assert.deepEqual([...EXTERNALS].sort(), ['electron', 'mupdf', 'sharp']);
  });

  test('is an unofficial build unless the release says otherwise', () => {
    const code = readFileSync(path.join(dist, 'core.js'), 'utf8');
    assert.doesNotMatch(code, /__OFFLANE_OFFICIAL_BUILD__/);
    assert.match(code, /officialBuild = false/);
  });

  test('says its version, and gives what a program runs it with', () => {
    assert.equal(core.coreVersion, pkg.version);
    assert.equal(typeof core.composeCore, 'function');
    assert.equal(typeof core.bundledTools, 'function');
    assert.equal(typeof core.electronForCore, 'function');
    assert.equal(typeof core.Registry, 'function');
    assert.equal(typeof core.EventHub, 'function');
    assert.equal(core.SHUTDOWN_MS, 8000);
  });

  test('is put together, answers a call, refuses a grant and stops', async () => {
    const tools = core.bundledTools();
    assert.ok(tools.handlers.size > 0);
    const made = core.composeCore({
      dataRoot: path.join(home, 'userData'),
      isPackaged: false,
      target: 'darwin-arm64',
      electron: fakeElectron(home),
      tools,
      launcher: false,
      pageOpen: () => true,
      tempDir: home,
      feed: null,
      env: {},
    });
    const app = { kind: 'app' } as const;
    const ctx = {
      principal: app,
      scopes: new Set(scopesFor(app)),
      owner: ownerKey('local', 1),
      signal: new AbortController().signal,
      audit: () => {},
    };
    const listed = await made.registry.call('catalog.list', ctx, undefined);
    assert.ok('result' in listed, JSON.stringify(listed));
    // Every tool it lists is one of the bundled tools (some are hidden
    // until something is turned on).
    const ids = (listed.result as { id: string }[]).map((tool) => tool.id);
    assert.ok(ids.length > 0);
    for (const id of ids) assert.ok(tools.names.has(id), id);
    // A grant never reaches History, from the built core as from source.
    const grant = { kind: 'grant', grant: 'g', name: 'An AI App' } as const;
    const refused = await made.registry.call(
      'sessions.list',
      { ...ctx, principal: grant, scopes: new Set(scopesFor(grant)) },
      undefined,
    );
    assert.ok('error' in refused);
    assert.equal(refused.error.code, -32003);
    await made.shutdown();
  });

  test('finds its fonts, engine and native parts beside itself', () => {
    assert.equal(fontFolder(dist), path.join(dist, 'fonts'));
    assert.equal(builtEngine(dist), path.join(dist, 'mupdf', 'mupdf.js'));
    assert.equal(
      launcherNativePath(dist, (file) => file.startsWith(dist)),
      path.join(dist, 'native', 'launcher_native.node'),
    );
    assert.equal(
      helperBinaryPath({ packaged: false, resourcesPath: '/x', coreDir: dist }),
      path.join(dist, 'native', 'offlane-helper'),
    );
  });

  test('starts its PDF worker, which loads the engine beside it', async () => {
    const worker = fork(path.join(dist, 'pdf-worker.cjs'), ['job'], {
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    try {
      const first = await new Promise<unknown>((resolve, reject) => {
        worker.once('message', resolve);
        worker.once('error', reject);
        worker.once('exit', (code) => reject(new Error(`exited: ${code}`)));
      });
      assert.deepEqual(first, { type: 'ready' });
    } finally {
      worker.kill();
    }
  });
});
