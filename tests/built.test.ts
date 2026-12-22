// SPDX-License-Identifier: GPL-3.0-or-later
// The built core, as a program that runs it gets it: dist/ is built for
// real, core.js is loaded under plain Node with a stand-in for Electron, the
// core is put together from it and answers a call, and the PDF worker starts
// from beside it with its engine and fonts. What the bundler leaves out or
// gets wrong shows here, not in the app.

import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import Module from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { isAscii } from '../scripts/ascii';
import { scopesFor } from '../shared/core/principal';
import { connect } from '../src/client/client';
import { ownerKey } from '../shared/core/owner';
import {
  ASSETS,
  buildCore,
  CORE_TYPES,
  ENTRIES,
  EXTERNALS,
} from '../scripts/build';
import type * as CoreModule from '../src/index';
import type * as MainModule from '../src/main';
import type { CoreHost } from '../src/electron/process';
import type { CoreElectron } from '../src/electron/types';
import { builtEngine } from '../src/pdf/worker/engine';
import { fontFolder } from '../src/pdf/worker/fonts';
import { launcherNativePath } from '../src/native/launcher';
import { helperBinaryPath } from '../src/helper/run';
import { makeFolder } from '../src/folder/place';
import { threadWriter, WRITER_THREAD_FILE } from '../src/folder/writer';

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
    await rm(home, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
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

  test('is all ASCII, every entry of it', () => {
    // V8 holds a script's text for as long as it runs, at two bytes a
    // character once one of them isn't ASCII.
    for (const entry of ENTRIES) {
      const code = readFileSync(path.join(dist, entry.to), 'utf8');
      assert.ok(isAscii(code), `${entry.to} holds characters outside ASCII`);
    }
  });

  test('opens a zip without the call Node warns of', () => {
    // The zip reader made its buffer with `new Buffer(size)`, which Node
    // warns of once in every process that runs it from a bundle; the build
    // writes it the newer way.
    let changed = 0;
    for (const entry of ENTRIES) {
      const code = readFileSync(path.join(dist, entry.to), 'utf8');
      assert.ok(!code.includes('new Buffer(toRead)'), entry.to);
      if (code.includes('Buffer.alloc(toRead)')) changed += 1;
    }
    // The core installs toolkits from zips, so it at least carries it.
    assert.ok(changed > 0);
    assert.ok(
      readFileSync(path.join(dist, 'core.js'), 'utf8').includes(
        'Buffer.alloc(toRead)',
      ),
    );
  });

  test('keeps core.js small', () => {
    const { size } = statSync(path.join(dist, 'core.js'));
    // Room for everything the core does, the Offlane folder's updates included.
    assert.ok(
      size < 4.25 * 1024 * 1024,
      `core.js is ${(size / 1024 / 1024).toFixed(1)} MB: V8 holds all of it for as long as the core runs, so look at what made it grow.`,
    );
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
    assert.match(code, /officialBuild=!1/);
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

  test('only the file index’s process looks for its native part', () => {
    const worker = readFileSync(
      path.join(dist, 'file-index-worker.cjs'),
      'utf8',
    );
    assert.match(worker, /file_index\.node/);
    for (const name of ['core.js', 'main.js']) {
      const code = readFileSync(path.join(dist, name), 'utf8');
      assert.doesNotMatch(code, /file_index\.node/, name);
    }
  });

  test('the Offlane folder is written from its own thread, as built', async () => {
    const base = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'built-')),
    );
    const writer = threadWriter(
      path.join(base, 'Offlane'),
      path.join(dist, WRITER_THREAD_FILE),
    );
    try {
      await makeFolder(path.join(base, 'Offlane'), { writtenBy: '0.0.0' });
      assert.equal((await writer.check()).state, 'ready');
      const sealing = {
        key: randomBytes(32),
        kind: 'snippet' as const,
        id: 'ab12',
      };
      const file = 'support/snippets/ab/ab12.locked';
      await writer.save(file, 'kept', { ...sealing, format: 1, needs: 1 });
      assert.deepEqual(await writer.load(file, sealing), {
        status: 'ok',
        text: 'kept',
      });
    } finally {
      await writer.close();
      await rm(base, { recursive: true, force: true });
    }
  });

  test('runs as its own process from main.js, with the core beside it, not a copy', () => {
    const code = readFileSync(path.join(dist, 'main.js'), 'utf8');
    assert.match(code, /require\("\.\/core\.js"\)/);
    assert.doesNotMatch(code, /function composeCore\b/);
    assert.ok(existsSync(path.join(dist, 'main.d.ts')));
  });

  test('main.js and the core it loads reach no Electron value that shows a window', () => {
    // What the core's process may use of Electron (see src/electron):
    // nothing that shows a window, a menu, a dialog, a tray or a hotkey.
    // The one window it makes is never shown: a page is printed to PDF in
    // it, in a session of its own (src/electron/print.ts).
    const allowed = new Set([
      'app',
      'BrowserWindow',
      'clipboard',
      'nativeImage',
      'net',
      'Notification',
      'powerMonitor',
      'safeStorage',
      'session',
      'shell',
      'utilityProcess',
    ]);
    const core = readFileSync(path.join(dist, 'core.js'), 'utf8');
    const windows = [
      ...core.matchAll(
        /\bnew import_electron\d*\.BrowserWindow\(([^)]{0,40})/g,
      ),
    ];
    assert.equal(windows.length, 1);
    assert.match(windows[0][1], /^\{\s*show:\s*(?:!1|false)\s*,/);
    assert.equal(core.match(/\bBrowserWindow\b/g)?.length, 1);
    // Electron quits when its last window closes unless that is listened
    // for, and the print window is the core's only one: the core must stay.
    assert.match(core, /\.on\(\s*["']window-all-closed["']/);
    assert.doesNotMatch(
      readFileSync(path.join(dist, 'main.js'), 'utf8'),
      /\bBrowserWindow\b/,
    );
    for (const file of ['main.js', 'core.js']) {
      const code = readFileSync(path.join(dist, file), 'utf8');
      // Every reach for Electron is a named variable, so each use is seen.
      const loads = code.match(/require\("electron"\)/g) ?? [];
      const named =
        code.match(/\bimport_electron\d*=require\("electron"\)/g) ?? [];
      assert.ok(loads.length > 0, file);
      assert.equal(named.length, loads.length, file);
      const used = new Set(
        [...code.matchAll(/import_electron\d*\.(\w+)/g)].map((m) => m[1]),
      );
      for (const name of used) assert.ok(allowed.has(name), `${file}: ${name}`);
      assert.doesNotMatch(
        code,
        /\b(BaseWindow|WebContentsView|BrowserView|globalShortcut)\b/,
        file,
      );
      // "Tray" is also a word the launcher says (the Top-Edge Tray), so
      // only Electron's, as code, is looked for.
      assert.doesNotMatch(
        code,
        /\bnew Tray\b|\bTray\s*[.(]|[{,]\s*Tray\s*[,}]/,
        file,
      );
    }
  });

  test('runs the launcher’s test server under plain Node, with nothing of Electron', async () => {
    const program = path.join(dist, 'launcher-test-server.js');
    const code = readFileSync(program, 'utf8');
    assert.ok(code.startsWith('#!/usr/bin/env node\n'));
    assert.doesNotMatch(code, /require\("electron"\)/);
    const socket = path.join(home, 'launcher-test.sock');
    const secret = randomBytes(32).toString('hex');
    // Electron isn't there to be found: only what the package installs is.
    const child = spawn(process.execPath, [program, '--socket', socket], {
      env: { PATH: process.env.PATH, OFFLANE_DEV_SECRET: secret, TMPDIR: home },
      stdio: 'ignore',
    });
    const exited = new Promise<number | null>((resolve) =>
      child.once('exit', (exitCode) => resolve(exitCode)),
    );
    try {
      const end = Date.now() + 60_000;
      while (!existsSync(socket) && Date.now() < end) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      const client = await connect(
        socket,
        {
          client: 'launcher',
          version: '0.0.0',
          build: 'development',
          dev: secret,
        },
        { verifyServer: () => true, reconnect: false },
      );
      try {
        assert.equal(client.welcome?.principal.kind, 'launcher');
        const answer = await client.call<{
          sections: { items: { title: string }[] }[];
        }>('launcher.native.search', { text: 'saf', seq: 1 });
        assert.equal(answer.sections[0].items[0].title, 'Safari');
      } finally {
        client.close();
      }
    } finally {
      child.kill('SIGTERM');
    }
    assert.equal(await exited, 0);
    assert.ok(!existsSync(socket));
  });

  test('main.js puts the core together after ready, and stops it on quit', async () => {
    const main = require(path.join(dist, 'main.js')) as typeof MainModule;
    const data = path.join(home, 'core-userData');
    const exits: number[] = [];
    let quit: ((hold: () => void) => void) | null = null;
    const moved: string[] = [];
    const host: CoreHost = {
      packaged: false,
      getPath: (name) => (name === 'userData' ? data : path.join(home, 'logs')),
      moveProfile: (folder) => void moved.push(folder),
      stayOutOfDock: () => {},
      whenReady: async () => {},
      onOpen: () => {},
      onActive: () => {},
      onWillQuit: (listener) => void (quit = listener),
      exit: (code) => void exits.push(code),
    };
    const running = await main.runCore({
      host,
      electron: () => fakeElectron(home),
      route: () => {},
    });
    assert.deepEqual(moved, [path.join(data, 'core-profile')]);
    // The registry it serves is the core's own, from core.js.
    assert.ok(running.core.registry instanceof core.Registry);
    let held = false;
    quit!(() => (held = true));
    assert.ok(held);
    const deadline = Date.now() + 20_000;
    while (exits.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual(exits, [0]);
    const log = readFileSync(path.join(home, 'logs', 'core.log'), 'utf8');
    assert.match(log, /Stopped\./);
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
