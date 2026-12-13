// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda in the launcher: the view by day, the Next Event row in main
// search from the week read last, Join and Record This Meeting as effects,
// and asking for Calendar only from its own row.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import { NEXT_EVENT_ID } from '../../../shared/agenda/screens';
import type {
  AgendaAccess,
  AgendaEvent,
  HelperEvent,
} from '../../../shared/agenda/types';
import type { Effect } from '../../../shared/launcher/effects';
import type { ListView } from '../../../shared/launcher/views';
import type { AgendaWeek } from '../../../src/agenda/agenda';
import {
  AgendaRows,
  CALENDAR_SETTINGS,
  NOT_ALLOWED_AGAIN_MS,
  ROWS_KEPT_MS,
} from '../../../src/launcher/features/agenda';

const NOW = Date.parse('2026-12-14T09:00:00Z');

function event(fields: Partial<HelperEvent> = {}): AgendaEvent {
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

function setUp(state: { access: AgendaAccess; events: AgendaEvent[] }) {
  const clock = { value: NOW };
  const effects: Effect[] = [];
  let reads = 0;
  let allows = 0;
  let pushed: ListView | null = null;
  const rows = new AgendaRows({
    agenda: {
      week: async (): Promise<AgendaWeek> => {
        reads += 1;
        const events = state.access === 'allowed' ? state.events : [];
        return {
          access: state.access,
          from: 0,
          to: 0,
          events,
          next: events[0] ?? null,
          truncated: false,
        };
      },
      allow: async () => {
        allows += 1;
        return state.access;
      },
    },
    views: {
      push: (view) => {
        pushed = view as ListView;
        return { kind: 'push', viewId: 'v1', view };
      },
      patch: () => true,
    },
    fx: { add: (...added) => void effects.push(...added) },
    now: () => clock.value,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
  });
  const run = (itemId: string, action: string) =>
    rows.run({
      kind: 'agenda',
      itemId,
      action: action as never,
      query: '',
    });
  return {
    rows,
    clock,
    effects,
    run,
    reads: () => reads,
    allows: () => allows,
    view: () => pushed,
  };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('main search', () => {
  test('the Next Event row comes from the week read last', async () => {
    const it = setUp({ access: 'allowed', events: [event()] });
    // The first search has nothing yet, and reads behind it.
    assert.deepEqual(it.rows.search('next'), []);
    await settle();
    const found = it.rows.search('next');
    assert.equal(found[0]?.item.id, NEXT_EVENT_ID);
    assert.equal(it.rows.has(NEXT_EVENT_ID), true);
    assert.equal(it.reads(), 1);
    // Not read again within the minute.
    it.rows.search('');
    assert.equal(it.reads(), 1);
    it.clock.value += ROWS_KEPT_MS;
    it.rows.search('');
    await settle();
    assert.equal(it.reads(), 2);
  });

  test('where Calendar isn’t allowed, nothing, and seldom asked again', async () => {
    const it = setUp({ access: 'denied', events: [event()] });
    it.rows.search('next');
    await settle();
    assert.deepEqual(it.rows.search('next'), []);
    it.clock.value += ROWS_KEPT_MS;
    it.rows.search('next');
    await settle();
    assert.equal(it.reads(), 1);
    it.clock.value += NOT_ALLOWED_AGAIN_MS;
    it.rows.search('next');
    await settle();
    assert.equal(it.reads(), 2);
    assert.equal(it.allows(), 0);
  });
});

describe('Join and Record This Meeting', () => {
  test('↵ joins the call: the checked link opens, nothing records', async () => {
    const it = setUp({ access: 'allowed', events: [event()] });
    await it.rows.open();
    const done = await it.run(NEXT_EVENT_ID, 'join-call');
    assert.equal(done.hide, true);
    assert.deepEqual(it.effects, [
      { kind: 'open', url: 'https://meet.google.com/abc-defg-hij' },
    ]);
  });

  test('Record This Meeting opens the recorder only', async () => {
    const it = setUp({ access: 'allowed', events: [event()] });
    await it.rows.open();
    await it.run(NEXT_EVENT_ID, 'record-meeting');
    assert.deepEqual(it.effects, [{ kind: 'openWindow', window: 'meeting' }]);
  });

  test('no Join for an event without a known call, or one over', async () => {
    const it = setUp({
      access: 'allowed',
      events: [event({ url: 'https://evil.example/j/1' })],
    });
    await it.rows.open();
    await assert.rejects(it.run(NEXT_EVENT_ID, 'join-call'));
    it.clock.value += 60 * 60_000;
    await assert.rejects(it.run(NEXT_EVENT_ID, 'record-meeting'));
    assert.deepEqual(it.effects, []);
  });

  test('rows are gone once the panel hides', async () => {
    const it = setUp({ access: 'allowed', events: [event()] });
    await it.rows.open();
    const id = it.view()?.sections[1].items[0].id ?? '';
    assert.equal(it.rows.has(id), true);
    it.rows.clear();
    assert.equal(it.rows.has(id), false);
    await assert.rejects(it.run(id, 'join-call'));
  });
});

describe('asking for Calendar', () => {
  test('only from its own row; once refused, System Settings opens', async () => {
    const it = setUp({ access: 'denied', events: [] });
    await it.rows.open();
    assert.equal(it.allows(), 0);
    assert.equal(it.view()?.sections[0].items[0].title, 'Calendar Not Allowed');
    await it.run('agenda:allow', 'allow-calendar');
    assert.equal(it.allows(), 1);
    assert.deepEqual(it.effects, [{ kind: 'open', url: CALENDAR_SETTINGS }]);
  });
});
