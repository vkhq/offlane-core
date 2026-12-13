// SPDX-License-Identifier: GPL-3.0-or-later
// The Notes Folder as methods: only Offlane's own app reaches them, and
// every argument is checked for its shape before anything is done.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addNotesMethods,
  notesMethods,
  type NotesMethodsDeps,
} from '../../../src/methods/notes';
import { NOTES_WORDS, NotesError } from '../../../src/notes/folder';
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

const names = ['notes.state', 'notes.choose', 'notes.add'];

function fakeNotes() {
  const asked: [string, unknown[]][] = [];
  const notes = {
    state: async () => {
      asked.push(['state', []]);
      return {
        folder: null,
        pattern: 'YYYY-MM-DD',
        today: null,
        problem: null,
      };
    },
    choose: async (...args: unknown[]) => {
      asked.push(['choose', args]);
      return {
        folder: args[0],
        pattern: 'YYYY-MM-DD',
        today: 'x.md',
        problem: null,
      };
    },
    add: async (...args: unknown[]) => {
      asked.push(['add', args]);
      if (args[0] === 'off') throw new NotesError('off');
      return { name: '2026-12-13.md', at: 1 };
    },
  } as unknown as NotesMethodsDeps['notes'];
  const registry = new Registry({ hidden: [] });
  addNotesMethods(registry, { notes });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = notesMethods({ notes: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods)
      assert.equal(scope, 'launcher', name);
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeNotes();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, {
        text: 'x',
        folder: '/',
      });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });
});

describe('what they do', () => {
  test('a line added, and one refused in words', async () => {
    const { registry, asked } = fakeNotes();
    const added = await registry.call('notes.add', app, { text: 'hello' });
    assert.deepEqual('result' in added && added.result, {
      added: { name: '2026-12-13.md', at: 1 },
    });
    const off = await registry.call('notes.add', app, { text: 'off' });
    assert.ok('error' in off);
    assert.equal(off.error.message, NOTES_WORDS.off);
    const chosen = await registry.call('notes.choose', app, { folder: null });
    assert.ok('result' in chosen);
    assert.deepEqual(asked.at(-1), ['choose', [null, undefined]]);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeNotes();
    const bad: [string, unknown][] = [
      ['notes.state', { folder: '/x' }],
      ['notes.state', []],
      ['notes.choose', {}],
      ['notes.choose', { folder: 7 }],
      ['notes.choose', { folder: '/x', pattern: 5 }],
      ['notes.choose', { folder: '/x', pattern: 'x'.repeat(65) }],
      ['notes.choose', { folder: '/x', real: '/y' }],
      ['notes.add', {}],
      ['notes.add', { text: ['x'] }],
      ['notes.add', { text: 'x', name: '../a.md' }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
