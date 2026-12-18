// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's methods: only Offlane's own app may call them, as
// they name the folder's path and take its password, and every argument is
// checked before the folder's service sees it. The service is faked.
import assert from 'node:assert/strict';
import path from 'node:path';
import { before, describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { folderMethods } from '../../../src/methods/folder';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import {
  mayHold,
  type Principal,
  scopesFor,
} from '../../../shared/core/principal';
import { type Scope, scopes } from '../../../shared/core/scopes';
import { topicRules } from '../../../shared/core/topics';
import { FOLDER_TOPIC } from '../../../shared/folder/api';
import { type ApiSchema, apiSchema } from '../../../scripts/api-schema';

const context = (
  principal: Principal,
  held: ReadonlySet<Scope> = scopesFor(principal),
): CallContext => ({
  principal,
  scopes: held,
  owner:
    principal.kind === 'app' ? localOwner(1) : ownerKey('c1', principal.kind),
  signal: new AbortController().signal,
  audit: () => {},
});

const app = context({ kind: 'app' });
// Each handed every scope by mistake: the registry must still refuse.
const callers = [
  context({ kind: 'grant', grant: 'g1', name: 'An AI App' }, new Set(scopes)),
  context({ kind: 'launcher' }, new Set(scopes)),
  context({ kind: 'shortcuts' }, new Set(scopes)),
];

const NAMES = [
  'folder.state',
  'folder.choose',
  'folder.useHere',
  'folder.setPassword',
  'folder.unlock',
  'folder.saveNow',
  'folder.check',
  'folder.move',
  'folder.trashOld',
  'folder.keepOld',
  'folder.stop',
  'folder.stillNeeded',
  'folder.updateAgain',
  'folder.putBack',
];

function made() {
  const calls: unknown[][] = [];
  const answer =
    (name: string) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      return { answered: name };
    };
  const registry = new Registry({ hidden: [] });
  for (const method of folderMethods({
    folder: {
      view: () => {
        calls.push(['view']);
        return { answered: 'view' } as never;
      },
      choose: answer('choose') as never,
      useHere: answer('useHere') as never,
      setPassword: answer('setPassword') as never,
      unlock: answer('unlock') as never,
      saveNow: answer('saveNow') as never,
      check: answer('check') as never,
      move: answer('move') as never,
      trashOld: answer('trashOld') as never,
      keepOld: answer('keepOld') as never,
      stop: answer('stop') as never,
      stillNeeded: answer('stillNeeded') as never,
      updateAgain: answer('updateAgain') as never,
      putBack: answer('putBack') as never,
    },
  })) {
    registry.add(method);
  }
  return { registry, calls };
}

const errorOf = (outcome: object) => {
  assert.ok('error' in outcome, JSON.stringify(outcome));
  return outcome.error as { code: number; message: string };
};

const PARAMS: Record<string, unknown> = {
  'folder.choose': { path: '/Users/someone/Offlane', use: 'make' },
  'folder.move': { path: '/Users/someone/Moved' },
  'folder.setPassword': { password: 'correct horse battery' },
  'folder.unlock': { password: 'correct horse battery' },
};

