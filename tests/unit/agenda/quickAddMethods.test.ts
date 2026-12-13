// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add as methods: only Offlane's own app reaches them, every
// argument is checked for its shape, and only adding and `reminders.allow`
// may ask macOS anything.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { QUICK_ADD_WORDS, QuickAddError } from '../../../src/agenda/quickAdd';
import {
  addQuickAddMethods,
  quickAddMethods,
  type QuickAddMethodsDeps,
} from '../../../src/methods/quickAdd';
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

const names = [
  'quickAdd.read',
  'quickAdd.add',
  'quickAdd.undo',
  'reminders.access',
  'reminders.allow',
  'reminders.lists',
];

const TOKEN = 'ab'.repeat(16);

function fakeQuickAdd() {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = undefined) =>
    async (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const quickAdd = {
    preview: note('preview', {
      reading: null,
      kind: null,
      access: null,
      list: null,
      problem: null,
    }),
    add: async (...args: unknown[]) => {
      asked.push(['add', args]);
      if (args[0] === 'buy milk #nowhere') throw new QuickAddError('no-list');
      return { token: TOKEN, kind: 'reminder', title: 'x', where: 'Reminders' };
    },
    undo: note('undo', {
      token: TOKEN,
      kind: 'reminder',
      title: 'x',
      where: 'R',
    }),
    access: note('access', 'not-asked'),
    allow: note('allow', 'allowed'),
    reminderLists: note('lists', {
      access: 'allowed',
      lists: [],
      default: null,
    }),
  } as unknown as QuickAddMethodsDeps['quickAdd'];
  const registry = new Registry({ hidden: [] });
  addQuickAddMethods(registry, { quickAdd });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = quickAddMethods({ quickAdd: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'launcher', name);
    }
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeQuickAdd();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { junk: true });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });
});

describe('what they do', () => {
  test('reading only looks; adding passes what is attached, checked', async () => {
    const { registry, asked } = fakeQuickAdd();
    const read = await registry.call('quickAdd.read', app, {
      text: 'call Priya tomorrow 4pm',
    });
    assert.ok('result' in read);
    assert.deepEqual(asked[0][1].slice(0, 2), [
      'call Priya tomorrow 4pm',
      'auto',
    ]);
    const added = await registry.call('quickAdd.add', app, {
      text: 'read this',
      kind: 'reminder',
      attach: { text: 'Words', link: 'https://example.com' },
    });
    assert.deepEqual('result' in added && added.result, {
      added: { token: TOKEN, kind: 'reminder', title: 'x', where: 'Reminders' },
    });
    assert.deepEqual(asked[1][1].slice(0, 3), [
      'read this',
      'reminder',
      { text: 'Words', link: 'https://example.com/' },
    ]);
    // The call's own signal, so closing the connection cancels it.
    assert.ok(asked[1][1][3] instanceof AbortSignal);
  });

  test('why it couldn’t be added is said in words', async () => {
    const { registry } = fakeQuickAdd();
    const refused = await registry.call('quickAdd.add', app, {
      text: 'buy milk #nowhere',
    });
    assert.ok('error' in refused);
    assert.equal(refused.error.message, QUICK_ADD_WORDS['no-list']);
  });

  test('only allow asks; the others only look', async () => {
    const { registry, asked } = fakeQuickAdd();
    for (const name of ['reminders.access', 'reminders.lists']) {
      const outcome = await registry.call(name, app, {});
      assert.ok('result' in outcome, name);
    }
    assert.deepEqual(
      asked.map(([name]) => name),
      ['access', 'lists'],
    );
    const allowed = await registry.call('reminders.allow', app, {});
    assert.deepEqual('result' in allowed && allowed.result, {
      access: 'allowed',
    });
  });

  test('undo takes a token, never an id from Reminders', async () => {
    const { registry, asked } = fakeQuickAdd();
    const undone = await registry.call('quickAdd.undo', app, { token: TOKEN });
    assert.ok('result' in undone);
    assert.deepEqual(asked[0][1][0], TOKEN);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeQuickAdd();
    const bad: [string, unknown][] = [
      ['quickAdd.read', {}],
      ['quickAdd.read', { text: 42 }],
      ['quickAdd.read', { text: 'x'.repeat(501) }],
      ['quickAdd.read', { text: 'x', kind: 'task' }],
      ['quickAdd.read', { text: 'x', more: 1 }],
      ['quickAdd.add', { text: 'x', attach: { link: 'file:///etc/passwd' } }],
      ['quickAdd.add', { text: 'x', attach: { path: '/tmp/a' } }],
      ['quickAdd.add', { text: 'x', attach: 'words' }],
      ['quickAdd.add', { text: 'x', list: 'L-1' }],
      ['quickAdd.add', { kind: 'note' }],
      ['quickAdd.undo', {}],
      ['quickAdd.undo', { token: 'R-1' }],
      ['quickAdd.undo', { token: TOKEN.toUpperCase() }],
      ['reminders.access', { ask: true }],
      ['reminders.allow', { force: true }],
      ['reminders.lists', []],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
