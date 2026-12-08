// SPDX-License-Identifier: GPL-3.0-or-later
// Pad as methods: only Offlane's own app reaches them, anything more than a
// call takes is refused before the store sees it, and a page and its
// pictures go through them whole.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { LauncherDatabase } from '../../../src/launcher/database';
import type { KeySealer } from '../../../src/launcher/db';
import { addPadMethods } from '../../../src/methods/pad';
import { Pad } from '../../../src/pad/pages';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import {
  MAX_PAD_PICTURE_PART,
  type PadList,
  type PadPage,
} from '../../../shared/launcher/pad';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'pad-methods-')));
after(() => rmSync(root, { recursive: true, force: true }));
let dirs = 0;

const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(text).reverse(),
  decrypt: async (data) => Buffer.from(data).reverse().toString(),
};

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
  owner = principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
): CallContext & { sent: Uint8Array[] } => {
  const sent: Uint8Array[] = [];
  return {
    principal,
    scopes: held,
    owner,
    signal: new AbortController().signal,
    audit: () => {},
    binary: (bytes) => void sent.push(bytes),
    sent,
  };
};

const app = context({ kind: 'app' });

function setUp() {
  const dir = path.join(root, String((dirs += 1)));
  const pad = new Pad({ database: new LauncherDatabase({ dir, sealer }), dir });
  const registry = new Registry({ hidden: [] });
  addPadMethods(registry, { pad });
  const call = async <T>(name: string, params?: unknown, ctx = app) => {
    const outcome = await registry.call(name, ctx, params);
    assert.ok('result' in outcome, `${name}: ${JSON.stringify(outcome)}`);
    return outcome.result as T;
  };
  return { pad, registry, call };
}

const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.alloc(MAX_PAD_PICTURE_PART + 10, 3),
]);

describe('Pad as methods', () => {
  test('make, change, list, search and bin a page', async () => {
    const { call } = setUp();
    const made = await call<PadPage>('pad.create', {
      text: '# Plans\nsee Sam',
    });
    assert.equal(made.title, 'Plans');
    const changed = await call<PadPage>('pad.update', {
      id: made.id,
      text: '# Plans\nsee Alex',
      updated: made.updated,
    });
    assert.equal(changed.preview, 'see Alex');
    assert.equal(
      (await call<PadPage>('pad.get', { id: made.id })).text,
      '# Plans\nsee Alex',
    );
    await call('pad.pin', { id: made.id, pinned: true });
    const list = await call<PadList>('pad.list', { limit: 10 });
    assert.deepEqual(
      list.pages.map(({ id, pinned }) => [id, pinned]),
      [[made.id, true]],
    );
    const found = await call<PadList>('pad.search', { query: 'alex' });
    assert.deepEqual(
      found.pages.map(({ id }) => id),
      [made.id],
    );
    await call('pad.remove', { id: made.id });
    assert.equal(
      (await call<PadList>('pad.list', { bin: true })).pages.length,
      1,
    );
    await call('pad.restore', { id: made.id });
    await call('pad.remove', { id: made.id });
    assert.deepEqual(await call('pad.emptyBin'), { deleted: 1 });
    assert.deepEqual(await call<PadList>('pad.list'), {
      pages: [],
      next: null,
    });
  });

  test('send a picture in parts, and give it back as one binary frame', async () => {
    const { call } = setUp();
    const page = await call<PadPage>('pad.create', { text: 'x' });
    const { upload } = await call<{ upload: string }>('pad.pictureStart', {
      page: page.id,
      type: 'image/png',
      size: PNG.length,
    });
    await call('pad.picturePart', {
      upload,
      data: PNG.subarray(0, MAX_PAD_PICTURE_PART).toString('base64'),
    });
    const { received } = await call<{ received: number }>('pad.picturePart', {
      upload,
      data: new Uint8Array(PNG.subarray(MAX_PAD_PICTURE_PART)),
    });
    assert.equal(received, PNG.length);
    const picture = await call<{ id: string; ref: string }>(
      'pad.pictureFinish',
      { upload },
    );
    const ctx = context({ kind: 'app' });
    const answer = await call('pad.picture', { id: picture.id }, ctx);
    assert.deepEqual(answer, {
      binary: true,
      type: 'image/png',
      size: PNG.length,
    });
    assert.deepEqual(Buffer.from(ctx.sent[0]), PNG);
  });

  test('a picture is added to only on the connection that started it', async () => {
    const { call, registry } = setUp();
    const page = await call<PadPage>('pad.create', { text: 'x' });
    const { upload } = await call<{ upload: string }>('pad.pictureStart', {
      page: page.id,
      type: 'image/png',
      size: 9,
    });
    const other = context({ kind: 'app' }, undefined, localOwner(2));
    const outcome = await registry.call('pad.picturePart', other, {
      upload,
      data: 'AAAA',
    });
    assert.ok('error' in outcome);
    assert.match(outcome.error.message, /isn’t being added/);
  });

  test('are refused to anyone but the app, even one handed every scope', async () => {
    const { registry, call } = setUp();
    const made = await call<PadPage>('pad.create', { text: 'private' });
    assert.equal(grantableScopes.includes('launcher'), false);
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      scopesFor({ kind: 'grant', grant: 'g1', name: 'An AI App' }, [...scopes]),
    );
    const cli = context(
      { kind: 'grant', grant: 'g2', name: 'Command Line' },
      new Set(grantableScopes),
    );
    const short = context({ kind: 'app' }, new Set(['settings']));
    for (const ctx of [grant, cli, short]) {
      for (const name of registry.names()) {
        const outcome = await registry.call(name, ctx, { id: made.id });
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    // Nothing was changed by any of them.
    assert.equal((await call<PadList>('pad.list')).pages.length, 1);
  });

  test('refuse anything more than a call takes, before the store sees it', async () => {
    const { registry, call } = setUp();
    const made = await call<PadPage>('pad.create', { text: 'x' });
    for (const [name, params] of [
      ['pad.list', { bin: 'yes' }],
      ['pad.list', { limit: 0 }],
      ['pad.list', { limit: 10_000 }],
      ['pad.list', { cursor: 'x'.repeat(100) }],
      ['pad.list', { more: 1 }],
      ['pad.search', { query: 'q'.repeat(600) }],
      ['pad.search', {}],
      ['pad.get', { id: '../launcher.db' }],
      ['pad.get', { id: made.id, more: 1 }],
      ['pad.get', [made.id]],
      ['pad.create', { text: 42 }],
      ['pad.create', { text: 'x', title: 7 }],
      ['pad.update', { id: made.id, text: 'x', updated: 'now' }],
      ['pad.pin', { id: made.id, pinned: 1 }],
      ['pad.emptyBin', { all: true }],
      ['pad.pictureStart', { page: made.id, type: 'image/png', size: -1 }],
      ['pad.pictureStart', { page: made.id, type: 'image/png', size: 1.5 }],
      ['pad.picturePart', { upload: made.id, data: 'not base64!' }],
      ['pad.picturePart', { upload: made.id, data: 'A'.repeat(800_000) }],
      ['pad.picture', { id: 'nope' }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok(
        'error' in outcome,
        `${name} ${JSON.stringify(params).slice(0, 80)}`,
      );
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.equal((await call<PadPage>('pad.get', { id: made.id })).text, 'x');
  });

  test('say why in plain words, with no path in what they say', async () => {
    const { registry } = setUp();
    const outcome = await registry.call('pad.get', app, { id: '0'.repeat(32) });
    assert.ok('error' in outcome);
    assert.equal(outcome.error.message, 'That page isn’t there any more');
  });
});
