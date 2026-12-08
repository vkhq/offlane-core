// SPDX-License-Identifier: GPL-3.0-or-later
// Tweaks as methods: only Offlane's own clients reach them, and anything
// but a well-formed change is refused before a tweak is looked at.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { addTweaksMethods } from '../../../src/methods/tweaks';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import type { TweakChange, TweakRow } from '../../../shared/tweaks/types';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner: principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
  signal: new AbortController().signal,
  audit: () => {},
  binary: () => {},
});

const row = (id: string, on: boolean): TweakRow => ({
  id,
  group: 'everyday',
  title: 'A Tweak',
  detail: 'Does a thing.',
  needs: [],
  on,
  running: on,
  missing: [],
  values: {},
});

function setUp() {
  const asked: TweakChange[] = [];
  let lists = 0;
  const registry = new Registry({ hidden: [] });
  addTweaksMethods(registry, {
    tweaks: {
      list: async () => {
        lists += 1;
        return [row('tidy-links', false)];
      },
      set: async (change) => {
        asked.push(change);
        return row(change.id, change.on);
      },
    },
  });
  return { registry, asked, lists: () => lists };
}

const app = context({ kind: 'app' });

describe('tweaks methods', () => {
  test('list and change tweaks for the app', async () => {
    const { registry, asked } = setUp();
    const listed = await registry.call('tweaks.list', app, undefined);
    assert.ok('result' in listed);
    assert.deepEqual(listed.result, { tweaks: [row('tidy-links', false)] });
    const set = await registry.call('tweaks.set', app, {
      id: 'tidy-links',
      on: true,
    });
    assert.ok('result' in set);
    assert.deepEqual(asked, [{ id: 'tidy-links', on: true }]);
  });

  test('are refused to every grant, even one handed every scope', async () => {
    const { registry, asked, lists } = setUp();
    assert.equal(grantableScopes.includes('settings'), false);
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      scopesFor({ kind: 'grant', grant: 'g1', name: 'An AI App' }, [...scopes]),
    );
    const cli = context(
      { kind: 'grant', grant: 'g2', name: 'Command Line' },
      new Set(grantableScopes),
    );
    const short = context({ kind: 'app' }, new Set(['launcher']));
    for (const ctx of [grant, cli, short]) {
      for (const name of ['tweaks.list', 'tweaks.set']) {
        const outcome = await registry.call(name, ctx, {
          id: 'tidy-links',
          on: true,
        });
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    assert.deepEqual(asked, []);
    assert.equal(lists(), 0);
  });

  test('refuse anything but a well-formed change, before a tweak is looked at', async () => {
    const { registry, asked, lists } = setUp();
    for (const [name, params] of [
      ['tweaks.list', { more: 1 }],
      ['tweaks.set', undefined],
      ['tweaks.set', { id: 'tidy-links' }],
      ['tweaks.set', { id: 'tidy-links', on: 1 }],
      ['tweaks.set', { id: '../tweaks', on: true }],
      ['tweaks.set', { id: 'tidy-links', on: true, as: 'root' }],
      ['tweaks.set', { id: 'tidy-links', on: true, options: { a: {} } }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
    assert.equal(lists(), 0);
  });
});
