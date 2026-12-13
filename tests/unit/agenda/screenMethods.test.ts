// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda's screens as methods: no grant reaches them, every argument
// is checked, Join gives only a checked call link and never records, and
// Record This Meeting only opens the recorder.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import { ALERT_DEFAULTS } from '../../../shared/agenda/screens';
import type { HelperEvent } from '../../../shared/agenda/types';
import { errorCodes } from '../../../shared/core/errors';
import { localOwner, ownerKey } from '../../../shared/core/owner';
import { type Principal, scopesFor } from '../../../shared/core/principal';
import { grantableScopes, type Scope } from '../../../shared/core/scopes';
import type { CallContext } from '../../../src/api/method';
import { Registry } from '../../../src/api/registry';
import {
  addAgendaScreenMethods,
  agendaScreenMethods,
} from '../../../src/methods/agendaScreens';

const NOW = Date.parse('2026-12-14T09:00:00Z');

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
  'agenda.next',
  'agenda.join',
  'agenda.record',
  'agenda.alerts',
  'agenda.setAlerts',
];

function event(fields: Partial<HelperEvent> = {}) {
  return agendaEventOf({
    id: 'E1',
    calendar: 'C1',
    title: 'Standup',
    start: NOW + 5 * 60_000,
    end: NOW + 35 * 60_000,
    allDay: false,
    days: null,
    timeZone: null,
    location: '',
    url: 'https://meet.google.com/abc-defg-hij',
    links: [],
    declined: false,
    ...fields,
  });
}

function setUp() {
  const asked: string[] = [];
  const events = [event(), event({ id: 'E2', url: 'https://example.com/j/1' })];
  let settings = { ...ALERT_DEFAULTS };
  const registry = new Registry({ hidden: [] });
  addAgendaScreenMethods(registry, {
    agenda: {
      week: async () => {
        asked.push('week');
        return {
          access: 'allowed',
          from: 0,
          to: 0,
          events,
          next: events[0],
          truncated: false,
        };
      },
    },
    alerts: {
      state: async () => ({ settings, menuBar: null, access: null }),
      set: async (change) => {
        asked.push('set');
        settings = { ...settings, ...change };
        return { settings, menuBar: null, access: null };
      },
    },
    now: () => NOW,
  });
  return { registry, asked, events };
}

const result = (outcome: unknown) => {
  assert.ok(outcome && typeof outcome === 'object' && 'result' in outcome);
  return (outcome as { result: Record<string, unknown> }).result;
};

describe('who may reach them', () => {
  test('the person’s events need launcher; the choices need settings', () => {
    const methods = agendaScreenMethods({
      agenda: {} as never,
      alerts: {} as never,
    });
    assert.deepEqual(methods.map(({ name }) => name).sort(), [...names].sort());
    for (const { name, scope } of methods) {
      const expected =
        name.startsWith('agenda.alert') || name === 'agenda.setAlerts'
          ? 'settings'
          : 'launcher';
      assert.equal(scope, expected, name);
      assert.equal(grantableScopes.includes(scope), false, name);
    }
  });

  test('an AI app is refused each, before its params are read', async () => {
    const { registry, asked } = setUp();
    const grant = context(
      { kind: 'grant', grant: 'g1', name: 'An AI app' },
      new Set(grantableScopes),
    );
    for (const name of names) {
      const outcome = await registry.call(name, grant, { id: 'E1@1' });
      assert.ok('error' in outcome, name);
      assert.equal(outcome.error.code, errorCodes.forbidden, name);
    }
    assert.deepEqual(asked, []);
  });
});

describe('what they do', () => {
  test('the next event and its countdown; no menu bar line until turned on', async () => {
    const { registry } = setUp();
    const next = result(await registry.call('agenda.next', app, {}));
    assert.equal((next.event as { title: string }).title, 'Standup');
    assert.equal(next.countdown, 'in 5 min');
    assert.equal(next.menuBar, null);
    await registry.call('agenda.setAlerts', app, { menuBar: true });
    const again = result(await registry.call('agenda.next', app, {}));
    assert.equal(again.menuBar, 'Standup · in 5 min');
  });

  test('Join gives the checked link to open, and nothing else', async () => {
    const { registry, events } = setUp();
    const joined = result(
      await registry.call('agenda.join', app, { id: events[0].id }),
    );
    assert.deepEqual(joined.effects, [
      { kind: 'open', url: 'https://meet.google.com/abc-defg-hij' },
    ]);
  });

  test('Join is refused for an event with no known call, or not listed', async () => {
    const { registry, events } = setUp();
    for (const id of [events[1].id, 'E9@1']) {
      const outcome = await registry.call('agenda.join', app, { id });
      assert.ok('error' in outcome, id);
    }
  });

  test('Record This Meeting only opens the recorder', async () => {
    const { registry } = setUp();
    const recorded = result(await registry.call('agenda.record', app, {}));
    assert.deepEqual(recorded.effects, [
      { kind: 'openWindow', window: 'meeting' },
    ]);
  });

  test('anything else is refused before anything is done', async () => {
    const { registry, asked } = setUp();
    const bad: [string, unknown][] = [
      ['agenda.next', { all: true }],
      ['agenda.join', {}],
      ['agenda.join', { id: 7 }],
      ['agenda.join', { id: 'E1' }],
      ['agenda.join', { id: `${'x'.repeat(400)}@1` }],
      ['agenda.join', { id: 'E1@1', url: 'https://evil.example' }],
      ['agenda.record', { start: true }],
      ['agenda.alerts', { on: true }],
      ['agenda.setAlerts', {}],
      ['agenda.setAlerts', { minutes: 4 }],
      ['agenda.setAlerts', { on: 1 }],
    ];
    for (const [name, params] of bad) {
      const outcome = await registry.call(name, app, params);
      assert.ok('error' in outcome, `${name} ${JSON.stringify(params)}`);
    }
    assert.deepEqual(asked, []);
  });
});
