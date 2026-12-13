// SPDX-License-Identifier: GPL-3.0-or-later
// The notification before an event, on a fake clock, a fake Agenda and
// fake notifications, with what is kept in a real temporary folder: off
// until turned on, once for each event even when the core starts again,
// forgotten when turned off, Join opening only a checked link and never
// recording, and Record This Meeting only opening the recorder.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { agendaEventOf } from '../../../shared/agenda/events';
import type {
  AgendaAccess,
  AgendaEvent,
  HelperEvent,
} from '../../../shared/agenda/types';
import type { AgendaWeek } from '../../../src/agenda/agenda';
import {
  ALERT_TICK_MS,
  EventAlerts,
  sentKey,
  UNREADABLE_AGAIN_MS,
} from '../../../src/agenda/alerts';
import type { NoteWindow } from '../../../src/launcher/notify';

const MIN = 60_000;
const START = Date.parse('2026-12-14T09:30:00Z');

let folder: string;

beforeEach(async () => {
  folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'alerts-')));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

type Listener = (...args: never[]) => void;

class FakeNote {
  readonly listeners = new Map<string, Listener>();
  shown = false;
  constructor(
    readonly title: string,
    readonly body: string,
    readonly buttons: readonly string[],
  ) {}
  on(event: string, listener: Listener) {
    this.listeners.set(event, listener);
    return this;
  }
  show() {
    this.shown = true;
  }
  press(index: number) {
    (this.listeners.get('action') as (d: { actionIndex: number }) => void)({
      actionIndex: index,
    });
  }
}

function event(fields: Partial<HelperEvent> = {}): AgendaEvent {
  return agendaEventOf({
    id: 'E1',
    calendar: 'C1',
    title: 'Standup',
    start: START,
    end: START + 30 * MIN,
    allDay: false,
    days: null,
    timeZone: null,
    location: '',
    url: 'https://acme.zoom.us/j/123456789',
    links: [],
    declined: false,
    ...fields,
  });
}

/** One run of the core: its own EventAlerts on the same file. */
function setUp(
  options: {
    events?: AgendaEvent[];
    access?: AgendaAccess;
    now?: { value: number };
  } = {},
) {
  const clock = options.now ?? { value: START - 10 * MIN };
  let tick: (() => void) | null = null;
  let reads = 0;
  const notes: FakeNote[] = [];
  const opened: string[] = [];
  let recorders = 0;
  const week = (): AgendaWeek => {
    const access = options.access ?? 'allowed';
    const events = access === 'allowed' ? (options.events ?? [event()]) : [];
    return {
      access,
      from: 0,
      to: 0,
      events,
      next: events[0] ?? null,
      truncated: false,
    };
  };
  const alerts = new EventAlerts({
    file: path.join(folder, 'agenda-alerts.json'),
    agenda: {
      week: async () => {
        reads += 1;
        return week();
      },
    },
    make: ({ title, body, buttons }) => {
      const note = new FakeNote(title, body, buttons);
      notes.push(note);
      return note as unknown as NoteWindow;
    },
    open: async (url) => void opened.push(url),
    record: () => void (recorders += 1),
    now: () => clock.value,
    every: (fn, ms) => {
      assert.equal(ms, ALERT_TICK_MS);
      tick = fn;
      return { stop: () => void (tick = null) };
    },
  });
  const minutes = async (count: number) => {
    for (let n = 0; n < count; n += 1) {
      clock.value += MIN;
      if (tick) await alerts.look();
    }
  };
  return {
    alerts,
    clock,
    notes,
    opened,
    minutes,
    ticking: () => tick !== null,
    reads: () => reads,
    recorders: () => recorders,
  };
}

const kept = async () =>
  JSON.parse(
    await readFile(path.join(folder, 'agenda-alerts.json'), 'utf8'),
  ) as Record<string, unknown>;

describe('off until turned on', () => {
  test('nothing is read, looked at or shown', async () => {
    const run = setUp();
    await run.alerts.start();
    assert.equal(run.ticking(), false);
    await run.alerts.look();
    await run.minutes(15);
    assert.equal(run.reads(), 0);
    assert.equal(run.notes.length, 0);
    const state = await run.alerts.state();
    assert.equal(state.settings.on, false);
    assert.equal(state.menuBar, null);
  });

  test('a file that doesn’t fit reads as off', async () => {
    await writeFile(path.join(folder, 'agenda-alerts.json'), '{not json');
    const run = setUp();
    await run.alerts.start();
    assert.equal((await run.alerts.state()).settings.on, false);
    assert.equal(run.ticking(), false);
  });
});

