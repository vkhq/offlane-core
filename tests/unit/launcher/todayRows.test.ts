// SPDX-License-Identifier: GPL-3.0-or-later
// Today in the launcher: the view of the day, ticking a reminder off,
// Focus on This, either permission missing, and each row asked of whichever
// view handed it out.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import type { RemindersAccess } from '../../../shared/agenda/reminders';
import type { AgendaAccess, AgendaEvent } from '../../../shared/agenda/types';
import type { Effect } from '../../../shared/launcher/effects';
import type { ListView, ViewSection } from '../../../shared/launcher/views';
import { type TodayDay, TodayError } from '../../../src/agenda/today';
import { AgendaRows } from '../../../src/launcher/features/agenda';
import {
  agendaAndToday,
  REMINDERS_SETTINGS,
  TodayRows,
} from '../../../src/launcher/features/today';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-12-14T09:00:00Z');

const standup: AgendaEvent = agendaEventOf({
  id: 'E1',
  calendar: 'C1',
  title: 'Standup',
  start: at('2026-12-14T09:30:00Z'),
  end: at('2026-12-14T10:00:00Z'),
  allDay: false,
  days: null,
  timeZone: null,
  location: '',
  url: 'https://meet.google.com/abc-defg-hij',
  links: [],
  declined: false,
});

function day(
  calendar: AgendaAccess = 'allowed',
  reminders: RemindersAccess = 'allowed',
): TodayDay {
  return {
    day: '2026-12-14',
    calendar,
    reminders,
    events: calendar === 'allowed' ? [standup] : [],
    next: null,
    due:
      reminders === 'allowed'
        ? [
            {
              id: 'R1',
              title: 'Send draft',
              due: { kind: 'day', day: '2026-12-13' },
              late: true,
            },
          ]
        : [],
    gaps:
      calendar === 'allowed'
        ? [{ start: NOW, end: at('2026-12-14T09:30:00Z') }]
        : [],
    focus: { running: null, spent: [] },
    evening: null,
    truncated: false,
  };
}

function setUp(
  state: { calendar?: AgendaAccess; reminders?: RemindersAccess } = {},
) {
  const effects: Effect[] = [];
  const calls: unknown[][] = [];
  let view: ListView | null = null;
  let patched: ViewSection[] | null = null;
  const views = {
    push: (pushed: ListView) => {
      view = pushed;
      return { kind: 'push' as const, viewId: 'v1', view: pushed };
    },
    patch: (_id: string, change: { payload: unknown }) => {
      patched = change.payload as ViewSection[];
      return true;
    },
  };
  const fx = { add: (...added: Effect[]) => void effects.push(...added) };
  let ticked = false;
  const rows = new TodayRows({
    today: {
      day: async () => {
        const today = day(state.calendar, state.reminders);
        return ticked ? { ...today, due: [] } : today;
      },
      allowReminders: async () => {
        calls.push(['allowReminders']);
        return state.reminders === 'denied' ? 'denied' : 'allowed';
      },
      tick: async (id, done) => {
        calls.push(['tick', id, done]);
        ticked = true;
      },
      moveToTomorrow: async (id) => void calls.push(['move', id]),
      focus: (target) => {
        calls.push(['focus', target]);
        if ('gapStart' in target && target.gapStart > NOW + 1) {
          throw new TodayError('no-gap');
        }
        return 'Work session until 9:30';
      },
    },
    agenda: { allow: async () => 'denied' },
    views: views as never,
    fx,
    now: () => NOW,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
  });
  const idOf = (title: string) => {
    for (const section of (view as ListView | null)?.sections ?? []) {
      const item = section.items.find((one) => one.title === title);
      if (item) return item.id;
    }
    throw new Error(`No row ${title}`);
  };
  const run = (itemId: string, action: string) =>
    rows.run({ kind: 'agenda', itemId, action: action as never, query: '' });
  return {
    rows,
    effects,
    calls,
    run,
    idOf,
    view: () => view as ListView | null,
    patched: () => patched as ViewSection[] | null,
  };
}

