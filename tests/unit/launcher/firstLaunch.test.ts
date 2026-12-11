// SPDX-License-Identifier: GPL-3.0-or-later
// The first launch: the core, put together as its own process does with the
// launcher's service on, starts in a home folder of its own, and nothing it
// does before the person uses a feature reads, lists or watches a folder
// macOS asks about: Desktop, Documents, Downloads, iCloud Drive, other
// cloud storage, or a removable volume. Each of those would have macOS ask
// the person for access the moment Offlane first starts.
//
// Every file call and every program the core starts is watched, and
// Spotlight is faked to find apps in each of those places, as it does on a
// Mac where an app was left in Downloads or on a disk.

import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

import { connectionOf, LOCAL_CONNECTION } from '../../../shared/core/owner';
import type { Core, ToolModules } from '../../../src/compose';
import type { CoreElectron } from '../../../src/electron/types';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Waits up to `ms` for `ready`; whether it came. */
async function until(ready: () => boolean, ms = 10_000): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 20) {
    if (ready()) return true;
    await wait(20);
  }
  return ready();
}

// --- What the core touches ---------------------------------------------------

/** Every path a file call was given, and every program's path and
 *  arguments, as the core made them. */
const touched: string[] = [];
/** Each time Spotlight was asked, its arguments. */
const spotlight: string[][] = [];
/** What the fake Spotlight finds for a query for app bundles. */
let spotlightApps: string[] = [];
const putBack: (() => void)[] = [];

/** The path a file call was given, if it was given one. */
function pathOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value instanceof URL && value.protocol === 'file:') return value.pathname;
  if (Buffer.isBuffer(value)) return value.toString('utf8');
  return null;
}

/** Replaces each function of `target` named in `names` by one that notes
 *  what it was given first, then does as before. */
function spyOn(
  target: Record<string, unknown>,
  names: readonly string[],
  note: (args: unknown[]) => void,
) {
  for (const name of names) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    const spy = function (this: unknown, ...args: unknown[]) {
      note(args);
      return (original as (...a: unknown[]) => unknown).apply(this, args);
    };
    // util.promisify's own form, where a function has one, stays.
    Object.assign(spy, original);
    target[name] = spy;
    putBack.push(() => {
      target[name] = original;
    });
  }
}

/** File calls that take a path first, and those that take two. */
const FILE_CALLS = [
  'access',
  'accessSync',
  'createReadStream',
  'createWriteStream',
  'exists',
  'existsSync',
  'lstat',
  'lstatSync',
  'open',
  'openSync',
  'opendir',
  'opendirSync',
  'readdir',
  'readdirSync',
  'readFile',
  'readFileSync',
  'readlink',
  'readlinkSync',
  'realpath',
  'realpathSync',
  'stat',
  'statSync',
  'statfs',
  'statfsSync',
  'watch',
  'watchFile',
  'writeFile',
  'writeFileSync',
  'mkdir',
  'mkdirSync',
  'rm',
  'rmSync',
  'unlink',
  'unlinkSync',
  'cp',
  'cpSync',
  'copyFile',
  'copyFileSync',
  'rename',
  'renameSync',
  'symlink',
  'symlinkSync',
];

function watchTheCore() {
  const noteFile = (args: unknown[]) => {
    for (const arg of args.slice(0, 2)) {
      const file = pathOf(arg);
      if (file) touched.push(file);
    }
  };
  spyOn(fs as unknown as Record<string, unknown>, FILE_CALLS, noteFile);
  spyOn(
    fs.promises as unknown as Record<string, unknown>,
    FILE_CALLS,
    noteFile,
  );
  const noteProgram = (args: unknown[]) => {
    const [file, rest] = args;
    if (typeof file === 'string') touched.push(file);
    if (Array.isArray(rest)) {
      for (const arg of rest) if (typeof arg === 'string') touched.push(arg);
      if (file === '/usr/bin/mdfind') spotlight.push(rest.map(String));
    }
  };
  spyOn(
    childProcess as unknown as Record<string, unknown>,
    ['spawn', 'spawnSync', 'execFileSync', 'exec', 'execSync', 'fork'],
    noteProgram,
  );
  // execFile is how Spotlight is asked for apps: it is answered here as a
  // Mac's would be, and every other program is run as it would be.
  const execFile = childProcess.execFile;
  const fake = function (this: unknown, ...args: unknown[]) {
    noteProgram(args);
    const [file, rest] = args;
    if (file === '/usr/bin/mdfind' && Array.isArray(rest)) {
      const callback = args.find((arg) => typeof arg === 'function') as
        | ((error: Error | null, stdout: string, stderr: string) => void)
        | undefined;
      const apps = rest.some((arg) =>
        String(arg).includes('com.apple.application-bundle'),
      )
        ? spotlightApps
        : [];
      const out = rest.includes('kMDItemDisplayName')
        ? apps.map((app) => `${app}   kMDItemDisplayName = (null)\n`).join('')
        : '';
      setImmediate(() => callback?.(null, out, ''));
      return undefined;
    }
    return (execFile as (...a: unknown[]) => unknown).apply(this, args);
  };
  Object.assign(fake, execFile);
  (childProcess as unknown as Record<string, unknown>).execFile = fake;
  putBack.push(() => {
    (childProcess as unknown as Record<string, unknown>).execFile = execFile;
  });
}

