// SPDX-License-Identifier: GPL-3.0-or-later
// What the published package holds and how it is built: the app reaches the
// core only through these entry points, so a change to them is a change to
// what every client gets.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';

import { bundleOptions, ENTRIES } from '../scripts/build';

const root = path.resolve(__dirname, '..');
const pkg = JSON.parse(
  readFileSync(path.join(root, 'package.json'), 'utf8'),
) as {
  name: string;
  license: string;
  version: string;
  exports: Record<string, string | null>;
  files: string[];
  dependencies?: Record<string, string>;
  devDependencies: Record<string, string>;
};

test('the package is offlane-core, under the GPL', () => {
  assert.equal(pkg.name, 'offlane-core');
  assert.equal(pkg.license, 'GPL-3.0-or-later');
});

test('it exports shared, tools’ pure files and dist, and nothing else', () => {
  assert.deepEqual(pkg.exports, {
    './shared': './shared/index.ts',
    './shared/*': './shared/*.ts',
    './tools/backend': null,
    './tools/*/handler': null,
    './tools/*': './tools/*.ts',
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

test('the first release, with the shared types and the catalogue', () => {
  assert.match(pkg.version, /^[1-9]\d*\.\d+\.\d+$/);
});

test('it publishes only shared, tools and dist', () => {
  assert.deepEqual([...pkg.files].sort(), ['dist/', 'shared/', 'tools/']);
});

test('every package version is pinned exactly', () => {
  const all = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const [name, version] of Object.entries(all)) {
    assert.match(version, /^\d+\.\d+\.\d+$/, `${name} is not pinned`);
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
