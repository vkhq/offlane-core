// SPDX-License-Identifier: GPL-3.0-or-later
// Today as methods: only Offlane's own app reaches them, every argument is
// checked for its shape, and only `today.allowReminders` asks.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addTodayMethods,
  todayMethods,
  type TodayMethodsDeps,
} from '../../../src/methods/today';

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

const names = [
  'today.day',
  'today.allowReminders',
  'today.tick',
  'today.moveToTomorrow',
  'today.focus',
];

function setUp() {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = undefined) =>
    (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const today = {
    day: note('day', Promise.resolve({ day: '2026-12-14' })),
    allowReminders: note('allowReminders', Promise.resolve('allowed')),
    tick: note('tick', Promise.resolve()),
    moveToTomorrow: note('moveToTomorrow', Promise.resolve()),
    focus: note('focus', 'Work session until 10:00'),
  } as unknown as TodayMethodsDeps['today'];
  const registry = new Registry({ hidden: [] });
  addTodayMethods(registry, { today });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = todayMethods({ today: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods)
      assert.equal(scope, 'launcher', name);
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = setUp();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { id: 'R1' });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });
});

describe('what they do', () => {
  test('each passes on what it was given, checked', async () => {
    const { registry, asked } = setUp();
    for (const [name, params] of [
      ['today.day', {}],
      ['today.tick', { id: 'R1' }],
      ['today.tick', { id: 'R1', done: false }],
      ['today.moveToTomorrow', { id: 'R1' }],
      ['today.focus', { reminder: 'R1' }],
      ['today.focus', { gapStart: 1_800_000_000_000 }],
      ['today.allowReminders', {}],
    ] as const) {
      const outcome = await registry.call(name, app, params);
      assert.ok('result' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(
      asked.map(([name, args]) => [name, args.slice(0, 2)]),
      [
        ['day', [asked[0][1][0]]],
        ['tick', ['R1', true]],
        ['tick', ['R1', false]],
        ['moveToTomorrow', ['R1', asked[3][1][1]]],
        ['focus', [{ reminder: 'R1' }]],
        ['focus', [{ gapStart: 1_800_000_000_000 }]],
        ['allowReminders', [asked[6][1][0]]],
      ],
    );
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = setUp();
    const bad: [string, unknown][] = [
      ['today.day', { all: true }],
      ['today.allowReminders', { ask: true }],
      ['today.tick', {}],
      ['today.tick', { id: 7 }],
      ['today.tick', { id: 'R1', done: 'yes' }],
      ['today.tick', { id: 'x'.repeat(300) }],
      ['today.tick', { id: 'R\u00001' }],
      ['today.moveToTomorrow', { id: 'R1', day: '2026-12-20' }],
      ['today.focus', {}],
      ['today.focus', { reminder: 'R1', gapStart: 5 }],
      ['today.focus', { gapStart: -1 }],
      ['today.focus', { gapStart: 1.5 }],
      ['today.focus', { reminder: 'R1', length: 3_600_000 }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(asked, []);
  });
});
