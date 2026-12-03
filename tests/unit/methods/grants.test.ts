// SPDX-License-Identifier: GPL-3.0-or-later
// Grants as methods: only Offlane's own app may manage them, never an AI
// app or a launcher, however a call was made; a key comes back only from
// making a grant or giving it a new key; and what a caller sends is checked
// before the store sees it.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { GrantStore } from '../../../src/grants/store';
import { addGrantMethods } from '../../../src/methods/grants';
import { errorCodes } from '../../../shared/core/errors';
import type { GrantView, GrantWithKey } from '../../../shared/core/grants';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'grant-methods-')));
after(() => rmSync(root, { recursive: true, force: true }));

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });

let count = 0;
function made() {
  const store = new GrantStore({
    file: path.join(root, `u${(count += 1)}`, 'core', 'grants.json'),
    knownTool: (id) => id === 'trim-video',
    log: () => {},
    sweepMs: 0,
  });
  const registry = new Registry({ hidden: [root] });
  addGrantMethods(registry, { store });
  return { store, registry };
}

async function ok<T>(
  registry: Registry,
  name: string,
  params: unknown,
  ctx = app,
): Promise<T> {
  const outcome = await registry.call(name, ctx, params);
  assert.ok('result' in outcome, JSON.stringify(outcome));
  return outcome.result as T;
}

const names = [
  'grants.create',
  'grants.list',
  'grants.revoke',
  'grants.rotate',
  'grants.update',
];

describe('grants as methods', () => {
  test('are these, each needing grants.manage', () => {
    const { registry } = made();
    assert.deepEqual(registry.names(), names);
  });

  test('let the app make, list, change, revoke and give a new key', async () => {
    const { registry, store } = made();
    const made1 = await ok<GrantWithKey>(registry, 'grants.create', {
      name: 'Claude',
      tools: ['trim-video'],
      folders: ['/Users/a/Movies'],
    });
    assert.equal(store.verifyKey(made1.key)?.id, made1.grant.id);
    const listed = await ok<GrantView[]>(registry, 'grants.list', undefined);
    assert.deepEqual(
      listed.map((each) => each.id),
      [made1.grant.id],
    );
    const changed = await ok<GrantView>(registry, 'grants.update', {
      id: made1.grant.id,
      scopes: ['catalog.read'],
    });
    assert.deepEqual(changed.scopes, ['catalog.read']);
    const rotated = await ok<GrantWithKey>(registry, 'grants.rotate', {
      id: made1.grant.id,
    });
    assert.equal(store.verifyKey(made1.key), null);
    assert.equal(store.verifyKey(rotated.key)?.id, made1.grant.id);
    const revoked = await ok<GrantView>(registry, 'grants.revoke', {
      id: made1.grant.id,
    });
    assert.ok(revoked.revokedAt !== null);
    assert.equal(store.verifyKey(rotated.key), null);
  });

  test('give a key only from create and rotate', async () => {
    const { registry } = made();
    const { grant, key } = await ok<GrantWithKey>(registry, 'grants.create', {
      name: 'Claude',
    });
    const answers = [
      await ok(registry, 'grants.list', {}),
      await ok(registry, 'grants.update', { id: grant.id, name: 'Claude 2' }),
      await ok(registry, 'grants.revoke', { id: grant.id }),
    ];
    for (const answer of answers) {
      const text = JSON.stringify(answer);
      assert.ok(!text.includes('olk_'), text);
      assert.ok(!text.includes(key.slice(4)), text);
      assert.ok(!text.includes('keyHash'), text);
    }
  });

  test('are refused to an AI app, even one handed every scope', async () => {
    const { registry, store } = made();
    const { grant } = store.create(store.parseDraft({ name: 'Claude' }));
    const ai = context({ kind: 'grant', grant: grant.id, name: 'Claude' });
    const handed = context(
      { kind: 'grant', grant: grant.id, name: 'Claude' },
      new Set(scopes),
    );
    const launcher = context({ kind: 'launcher' }, new Set(scopes));
    for (const ctx of [ai, handed, launcher]) {
      for (const name of names) {
        const outcome = await registry.call(name, ctx, { id: grant.id });
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    // Nothing changed for being asked.
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].revokedAt, null);
    assert.equal(store.active(grant.id)?.keyHint, grant.keyHint);
  });

  test('an app without grants.manage is refused too', async () => {
    const { registry } = made();
    const held = new Set(scopesFor({ kind: 'app' }));
    held.delete('grants.manage');
    const outcome = await registry.call(
      'grants.list',
      context({ kind: 'app' }, held),
      undefined,
    );
    assert.ok('error' in outcome);
    assert.equal(outcome.error.code, errorCodes.forbidden);
  });

  test('refuse params that aren’t exactly what each takes', async () => {
    const { registry, store } = made();
    const { grant } = store.create(store.parseDraft({ name: 'Claude' }));
    for (const [name, params] of [
      ['grants.list', { all: true }],
      ['grants.list', []],
      ['grants.create', { name: 'A', keyHash: 'f'.repeat(64) }],
      ['grants.create', { name: 'B', scopes: ['launcher'] }],
      ['grants.create', { name: 'C', scopes: ['grants.manage'] }],
      ['grants.create', { name: 'D', tools: ['record-audio-x'] }],
      ['grants.create', { name: '../E' }],
      ['grants.create', 'F'],
      ['grants.update', { id: grant.id, revokedAt: null }],
      ['grants.update', { id: grant.id, keyHash: 'f'.repeat(64) }],
      ['grants.update', { id: grant.id, scopes: ['history'] }],
      ['grants.update', { id: 'nope', name: 'G' }],
      ['grants.update', { name: 'G' }],
      ['grants.revoke', { id: grant.id, now: 1 }],
      ['grants.revoke', { id: [grant.id] }],
      ['grants.revoke', grant.id],
      ['grants.rotate', {}],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.ok(
        outcome.error.code === errorCodes.badParams ||
          outcome.error.code === errorCodes.failed,
        `${name} ${JSON.stringify(params)}`,
      );
    }
    // Nothing was made, changed or revoked by them.
    assert.equal(store.list().length, 1);
    assert.equal(store.list()[0].name, 'Claude');
    assert.equal(store.list()[0].revokedAt, null);
  });

  test('say plainly when there’s no such app', async () => {
    const { registry } = made();
    const outcome = await registry.call('grants.revoke', app, {
      id: 'grt_0000000000000000',
    });
    assert.deepEqual(outcome, {
      error: {
        code: errorCodes.failed,
        message: 'There’s no such connected app.',
      },
    });
  });
});