// --- A home folder ------------------------------------------------------------

let base = '';
let home = '';
let homeBefore: string | undefined;
let core: Core | null = null;

/** The folders macOS asks about, in the home folder made for the test. */
const guarded = () => [
  path.join(home, 'Desktop'),
  path.join(home, 'Documents'),
  path.join(home, 'Downloads'),
  path.join(home, 'Library', 'Mobile Documents'),
  path.join(home, 'Library', 'CloudStorage'),
  '/Volumes/',
];

/** Whether `file` is in one of those folders, or is one. */
const isGuarded = (file: string) => {
  const full = path.resolve(home, file);
  return guarded().some(
    (folder) =>
      full === folder.replace(/\/$/, '') ||
      full.startsWith(folder.endsWith('/') ? folder : `${folder}/`),
  );
};

/** An app's bundle, as an app copied there would leave it. */
function makeApp(bundle: string, id: string) {
  mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
  writeFileSync(
    path.join(bundle, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`,
  );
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

before(async () => {
  // As it really is: macOS's temporary folder is reached through a link.
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'olc-first-')));
  home = path.join(base, 'home');
  // Each guarded folder holds a file and an app, as a Mac in use does.
  for (const folder of guarded().filter((one) => one.startsWith(home))) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(path.join(folder, 'notes.txt'), 'private');
    makeApp(path.join(folder, 'Left Here.app'), 'test.left.here');
  }
  // One app installed as apps are, which is listed.
  makeApp(path.join(home, 'Applications', 'Mine.app'), 'test.mine');
  spotlightApps = [
    ...guarded()
      .filter((one) => one.startsWith(home))
      .map((folder) => path.join(folder, 'Left Here.app')),
    '/Volumes/Stick/On A Stick.app',
    path.join(home, 'Applications', 'Mine.app'),
  ];
  mkdirSync(path.join(base, 'userData'), { recursive: true });
  // The core finds the home folder from the environment as well as from
  // what Electron says.
  homeBefore = process.env.HOME;
  process.env.HOME = home;
});

after(async () => {
  await core?.shutdown();
  for (const undo of putBack.reverse()) undo();
  if (homeBefore === undefined) delete process.env.HOME;
  else process.env.HOME = homeBefore;
  // A setting changed as the core stopped is still written a moment later,
  // and can land while the folder goes: it is tried again until it has.
  await rm(base, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
});

describe('the first launch', { timeout: 60_000 }, () => {
  test('reads nothing in a folder macOS asks about', async () => {
    watchTheCore();
    // Loaded once the calls are watched, so nothing takes a call before.
    const { composeCore } = await import('../../../src/compose');
    const electron: CoreElectron = {
      app: {
        version: () => '0.0.0',
        home,
        downloads: path.join(home, 'Downloads'),
        logs: path.join(base, 'logs'),
        appPath: base,
        resourcesPath: base,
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
    core = composeCore({
      dataRoot: path.join(base, 'userData'),
      isPackaged: true,
      target: 'darwin-arm64',
      electron,
      tools: noTools,
      launcher: true,
      launcherAlone: true,
      pageOpen: (owner) => connectionOf(owner) !== LOCAL_CONNECTION,
      tempDir: base,
      feed: null,
      env: {},
    });
    core.start();

    // The app list is made a moment after the start, with no screen to
    // paint: once Spotlight has been asked for apps, what it found is read.
    assert.ok(
      await until(() =>
        spotlight.some((args) =>
          args.some((arg) => arg.includes('com.apple.application-bundle')),
        ),
      ),
      'Spotlight was never asked for apps',
    );
    await wait(1500);

    // The app installed as apps are was looked at: the watch works.
    assert.ok(
      touched.some((file) => file.startsWith(path.join(home, 'Applications'))),
      'the app folder in the home folder was never looked in',
    );
    const read = [...new Set(touched.filter(isGuarded))];
    assert.deepEqual(read, [], 'read before the person asked for it');
    // Nor was Spotlight asked about what is in them.
    for (const args of spotlight) {
      assert.ok(
        !args.some((arg) => arg === '-onlyin'),
        `Spotlight was asked to look in a folder: ${args.join(' ')}`,
      );
    }
  });
});