describe('the view', () => {
  test('events, reminders and free time, in that order', async () => {
    const it = setUp();
    await it.rows.open();
    const sections = it.view()?.sections ?? [];
    assert.deepEqual(
      sections.map(({ title, items }) => [
        title,
        items.map((item) => item.title),
      ]),
      [
        ['Events', ['Standup']],
        ['Reminders', ['Send draft']],
        ['Free Time', ['Free Now until 9:30']],
      ],
    );
    assert.equal(sections[1].items[0].subtitle, 'Late · Yesterday');
    assert.deepEqual(sections[1].items[0].actions, [
      'tick-off',
      'move-to-tomorrow',
      'focus-on-this',
    ]);
  });

  test('a day with nothing says so', async () => {
    const it = setUp();
    const rows = new TodayRows({
      today: {
        day: async () => ({ ...day(), events: [], due: [], gaps: [] }),
      } as never,
      agenda: { allow: async () => 'allowed' },
      views: {
        push: (view) => ({ kind: 'push', viewId: 'v', view }),
        patch: () => true,
      },
      fx: { add: () => {} },
      now: () => NOW,
    });
    const pushed = await rows.open();
    assert.ok(pushed.kind === 'push' && pushed.view.type === 'list');
    assert.equal(
      pushed.view.sections[0].items[0].title,
      'Nothing Planned Today',
    );
    assert.equal(it.calls.length, 0);
  });

  test('either permission missing: a row for it, the other still shown', async () => {
    const noCalendar = setUp({ calendar: 'denied' });
    await noCalendar.rows.open();
    assert.deepEqual(
      noCalendar.view()?.sections.map(({ items }) => items[0].title),
      ['Calendar Not Allowed', 'Send draft'],
    );
    const noReminders = setUp({ reminders: 'not-asked' });
    await noReminders.rows.open();
    assert.deepEqual(
      noReminders.view()?.sections.map(({ items }) => items[0].title),
      ['Standup', 'Allow Reminders', 'Free Now until 9:30'],
    );
  });
});

describe('what the rows do', () => {
  test('↵ ticks a reminder off, and the day is shown again', async () => {
    const it = setUp();
    await it.rows.open();
    const done = await it.run(it.idOf('Send draft'), 'tick-off');
    assert.equal(done.toast, 'Ticked off');
    assert.deepEqual(it.calls, [['tick', 'R1', true]]);
    assert.equal(
      it.patched()?.some(({ title }) => title === 'Reminders'),
      false,
    );
  });

  test('Focus on This, for a reminder and for free time', async () => {
    const it = setUp();
    await it.rows.open();
    await it.run(it.idOf('Send draft'), 'focus-on-this');
    await it.run(it.idOf('Free Now until 9:30'), 'focus-on-this');
    assert.deepEqual(it.calls, [
      ['focus', { reminder: 'R1' }],
      ['focus', { gapStart: NOW }],
    ]);
  });

  test('asking for Reminders once refused opens System Settings', async () => {
    const it = setUp({ reminders: 'denied' });
    await it.rows.open();
    await it.run('agenda:allow-reminders', 'allow-reminders');
    assert.deepEqual(it.effects, [{ kind: 'open', url: REMINDERS_SETTINGS }]);
  });

  test('an event joins as in the Agenda; actions not offered are refused', async () => {
    const it = setUp();
    await it.rows.open();
    const id = it.idOf('Standup');
    await it.run(id, 'join-call');
    assert.deepEqual(it.effects, [
      { kind: 'open', url: 'https://meet.google.com/abc-defg-hij' },
    ]);
    await assert.rejects(it.run(id, 'tick-off'));
    await assert.rejects(it.run('agenda:r999', 'tick-off'));
  });

  test('each row is asked of the view that handed it out', async () => {
    const it = setUp();
    const agenda = new AgendaRows({
      agenda: {
        week: async () => ({
          access: 'allowed',
          from: 0,
          to: 0,
          events: [standup],
          next: standup,
          truncated: false,
        }),
        allow: async () => 'allowed',
      },
      views: {
        push: (view) => ({ kind: 'push', viewId: 'a', view }),
        patch: () => true,
      },
      fx: { add: () => {} },
      now: () => NOW,
    });
    const both = agendaAndToday(agenda, it.rows)!;
    await it.rows.open();
    const reminder = it.idOf('Send draft');
    assert.equal(both.has(reminder), true);
    assert.equal(both.has('agenda:next'), false);
    await both.run({
      kind: 'agenda',
      itemId: reminder,
      action: 'tick-off',
      query: '',
    });
    assert.deepEqual(it.calls, [['tick', 'R1', true]]);
    it.rows.clear();
    assert.equal(both.has(reminder), false);
  });
});
