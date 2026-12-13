// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import sharp from 'sharp';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import type { ImageRunner } from '../../../src/images/pool';
import type { OsImage } from '../../../src/images/os-image';
import { processImage } from '../../../src/images/work';
import {
  addPictureMethods,
  picturesToShow,
} from '../../../src/methods/pictures';
import { ownerKey } from '../../../shared/core/owner';
import { scopesFor, type Principal } from '../../../shared/core/principal';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pictures-')));
after(() => rmSync(root, { recursive: true, force: true }));

const noOs = { available: () => false } as unknown as OsImage;

/** The image worker's own work, in this process, counted. */
function worker() {
  let runs = 0;
  const runner = {
    run: (job: Parameters<ImageRunner['run']>[0]) => {
      runs++;
      return processImage(job, { os: noOs });
    },
  } as unknown as ImageRunner;
  return { runner: () => runner, runs: () => runs };
}

const blank = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: '#0a0' } });

const cacheOf = (name: string) => path.join(root, name);

describe('the picture an editor shows', () => {
  test('is the file itself when a page can draw it', async () => {
    const { runner, runs } = worker();
    const show = picturesToShow({ cacheDir: cacheOf('a'), runner });
    for (const [format, type] of [
      ['png', 'image/png'],
      ['jpeg', 'image/jpeg'],
      ['webp', 'image/webp'],
    ] as const) {
      // Named as nothing in particular: what it is comes from its bytes.
      const file = path.join(root, `shot-${format}`);
      await blank(30, 20).toFormat(format).toFile(file);
      assert.deepEqual(await show(file), { path: file, type });
    }
    assert.equal(runs(), 0);
  });

  test('is an upright PNG made once when it can’t', async () => {
    const { runner, runs } = worker();
    const cacheDir = cacheOf('b');
    const show = picturesToShow({ cacheDir, runner });
    const file = path.join(root, 'scan.tiff');
    await blank(30, 20).withMetadata({ orientation: 6 }).tiff().toFile(file);
    const [one, two] = await Promise.all([show(file), show(file)]);
    assert.equal(one.type, 'image/png');
    assert.notEqual(one.path, file);
    assert.deepEqual(one, two);
    const { width, height, orientation } = await sharp(one.path).metadata();
    assert.deepEqual([width, height], [20, 30]);
    assert.ok(orientation === undefined || orientation === 1);
    assert.deepEqual(await show(file), one);
    assert.equal(runs(), 1);
    // Nothing of the work is left beside it.
    assert.deepEqual(readdirSync(cacheDir), [path.basename(one.path)]);

    // A file that changed is made again.
    utimesSync(file, new Date(), new Date(Date.now() + 5000));
    assert.notEqual((await show(file)).path, one.path);
    assert.equal(runs(), 2);
  });

  test('says why when it isn’t a picture, and leaves nothing', async () => {
    const { runner } = worker();
    const cacheDir = cacheOf('c');
    const show = picturesToShow({ cacheDir, runner });
    const file = path.join(root, 'notes.txt');
    writeFileSync(file, 'hello');
    await assert.rejects(show(file), /isn’t an image/);
    assert.deepEqual(readdirSync(cacheDir), []);
  });
});

describe('media.picture', () => {
  const registry = new Registry({ hidden: [root] });
  const shot = path.join(root, 'shot.png');
  addPictureMethods(registry, {
    fileOfToken: (token) => (token === 'tok' ? shot : null),
    queue: { outputsOf: () => [], ownerOf: () => undefined },
    download: () => undefined,
    cacheDir: cacheOf('d'),
    runner: worker().runner,
  });
  const call = (principal: Principal, params: unknown) => {
    const ctx: CallContext = {
      principal,
      scopes: scopesFor(principal),
      owner: ownerKey('c1', '1'),
      signal: new AbortController().signal,
      audit: () => {},
    };
    return registry.call('media.picture', ctx, params);
  };

  test('answers a file the app holds, by its token', async () => {
    await blank(30, 20).png().toFile(shot);
    assert.deepEqual(
      await call({ kind: 'app' }, { media: { source: 'file', token: 'tok' } }),
      { result: { path: shot, type: 'image/png' } },
    );
  });

  test('refuses a token it doesn’t know, a path, and nothing', async () => {
    for (const params of [
      { media: { source: 'file', token: 'other' } },
      { media: { source: 'file', path: shot } },
      { media: shot },
      null,
    ]) {
      assert.ok('error' in (await call({ kind: 'app' }, params)));
    }
  });
});
