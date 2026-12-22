// SPDX-License-Identifier: GPL-3.0-or-later
// What the published package holds and how it is built: the app reaches the
// core only through these entry points, so a change to them is a change to
// what every client gets.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import {
  ASSETS,
  bundleOptions,
  ENTRIES,
  insideDist,
  officialBuild,
  withoutOldBuffer,
} from '../scripts/build';
import { WRITER_THREAD_FILE } from '../src/folder/writer';
import { INDEX_WORKER_FILE } from '../src/launcher/fileIndex/client';
import { SHEET_WORKER_FILE } from '../src/sheets/run';

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
) as {
  name: string;
  license: string;
  version: string;
  exports: Record<string, string | null>;
  files: string[];
  bin: Record<string, string>;
  dependencies?: Record<string, string>;
  devDependencies: Record<string, string>;
};

test('the package is offlane-core, under the GPL', () => {
  assert.equal(pkg.name, 'offlane-core');
  assert.equal(pkg.license, 'GPL-3.0-or-later');
});

test('it exports shared, tools’ pure files, the client, the core’s process and dist, and nothing else', () => {
  assert.deepEqual(pkg.exports, {
    './shared': './shared/index.ts',
    './shared/*': './shared/*.ts',
    './tools/backend': null,
    './tools/*/handler': null,
    './tools/*': './tools/*.ts',
    './client': './dist/client.js',
    './dist/main': './dist/main.js',
    './dist/*': './dist/*',
    './package.json': './package.json',
  });
});

test('a client reaches the catalogue and shared/, never a handler or the core’s source', () => {
  // The package's own name resolves through its exports from inside it.
  const resolve = (name: string) =>
    path.relative(root, createRequire(__filename).resolve(name));
  assert.equal(resolve('offlane-core/shared'), 'shared/index.ts');
  assert.equal(resolve('offlane-core/shared/pdf/types'), 'shared/pdf/types.ts');
  assert.equal(
    resolve('offlane-core/tools/video/trim-video/options'),
    'tools/video/trim-video/options.ts',
  );
  for (const name of [
    'offlane-core/tools/backend',
    'offlane-core/tools/video/trim-video/handler',
    'offlane-core/src/compose',
    'offlane-core/shared/../src/compose',
    'offlane-core/tools/../src/compose',
    'offlane-core/scripts/catalog',
  ]) {
    assert.throws(() => resolve(name), name);
  }
});

test('a release, with the built core in dist', () => {
  assert.match(pkg.version, /^[1-9]\d*\.\d+\.\d+$/);
});

test('it publishes only shared, tools, dist and the launcher’s fixtures', () => {
  assert.deepEqual([...pkg.files].sort(), [
    'dist/',
    'shared/',
    'tests/fixtures/launcher/',
    'tools/',
  ]);
});

test('its one program is the launcher’s test server, built into dist', () => {
  assert.deepEqual(pkg.bin, {
    'launcher-test-server': 'dist/launcher-test-server.js',
  });
  const programs = ENTRIES.filter((entry) => entry.program);
  assert.deepEqual(
    programs.map((entry) => `dist/${entry.to}`),
    Object.values(pkg.bin),
  );
  for (const entry of ENTRIES) {
    const banner = bundleOptions(root, entry).banner;
    assert.deepEqual(
      banner,
      entry.program ? { js: '#!/usr/bin/env node' } : undefined,
      entry.to,
    );
  }
});

/** A package taken from its maker's own site rather than npm: an HTTPS
 *  tarball whose name says its exact version. */
const TARBALL = /^https:\/\/[a-z0-9.-]+\/[\w./-]+-(\d+\.\d+\.\d+)\.tgz$/;

