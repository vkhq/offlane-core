// Saved signatures as methods: only Offlane's own app may reach them, what
// a caller sends reaches the store as it came (the store checks it), and
// anything else in a call is refused.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../main/api/method';
import { Registry } from '../../../main/api/registry';
import { addSignatureMethods } from '../../../main/methods/signatures';
import type { SignatureStore } from '../../../main/pdf/signatures';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import type { SignatureList } from '../../../shared/pdf/signatures';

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
const list: SignatureList = { items: [], keeps: true, note: null };

function made() {
  const asked: [string, unknown][] = [];
  const store = {
    list: async () => {
      asked.push(['list', undefined]);
      return list;
    },
    picture: async (id: unknown) => {
      asked.push(['picture', id]);
      return 'data:image/png;base64,';
    },
    add: async (raw: unknown) => {
      asked.push(['add', raw]);
      return { id: 'a', label: 'A', kind: 'drawn' } as never;
    },
    remove: async (id: unknown) => {
      asked.push(['remove', id]);
      return list;
    },
  } as Pick<SignatureStore, 'list' | 'picture' | 'add' | 'remove'>;
  const registry = new Registry({ hidden: [] });
  addSignatureMethods(registry, { store });
  return { registry, asked };
}

describe('saved signatures as methods', () => {
  test('hand what the app sends to the store as it came', async () => {
    const { registry, asked } = made();
    const sent = { label: 'Me', kind: 'drawn', png: new Uint8Array([1]) };
    assert.deepEqual(await registry.call('signatures.list', app, undefined), {
      result: list,
    });
    await registry.call('signatures.picture', app, { id: 'x' });
    await registry.call('signatures.add', app, { signature: sent });
    await registry.call('signatures.remove', app, { id: 42 });
    assert.deepEqual(asked, [
      ['list', undefined],
      ['picture', 'x'],
      ['add', sent],
      ['remove', 42],
    ]);
  });

  test('are refused to anyone but the app, even one handed every scope', async () => {
    const { registry, asked } = made();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      new Set(scopes),
    );
    const launcher = context({ kind: 'launcher' }, new Set(scopes));
    const short = context({ kind: 'app' }, new Set(['pdf.docs']));
    for (const ctx of [grant, launcher, short]) {
      for (const name of registry.names()) {
        const outcome = await registry.call(name, ctx, { id: 'x' });
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    assert.deepEqual(asked, []);
  });

  test('refuse anything more than a call takes', async () => {
    const { registry, asked } = made();
    for (const [name, params] of [
      ['signatures.list', { id: 'x' }],
      ['signatures.picture', { id: 'x', more: 1 }],
      ['signatures.add', ['x']],
      ['signatures.remove', 'x'],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
