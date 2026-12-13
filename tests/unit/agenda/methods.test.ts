// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda as methods: only Offlane's own app reaches them, every
// argument is checked for its shape, and only `agenda.allow` asks.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import { AGENDA_WORDS, AgendaError } from '../../../src/agenda/agenda';
import {
  addAgendaMethods,
  agendaMethods,
  type AgendaMethodsDeps,
} from '../../../src/methods/agenda';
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
  'agenda.access',
  'agenda.allow',
  'agenda.calendars',
  'agenda.choose',
  'agenda.week',
  'agenda.read',
  'agenda.add',
];

function fakeAgenda() {
  const asked: [string, unknown[]][] = [];
  const note =
    (name: string, answer: unknown = undefined) =>
    async (...args: unknown[]) => {
      asked.push([name, args]);
      return answer;
    };
  const agenda = {
    access: note('access', 'not-asked'),
    allow: note('allow', 'allowed'),
    calendars: note('calendars', {
      access: 'allowed',
      calendars: [],
      chosen: null,
    }),
    choose: note('choose', ['C1']),
    week: note('week', { access: 'not-asked', events: [], next: null }),
    read: (...args: unknown[]) => {
      asked.push(['read', args]);
      return null;
    },
    add: async (...args: unknown[]) => {
      asked.push(['add', args]);
      if (args[0] === 'call Sam') throw new AgendaError('no-event');
      return { id: 'E', calendar: 'C1' };
    },
  } as unknown as AgendaMethodsDeps['agenda'];
  const registry = new Registry({ hidden: [] });
  addAgendaMethods(registry, { agenda });
  return { registry, asked };
}

describe('who may reach them', () => {
  test('every one needs the launcher scope, which no grant holds', () => {
    const methods = agendaMethods({ agenda: {} as never });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      assert.equal(scope, 'launcher', name);
    }
    assert.equal(grantableScopes.includes('launcher'), false);
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = fakeAgenda();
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
  test('only allow asks; the others only look', async () => {
    const { registry, asked } = fakeAgenda();
    for (const name of ['agenda.access', 'agenda.week', 'agenda.calendars']) {
      const outcome = await registry.call(name, app, {});
      assert.ok('result' in outcome, name);
    }
    assert.deepEqual(
      asked.map(([name]) => name),
      ['access', 'week', 'calendars'],
    );
    const allowed = await registry.call('agenda.allow', app, {});
    assert.deepEqual('result' in allowed && allowed.result, {
      access: 'allowed',
    });
    // The call's own signal, so closing the connection cancels it.
    assert.ok(asked.at(-1)?.[1][0] instanceof AbortSignal);
  });

  test('an event added, and one that says no time refused in words', async () => {
    const { registry, asked } = fakeAgenda();
    const added = await registry.call('agenda.add', app, {
      text: 'lunch friday 1pm',
      calendar: 'C1',
    });
    assert.ok('result' in added);
    assert.deepEqual(asked.at(-1)?.[1].slice(0, 2), ['lunch friday 1pm', 'C1']);
    const refused = await registry.call('agenda.add', app, {
      text: 'call Sam',
    });
    assert.ok('error' in refused);
    assert.equal(refused.error.message, AGENDA_WORDS['no-event']);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = fakeAgenda();
    const bad: [string, unknown][] = [
      ['agenda.access', { ask: true }],
      ['agenda.allow', { force: true }],
      ['agenda.week', { from: 0 }],
      ['agenda.week', []],
      ['agenda.calendars', { all: 1 }],
      ['agenda.choose', {}],
      ['agenda.choose', { calendars: 'all', more: 1 }],
      ['agenda.read', {}],
      ['agenda.read', { text: 42 }],
      ['agenda.read', { text: 'x'.repeat(501) }],
      ['agenda.add', { text: 'lunch 1pm', calendar: 'a\u0000b' }],
      ['agenda.add', { text: 'lunch 1pm', calendar: 7 }],
      ['agenda.add', { text: 'lunch 1pm', when: { kind: 'timed' } }],
      ['agenda.add', { calendar: 'C1' }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
      assert.equal(outcome.error.code, errorCodes.badParams, name);
    }
    assert.deepEqual(asked, []);
  });
});