test('every package version is pinned exactly', () => {
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  const lock = JSON.parse(
    readFileSync(path.join(root, 'package-lock.json'), 'utf8'),
  ) as {
    packages: Record<
      string,
      { version?: string; resolved?: string; integrity?: string }
    >;
  };
  for (const [name, version] of Object.entries(all)) {
    const tarball = TARBALL.exec(version);
    if (!tarball) {
      assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is not pinned`);
      continue;
    }
    // One by its address is pinned by what the lockfile holds of it: the
    // same address, its version, and the hash its bytes must have.
    const locked = lock.packages[`node_modules/${name}`];
    assert.ok(locked, `${name} is not in the lockfile`);
    assert.equal(locked.resolved, version, `${name} is locked elsewhere`);
    assert.equal(locked.version, tarball[1], `${name} is another version`);
    assert.match(
      locked.integrity ?? '',
      /^sha512-[A-Za-z0-9+/]{86}==$/,
      `${name} has no hash to be checked against`,
    );
  }
});

test('the bundle is CommonJS for Node, and leaves Electron out', () => {
  for (const entry of ENTRIES) {
    const options = bundleOptions(root, entry);
    assert.equal(options.format, 'cjs');
    assert.equal(options.platform, 'node');
    assert.ok(options.external?.includes('electron'));
    assert.ok(options.outfile?.startsWith(path.join(root, 'dist') + path.sep));
  }
});

test('an entry may not write outside dist', () => {
  for (const to of ['../core.js', '../../x.js', '/tmp/core.js', '.']) {
    assert.throws(() => bundleOptions(root, { from: 'src/index.ts', to }));
  }
});

test('an asset may not be copied outside dist', () => {
  const dist = path.join(root, 'dist');
  for (const to of ['../x', '../../package.json', '/tmp/x', '.', 'a/../../x']) {
    assert.throws(() => insideDist(dist, to), to);
  }
  for (const asset of ASSETS) {
    assert.ok(insideDist(dist, asset.to).startsWith(dist + path.sep));
  }
});

test('the core and every worker it starts are built, by the names it uses', () => {
  assert.deepEqual(
    ENTRIES.map((entry) => entry.to),
    [
      'core.js',
      'main.js',
      'client.js',
      'pdf-worker.cjs',
      'image-worker.cjs',
      SHEET_WORKER_FILE,
      'translation-worker.cjs',
      'pandoc-worker.cjs',
      INDEX_WORKER_FILE,
      WRITER_THREAD_FILE,
      'launcher-test-server.js',
    ],
  );
  for (const entry of ENTRIES) {
    const options = bundleOptions(root, entry);
    assert.ok(options.external?.includes('sharp'));
    assert.ok(options.external?.includes('mupdf'));
  }
});

test('only the core’s own process loads the core beside it; the rest carry what they use', () => {
  for (const entry of ENTRIES) {
    const plugins = (bundleOptions(root, entry).plugins ?? []).map(
      (plugin) => plugin.name,
    );
    assert.equal(
      plugins.includes('core-beside'),
      entry.to === 'main.js',
      entry.to,
    );
  }
});

test('only a build the release asks for is official', () => {
  assert.equal(officialBuild({ OFFLANE_OFFICIAL_BUILD: '1' }), true);
  for (const value of [undefined, '', '0', 'true', 'yes', ' 1']) {
    assert.equal(officialBuild({ OFFLANE_OFFICIAL_BUILD: value }), false);
  }
  const [core] = ENTRIES;
  assert.deepEqual(bundleOptions(root, core, undefined, {}).define, {
    __OFFLANE_OFFICIAL_BUILD__: 'false',
  });
  assert.deepEqual(
    bundleOptions(root, core, undefined, { OFFLANE_OFFICIAL_BUILD: '1' })
      .define,
    { __OFFLANE_OFFICIAL_BUILD__: 'true' },
  );
});

test('the zip reader is bundled without the call Node warns of', () => {
  // The reader as it is installed: its one old call is the one changed.
  const source = readFileSync(
    path.join(root, 'node_modules', 'fd-slicer', 'index.js'),
    'utf8',
  );
  const built = withoutOldBuffer(source);
  assert.ok(!/\bnew Buffer\(/.test(built));
  assert.equal(built.split('Buffer.alloc(toRead)').length, 2);
  assert.equal(
    built.replace('Buffer.alloc(toRead)', 'new Buffer(toRead)'),
    source,
  );
  // A reader that changed stops the build rather than going out unlooked at.
  assert.throws(() => withoutOldBuffer('var buffer = Buffer.alloc(toRead);'));
  assert.throws(() =>
    withoutOldBuffer('new Buffer(toRead); new Buffer(toRead);'),
  );
  assert.throws(() => withoutOldBuffer('new Buffer(toRead); new Buffer(n);'));
});
