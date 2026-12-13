// SPDX-License-Identifier: GPL-3.0-or-later
// Break nudges as methods: only Offlane's own app reaches them, and every
// argument is checked before anything is done.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addBreakMethods,
  breakMethods,
  type BreakMethodsDeps,
} from '../../../src/methods/breaks';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';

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

const names = ['breaks.state', 'breaks.set', 'breaks.later', 'breaks.skip'];

function fakeBreaks() {
  const asked: [string, unknown[]][] = [];
  const state = { settings: { v: 1, on: false }, workingMs: null };
  const breaks = {
    state: async () => {
      asked.push(['state', []]);
      return state;
    },
    set: async (...args: unknown[]) => {
      asked.push(['set', args]);
      return state;
    },
    later: () => void asked.push(['later', []]),
    skip: () => void asked.push(['skip', []]),
  } as unknown as BreakMethodsDeps['breaks'];
  const registry = new Registry({ hidden: [] });
  addBreakMethods(registry, { breaks });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the settings scope, which no grant holds', () => {
    const methods = breakMethods({ breaks: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'settings', name);
    }
    assert.equal(grantableScopes.includes('settings'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeBreaks();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { on: true });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });
});

describe('what they do', () => {
  test('a change, Later and Skip, each answered with the state', async () => {
    const { registry, asked } = fakeBreaks();
    const set = await registry.call('breaks.set', app, {
      on: true,
      workMinutes: 25,
    });
    assert.ok('result' in set);
    assert.deepEqual(asked[0], ['set', [{ on: true, workMinutes: 25 }]]);
    for (const name of ['breaks.later', 'breaks.skip', 'breaks.state']) {
      const outcome = await registry.call(name, app, {});
      assert.ok('result' in outcome, name);
    }
    assert.deepEqual(
      asked.map(([name]) => name),
      ['set', 'later', 'state', 'skip', 'state', 'state'],
    );
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeBreaks();
    const bad: [string, unknown][] = [
      ['breaks.state', { all: true }],
      ['breaks.later', { minutes: 5 }],
      ['breaks.skip', []],
      ['breaks.set', { on: 'yes' }],
      ['breaks.set', { workMinutes: 1 }],
      ['breaks.set', { laterMinutes: 1000 }],
      ['breaks.set', { v: 2 }],
      ['breaks.set', []],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