describe('once for each event', () => {
  test('told once, the minutes chosen before it starts', async () => {
    const run = setUp();
    await run.alerts.set({ on: true, minutes: 2 });
    assert.equal(run.notes.length, 0);
    await run.minutes(7);
    assert.equal(run.notes.length, 0);
    await run.minutes(1);
    assert.equal(run.notes.length, 1);
    assert.equal(run.notes[0].title, 'Standup');
    assert.equal(run.notes[0].body, 'Starts in 2 min · Zoom');
    assert.ok(run.notes[0].shown);
    await run.minutes(5);
    assert.equal(run.notes.length, 1);
  });

  test('starting the core again never tells of it twice', async () => {
    const clock = { value: START - 10 * MIN };
    const first = setUp({ now: clock });
    await first.alerts.set({ on: true, minutes: 1 });
    await first.minutes(9);
    assert.equal(first.notes.length, 1);
    first.alerts.close();
    // The same file, a new core, the event not started yet.
    const second = setUp({ now: clock });
    await second.alerts.start();
    assert.equal(second.ticking(), true);
    await second.alerts.look();
    await second.minutes(1);
    assert.equal(second.notes.length, 0);
    // Only a hash of the event is kept, never its title or id.
    const text = JSON.stringify(await kept());
    assert.equal(text.includes('Standup'), false);
    assert.equal(text.includes('E1'), false);
    assert.ok(text.includes(sentKey(event())));
  });

  test('a moved event is told of again, at its new time', async () => {
    const clock = { value: START - 2 * MIN };
    const events = [event()];
    const run = setUp({ now: clock, events });
    await run.alerts.set({ on: true, minutes: 2 });
    assert.equal(run.notes.length, 1);
    events[0] = event({ start: START + 30 * MIN, end: START + 60 * MIN });
    await run.minutes(30);
    assert.equal(run.notes.length, 2);
  });

  test('all-day and declined events are never told of', async () => {
    const run = setUp({
      events: [
        event({ declined: true }),
        event({
          id: 'E2',
          allDay: true,
          days: { first: '2026-12-14', after: '2026-12-15' },
        }),
      ],
    });
    await run.alerts.set({ on: true });
    await run.minutes(12);
    assert.equal(run.notes.length, 0);
  });
});

describe('turning it off', () => {
  test('stops looking, and forgets on disk what was told', async () => {
    const run = setUp({ now: { value: START - MIN } });
    await run.alerts.set({ on: true });
    assert.equal(run.notes.length, 1);
    assert.equal((await kept()).sent instanceof Array, true);
    assert.equal(((await kept()).sent as unknown[]).length, 1);
    await run.alerts.set({ on: false });
    assert.equal(run.ticking(), false);
    assert.deepEqual((await kept()).sent, []);
    // On again in the same run: the core still remembers, so no repeat.
    await run.alerts.set({ on: true });
    assert.equal(run.notes.length, 1);
  });
});

describe('Join and Record This Meeting', () => {
  test('Join opens the checked call link, and records nothing', async () => {
    const run = setUp({ now: { value: START - MIN } });
    await run.alerts.set({ on: true });
    assert.deepEqual(run.notes[0].buttons, ['Join', 'Record This Meeting']);
    run.notes[0].press(0);
    assert.deepEqual(run.opened, ['https://acme.zoom.us/j/123456789']);
    assert.equal(run.recorders(), 0);
  });

  test('Record This Meeting only opens the recorder', async () => {
    const run = setUp({ now: { value: START - MIN } });
    await run.alerts.set({ on: true });
    run.notes[0].press(1);
    assert.equal(run.recorders(), 1);
    assert.deepEqual(run.opened, []);
  });

  test('an event with no known call has no Join, and opens nothing', async () => {
    const run = setUp({
      now: { value: START - MIN },
      events: [event({ url: 'https://zoom.us.example.com/j/1234567' })],
    });
    await run.alerts.set({ on: true });
    assert.deepEqual(run.notes[0].buttons, ['Record This Meeting']);
    run.notes[0].press(0);
    assert.deepEqual(run.opened, []);
    assert.equal(run.recorders(), 1);
  });
});

describe('Calendar not allowed', () => {
  test('nothing told, and Calendar looked at again only now and then', async () => {
    const run = setUp({ access: 'denied' });
    await run.alerts.set({ on: true });
    assert.equal(run.reads(), 1);
    assert.equal((await run.alerts.state()).access, 'denied');
    await run.minutes(9);
    assert.equal(run.reads(), 1);
    await run.minutes(UNREADABLE_AGAIN_MS / MIN);
    assert.equal(run.reads(), 2);
    assert.equal(run.notes.length, 0);
  });
});

describe('the menu bar line', () => {
  test('only once turned on', async () => {
    const run = setUp();
    await run.alerts.start();
    assert.equal((await run.alerts.state()).menuBar, null);
    await run.alerts.set({ menuBar: true });
    assert.equal((await run.alerts.state()).menuBar, 'Standup · in 10 min');
    // The notification stays off.
    await run.minutes(10);
    assert.equal(run.notes.length, 0);
  });
});