describe('the Offlane folder as methods', () => {
  test('each needs settings, which only the app holds', () => {
    for (const method of folderMethods({ folder: {} as never })) {
      assert.ok(NAMES.includes(method.name), method.name);
      assert.equal(method.scope, 'settings', method.name);
    }
    assert.equal(folderMethods({ folder: {} as never }).length, NAMES.length);
    assert.equal(mayHold({ kind: 'app' }, 'settings'), true);
    for (const caller of callers) {
      assert.equal(mayHold(caller.principal, 'settings'), false);
    }
    // Told only to those that may ask.
    assert.equal(topicRules[FOLDER_TOPIC].scope, 'settings');
  });

  test('the app calls each, with what it gave', async () => {
    const { registry, calls } = made();
    for (const name of NAMES) {
      const outcome = await registry.call(name, app, PARAMS[name]);
      assert.ok('result' in outcome, `${name}: ${JSON.stringify(outcome)}`);
    }
    assert.deepEqual(calls, [
      ['view'],
      ['choose', '/Users/someone/Offlane', 'make'],
      ['useHere'],
      ['setPassword', 'correct horse battery'],
      ['unlock', 'correct horse battery'],
      ['saveNow'],
      ['check'],
      ['move', '/Users/someone/Moved', undefined],
      ['trashOld'],
      ['keepOld'],
      ['stop'],
      ['stillNeeded', undefined, undefined],
      ['updateAgain'],
      ['putBack'],
    ]);
  });

  test('no AI app, launcher or Shortcuts may call any', async () => {
    const { registry, calls } = made();
    for (const caller of callers) {
      for (const name of NAMES) {
        const outcome = await registry.call(name, caller, PARAMS[name]);
        assert.equal(errorOf(outcome).code, errorCodes.forbidden, name);
      }
    }
    assert.deepEqual(calls, []);
  });

  test('every argument is checked before the folder sees it', async () => {
    const { registry, calls } = made();
    const bad: [string, unknown][] = [
      ['folder.state', { extra: 1 }],
      ['folder.saveNow', { path: '/Users' }],
      ['folder.stop', []],
      ['folder.updateAgain', { to: 4 }],
      ['folder.putBack', { version: 1 }],
      ['folder.choose', {}],
      ['folder.choose', { path: 'relative/Offlane' }],
      ['folder.choose', { path: '' }],
      ['folder.choose', { path: '/Users/x\u0000/y' }],
      ['folder.choose', { path: `/${'a'.repeat(2000)}` }],
      ['folder.choose', { path: '/Users/x', use: 'delete' }],
      ['folder.choose', { path: '/Users/x', more: true }],
      ['folder.move', { path: 42 }],
      ['folder.setPassword', {}],
      ['folder.setPassword', { password: '' }],
      ['folder.setPassword', { password: 12345678 }],
      ['folder.unlock', { password: 'x'.repeat(2000) }],
      ['folder.unlock', { password: 'right', also: 'wrong' }],
      ['folder.choose', { path: '/Users/x', use: 'make', clash: 'both' }],
      ['folder.choose', { path: '/Users/x', clash: 'both' }],
      ['folder.choose', { path: '/Users/x', use: 'open', clash: 'all' }],
      ['folder.choose', { path: '/Users/x', use: 'open', setUpLike: true }],
      [
        'folder.choose',
        { path: '/Users/x', use: 'open', password: 'secret words' },
      ],
      [
        'folder.choose',
        { path: '/Users/x', use: 'open', clash: 'both', setUpLike: 'yes' },
      ],
      [
        'folder.choose',
        { path: '/Users/x', use: 'open', clash: 'both', password: '' },
      ],
      ['folder.move', { path: '/Users/x', clash: 'both' }],
      ['folder.useHere', { clash: 'every' }],
      ['folder.useHere', { setUpLike: true }],
      ['folder.useHere', { clash: 'both', password: 'secret words' }],
      ['folder.setPassword', { password: 'a new password', current: '' }],
      ['folder.setPassword', { password: 'a new password', current: 42 }],
      [
        'folder.setPassword',
        { password: 'a new password', current: 'x'.repeat(2000) },
      ],
      ['folder.setPassword', { current: 'the one it has now' }],
      // Never a path: only the place the core noted itself goes.
      ['folder.trashOld', { path: '/Users/someone/Offlane' }],
      ['folder.keepOld', { path: '/Users/someone/Offlane' }],
      ['folder.trashOld', []],
      ['folder.stillNeeded', { cursor: 5 }],
      ['folder.stillNeeded', { cursor: 'abc' }],
      ['folder.stillNeeded', { cursor: '-1' }],
      ['folder.stillNeeded', { cursor: '1234567' }],
      ['folder.stillNeeded', { limit: 0 }],
      ['folder.stillNeeded', { limit: 201 }],
      ['folder.stillNeeded', { limit: 1.5 }],
      ['folder.stillNeeded', { limit: '10' }],
      ['folder.stillNeeded', { kind: 'toolkit' }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.equal(errorOf(outcome).message, 'Invalid request', name);
    }
    assert.deepEqual(calls, []);
  });

  test('a new password is set with the current one when it was typed', async () => {
    const { registry, calls } = made();
    const outcome = await registry.call('folder.setPassword', app, {
      password: 'a brand new password',
      current: 'correct horse battery',
    });
    assert.ok('result' in outcome, JSON.stringify(outcome));
    assert.deepEqual(calls, [
      ['setPassword', 'a brand new password', 'correct horse battery'],
    ]);
  });

  test('a folder in use already is opened with the choice given', async () => {
    const { registry, calls } = made();
    const opened = await registry.call('folder.choose', app, {
      path: '/Users/someone/Offlane',
      use: 'open',
      clash: 'mac',
      setUpLike: true,
      password: 'correct horse battery',
    });
    assert.ok('result' in opened, JSON.stringify(opened));
    const used = await registry.call('folder.useHere', app, { clash: 'both' });
    assert.ok('result' in used, JSON.stringify(used));
    assert.deepEqual(calls, [
      [
        'choose',
        '/Users/someone/Offlane',
        'open',
        { clash: 'mac', setUpLike: true, password: 'correct horse battery' },
      ],
      ['useHere', { clash: 'both' }],
    ]);
  });

  test('what this Mac still needs is asked for a page at a time', async () => {
    const { registry, calls } = made();
    const page = await registry.call('folder.stillNeeded', app, {
      cursor: '50',
      limit: 25,
    });
    assert.ok('result' in page, JSON.stringify(page));
    assert.deepEqual(calls, [['stillNeeded', '50', 25]]);
  });
});

describe('the Offlane folder’s state in the API schema', () => {
  let schema: ApiSchema;
  before(() => {
    schema = apiSchema(path.resolve(__dirname, '../../..'));
  });

  test('says where results go back to on a stop, or null', () => {
    assert.deepEqual(schema.methods['folder.state'].result, {
      $ref: '#/$defs/FolderView',
    });
    const view = schema.$defs.FolderView;
    // Optional, as an older core leaves it out.
    assert.equal(view.required?.includes('resultsGoBackTo'), false);
    assert.deepEqual(view.properties?.resultsGoBackTo, {
      anyOf: [{ type: 'null' }, { $ref: '#/$defs/ResultsGoBack' }],
    });
    assert.deepEqual(schema.$defs.ResultsGoBack, {
      type: 'object',
      properties: {
        path: { type: 'string' },
        kind: { enum: ['before', 'downloads'] },
      },
      required: ['path', 'kind'],
    });
  });
});
