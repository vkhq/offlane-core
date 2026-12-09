// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy as methods: only Offlane's own app reaches them, anything more
// than a call takes is refused before a part sees it, and each call reaches
// the part it names with what was asked.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addTidyMethods,
  type TidyMethodsDeps,
} from '../../../src/methods/tidy';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import {
  grantableScopes,
  type Scope,
  scopes,
} from '../../../shared/core/scopes';
import { TIDY_METHODS } from '../../../shared/tidy/api';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
  owner = principal.kind === 'app' ? localOwner(1) : ownerKey('c1', '0'),
): CallContext => ({
  principal,
  scopes: held,
  owner,
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });

const moved = {
  moved: 0,
  left: 0,
  bytes: 0,
  text: 'Nothing was moved to the Trash.',
};

/** Parts that write down what they were asked. */
function setUp() {
  const asked: [string, unknown][] = [];
  const note =
    <T>(name: string, answer: T) =>
    (arg?: unknown) => {
      asked.push([name, arg]);
      return answer;
    };
  const tidy = {
    disk: {
      scan: note('disk.scan', Promise.resolve({ disk: true })),
      report: note('disk.report', null),
      items: note('disk.items', { items: [], total: 0, next: null }),
      moveToTrash: note('disk.trash', Promise.resolve(moved)),
      emptyTrash: note('disk.empty', Promise.resolve()),
    },
    duplicates: {
      scan: note('dupes.scan', Promise.resolve({ dupes: true })),
      report: note('dupes.report', null),
      groups: note('dupes.groups', { groups: [], total: 0, next: null }),
      moveToTrash: note('dupes.trash', Promise.resolve(moved)),
    },
    apps: {
      scan: note('apps.scan', Promise.resolve({ apps: true })),
      report: note('apps.report', { months: 6 }),
      items: note('apps.items', { items: [], total: 0, next: null }),
      moveToTrash: note('apps.trash', Promise.resolve(moved)),
    },
  } as unknown as TidyMethodsDeps['tidy'];
  const registry = new Registry({ hidden: [] });
  addTidyMethods(registry, { tidy });
  const call = async <T>(name: string, params?: unknown, ctx = app) => {
    const outcome = await registry.call(name, ctx, params);
    assert.ok('result' in outcome, `${name}: ${JSON.stringify(outcome)}`);
    return outcome.result as T;
  };
  return { registry, call, asked };
}

describe('Disk Tidy as methods', () => {
  test('are the ones its types name', () => {
    const { registry } = setUp();
    assert.deepEqual([...registry.names()].sort(), [...TIDY_METHODS].sort());
  });

  test('reach the part each names, with what was asked', async () => {
    const { call, asked } = setUp();
    assert.deepEqual(await call('tidy.reports'), {
      disk: null,
      duplicates: null,
      apps: { months: 6 },
    });
    await call('tidy.scan', { downloadAge: 30 });
    await call('tidy.scan');
    await call('tidy.items', { rule: 'logs', offset: 4, limit: 2 });
    await call('tidy.trash', { ids: ['1-1', '1-2'] });
    await call('tidy.emptyTrash');
    await call('tidy.duplicates.scan', {
      places: ['Documents'],
      smallest: 1_000_000,
      pictures: false,
    });
    await call('tidy.duplicates.groups', { kind: 'same' });
    await call('tidy.duplicates.trash', { ids: ['2-1'] });
    await call('tidy.apps.scan', { months: 12 });
    await call('tidy.apps.items', { section: 'leftovers', limit: 10 });
    await call('tidy.apps.trash', { ids: ['3-1'] });
    assert.deepEqual(asked.slice(3), [
      ['disk.scan', { downloadAge: 30 }],
      ['disk.scan', {}],
      ['disk.items', { rule: 'logs', offset: 4, limit: 2 }],
      ['disk.trash', ['1-1', '1-2']],
      ['disk.empty', undefined],
      [
        'dupes.scan',
        { places: ['Documents'], smallest: 1_000_000, pictures: false },
      ],
      ['dupes.groups', { kind: 'same' }],
      ['dupes.trash', ['2-1']],
      ['apps.scan', { months: 12 }],
      ['apps.items', { section: 'leftovers', limit: 10 }],
      ['apps.trash', ['3-1']],
    ]);
  });

  test('are refused to anyone but the app, even one handed every scope', async () => {
    const { registry, asked } = setUp();
    assert.equal(grantableScopes.includes('launcher'), false);
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI App' },
      scopesFor({ kind: 'grant', grant: 'g1', name: 'An AI App' }, [...scopes]),
    );
    const cli = context(
      { kind: 'grant', grant: 'g2', name: 'Command Line' },
      new Set(grantableScopes),
    );
    const short = context({ kind: 'app' }, new Set(['settings', 'storage']));
    for (const ctx of [grant, cli, short]) {
      for (const name of registry.names()) {
        const outcome = await registry.call(name, ctx, { ids: ['1-1'] });
        assert.ok('error' in outcome, name);
        assert.equal(outcome.error.code, errorCodes.forbidden, name);
      }
    }
    // No part was asked anything.
    assert.deepEqual(asked, []);
  });

  test('refuse anything more than a call takes, before a part sees it', async () => {
    const { registry, asked } = setUp();
    for (const [name, params] of [
      ['tidy.reports', { all: true }],
      ['tidy.scan', { downloadAge: 'old' }],
      ['tidy.scan', { downloadAge: 1.5 }],
      ['tidy.scan', { path: '/' }],
      ['tidy.scan', ['x']],
      ['tidy.items', { rule: 7 }],
      ['tidy.items', { rule: 'x'.repeat(100) }],
      ['tidy.items', { offset: '0' }],
      ['tidy.items', { path: '/etc' }],
      ['tidy.trash', {}],
      ['tidy.trash', { ids: '1-1' }],
      ['tidy.trash', { ids: [1] }],
      ['tidy.trash', { ids: [''] }],
      ['tidy.trash', { ids: ['x'.repeat(33)] }],
      ['tidy.trash', { ids: Array.from({ length: 10_001 }, () => '1-1') }],
      ['tidy.trash', { ids: ['1-1'], paths: ['/'] }],
      ['tidy.emptyTrash', { now: true }],
      ['tidy.duplicates.scan', { places: 'Documents' }],
      ['tidy.duplicates.scan', { places: [1] }],
      [
        'tidy.duplicates.scan',
        { places: Array.from({ length: 17 }, () => 'Documents') },
      ],
      ['tidy.duplicates.scan', { pictures: 'yes' }],
      ['tidy.duplicates.scan', { smallest: -0.5 }],
      ['tidy.duplicates.groups', { kind: ['same'] }],
      ['tidy.duplicates.trash', { ids: [null] }],
      ['tidy.apps.scan', { months: '6' }],
      ['tidy.apps.scan', { months: 6, home: '/' }],
      ['tidy.apps.items', { section: {} }],
      ['tidy.apps.trash', { ids: [{}] }],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
