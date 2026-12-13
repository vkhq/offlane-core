// SPDX-License-Identifier: GPL-3.0-or-later
// The Agenda with a fake helper: Calendar never asked, refused, allowed for
// adding only, and allowed; it is asked only by `allow`; events are read
// from the calendars chosen, cleaned, kept a minute, and the calendars
// chosen are kept on disk and nothing else.
import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, test } from 'node:test';

import {
  Agenda,
  AGENDA_WORDS,
  AgendaError,
  type AgendaHelper,
  helperAgenda,
  KEPT_MS,
} from '../../../src/agenda/agenda';
import { AgendaStore, readChoice } from '../../../src/agenda/store';
import { HelperError, type HelperRun } from '../../../src/helper/run';
import type { CalendarAccess, HelperEvent } from '../../../shared/agenda/types';
import type { HelperRequests } from '../../../shared/helper/protocol';

const at = (iso: string) => Date.parse(iso);
const NOW = at('2026-12-14T09:00:00Z');

const event = (fields: Partial<HelperEvent> = {}): HelperEvent => ({
  id: 'E1',
  calendar: 'C1',
  title: 'Planning',
  start: at('2026-12-14T10:00:00Z'),
  end: at('2026-12-14T11:00:00Z'),
  allDay: false,
  days: null,
  timeZone: null,
  location: '',
  url: '',
  links: [],
  declined: false,
  ...fields,
});

/** A helper that answers as Calendar would with `access`, and notes each
 *  thing it was asked. */
function fakeHelper(start: CalendarAccess, events: HelperEvent[] = []) {
  let access = start;
  const asked: [string, unknown][] = [];
  const notAllowed = () =>
    new HelperError(
      'not-enabled',
      "Offlane isn't allowed to use your calendars.",
    );
  const helper: AgendaHelper = {
    access: async (ask) => {
      asked.push(['access', ask]);
      if (ask && (access === 'not-asked' || access === 'add-only')) {
        access = 'allowed';
      }
      return access;
    },
    calendars: async () => {
      asked.push(['calendars', null]);
      if (access !== 'allowed') throw notAllowed();
      return [
        {
          id: 'C1',
          title: `Work${String.fromCharCode(0x202e)}`,
          account: 'iCloud',
          colour: '#1badf8',
          writable: true,
        },
      ];
    },
    events: async (request) => {
      asked.push(['events', request]);
      if (access !== 'allowed') throw notAllowed();
      return { events, truncated: false };
    },
    add: async (request) => {
      asked.push(['add', request]);
      if (access !== 'allowed' && access !== 'add-only') throw notAllowed();
      if (request.calendar === 'gone') {
        throw new HelperError('unreadable', "That calendar can't be added to.");
      }
      return { id: 'NEW', calendar: request.calendar ?? 'C1' };
    },
  };
  return { helper, asked, allow: (next: CalendarAccess) => (access = next) };
}

/** A store in memory. */
function memoryStore(choice: string[] | null = null) {
  let kept = choice;
  return {
    choice: async () => kept,
    setChoice: async (next: string[] | null) => (kept = next),
  };
}

function agendaWith(
  helper: AgendaHelper | null,
  { now = () => NOW, store = memoryStore(), logged = [] as string[] } = {},
) {
  return new Agenda({
    helper: () => helper,
    store,
    now,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
    log: (message) => logged.push(message),
  });
}

const asks = (asked: [string, unknown][]) =>
  asked.filter(([name, ask]) => name === 'access' && ask === true);

describe('Calendar never asked', () => {
  test('nothing is read, and macOS is never asked by itself', async () => {
    const { helper, asked } = fakeHelper('not-asked', [event()]);
    const agenda = agendaWith(helper);
    const week = await agenda.week();
    assert.equal(week.access, 'not-asked');
    assert.deepEqual(week.events, []);
    assert.equal(week.next, null);
    assert.equal((await agenda.calendars()).access, 'not-asked');
    assert.deepEqual((await agenda.calendars()).calendars, []);
    assert.equal(await agenda.access(), 'not-asked');
    assert.deepEqual(asks(asked), []);
  });

  test('adding is refused, without asking', async () => {
    const { helper, asked } = fakeHelper('not-asked');
    const agenda = agendaWith(helper);
    await assert.rejects(
      agenda.add('lunch friday 1pm', null),
      (error: unknown) =>
        error instanceof AgendaError &&
        error.message === AGENDA_WORDS['not-allowed'],
    );
    assert.deepEqual(asks(asked), []);
  });

  test('the person asking is what asks macOS, once', async () => {
    const { helper, asked } = fakeHelper('not-asked', [event()]);
    const agenda = agendaWith(helper);
    assert.equal((await agenda.week()).access, 'not-asked');
    assert.equal(await agenda.allow(), 'allowed');
    assert.equal(asks(asked).length, 1);
    // What was read before asking isn't kept.
    const week = await agenda.week();
    assert.equal(week.access, 'allowed');
    assert.equal(week.events.length, 1);
    assert.equal(asks(asked).length, 1);
  });
});

describe('Calendar refused', () => {
  test('reads say so; asking again changes nothing', async () => {
    const { helper, asked } = fakeHelper('denied', [event()]);
    const agenda = agendaWith(helper);
    assert.equal((await agenda.week()).access, 'denied');
    assert.equal(await agenda.allow(), 'denied');
    assert.equal((await agenda.week()).access, 'denied');
    assert.deepEqual((await agenda.week()).events, []);
    await assert.rejects(agenda.add('lunch friday 1pm', null), AgendaError);
    assert.equal(asks(asked).length, 1);
  });

  test('kept from the person by a profile', async () => {
    const { helper } = fakeHelper('restricted');
    assert.equal((await agendaWith(helper).week()).access, 'restricted');
  });
});

describe('Calendar allowed for adding only', () => {
  test('nothing is read, but events can be added', async () => {
    const { helper, asked } = fakeHelper('add-only', [event()]);
    const agenda = agendaWith(helper);
    const week = await agenda.week();
    assert.equal(week.access, 'add-only');
    assert.deepEqual(week.events, []);
    const added = await agenda.add('lunch friday 1pm', null);
    assert.equal(added.id, 'NEW');
    assert.deepEqual(asks(asked), []);
  });
});

describe('Calendar allowed', () => {
  test('the week from the start of today, cleaned, with its next event', async () => {
    const { helper, asked } = fakeHelper('allowed', [
      event({
        id: 'E2',
        title: `Pay${String.fromCharCode(0x202e)}fdp.exe`,
        start: at('2026-12-15T10:00:00Z'),
        end: at('2026-12-15T11:00:00Z'),
        location: 'https://zoom.us.example.com/j/1',
        links: ['https://example.com/', 'https://zoom.us/j/123456789'],
      }),
      event(),
    ]);
    const week = await agendaWith(helper).week();
    assert.equal(week.access, 'allowed');
    assert.equal(week.from, at('2026-12-14T00:00:00Z'));
    assert.equal(week.to, at('2026-12-21T00:00:00Z'));
    assert.deepEqual(
      week.events.map(({ title }) => title),
      ['Planning', 'Pay fdp.exe'],
    );
    assert.equal(week.events[1].call?.url, 'https://zoom.us/j/123456789');
    assert.equal(week.next?.title, 'Planning');
    assert.deepEqual(asked[0], [
      'events',
      { from: week.from, to: week.to, calendars: null },
    ]);
    assert.deepEqual(asks(asked), []);
  });

  test('read from the calendars chosen only, and none for none', async () => {
    const { helper, asked } = fakeHelper('allowed', [event()]);
    const store = memoryStore();
    const agenda = agendaWith(helper, { store });
    const lastRead = () =>
      (asked[asked.length - 1][1] as { calendars: unknown }).calendars;
    assert.deepEqual(await agenda.choose(['C2', 'C2']), ['C2']);
    await agenda.week();
    assert.deepEqual(lastRead(), ['C2']);
    await agenda.choose([]);
    await agenda.week();
    assert.deepEqual(lastRead(), []);
    await assert.rejects(agenda.choose('all'), AgendaError);
    await assert.rejects(agenda.choose(['a\u0000b']), AgendaError);
  });

  test('a week read is kept for a minute, its next event kept up', async () => {
    let now = NOW;
    const { helper, asked } = fakeHelper('allowed', [
      event(),
      event({
        id: 'E2',
        title: 'Later',
        start: at('2026-12-14T12:00:00Z'),
        end: at('2026-12-14T13:00:00Z'),
      }),
    ]);
    const agenda = agendaWith(helper, { now: () => now });
    assert.equal((await agenda.week()).next?.title, 'Planning');
    now = NOW + KEPT_MS - 1;
    await agenda.week();
    assert.equal(asked.filter(([name]) => name === 'events').length, 1);
    // Past the minute it is read again, and the next event has moved on.
    now = at('2026-12-14T10:00:30Z');
    assert.equal((await agenda.week()).next?.title, 'Later');
    assert.equal(asked.filter(([name]) => name === 'events').length, 2);
  });

  test('calendars listed with their names cleaned', async () => {
    const { helper } = fakeHelper('allowed');
    const listed = await agendaWith(helper).calendars();
    assert.equal(listed.access, 'allowed');
    assert.equal(listed.calendars[0].title, 'Work');
    assert.equal(listed.chosen, null);
  });

  test('an event added from a sentence, to the calendar asked', async () => {
    const { helper, asked } = fakeHelper('allowed');
    const agenda = agendaWith(helper);
    const added = await agenda.add('lunch with Sam friday 1pm 45m', 'C1');
    assert.equal(added.id, 'NEW');
    assert.deepEqual(asked.at(-1), [
      'add',
      {
        title: 'lunch with Sam',
        location: null,
        when: {
          kind: 'timed',
          start: at('2026-12-18T13:00:00Z'),
          end: at('2026-12-18T13:45:00Z'),
        },
        calendar: 'C1',
      },
    ]);
  });

  test('a sentence that says no time, or a calendar gone, is said plainly', async () => {
    const { helper, asked } = fakeHelper('allowed');
    const agenda = agendaWith(helper);
    await assert.rejects(
      agenda.add('call Sam', null),
      (error: unknown) =>
        error instanceof AgendaError && error.reason === 'no-event',
    );
    assert.equal(asked.length, 0);
    await assert.rejects(
      agenda.add('lunch friday 1pm', 'gone'),
      (error: unknown) =>
        error instanceof AgendaError && error.reason === 'no-calendar',
    );
  });
});

describe('no helper, and a helper that fails', () => {
  test('off a Mac, everything says Calendar can’t be used', async () => {
    const agenda = agendaWith(null);
    assert.equal(await agenda.access(), 'unavailable');
    assert.equal(await agenda.allow(), 'unavailable');
    assert.equal((await agenda.week()).access, 'unavailable');
    assert.equal((await agenda.calendars()).access, 'unavailable');
    await assert.rejects(
      agenda.add('lunch friday 1pm', null),
      (error: unknown) =>
        error instanceof AgendaError && error.reason === 'unavailable',
    );
  });

  test('a crash is said in words, its cause only in the log, never an event', async () => {
    const logged: string[] = [];
    const broken: AgendaHelper = {
      access: async () => 'allowed',
      calendars: async () => {
        throw new HelperError('failed', 'boom');
      },
      events: async () => {
        throw new HelperError('failed', 'Secret meeting with Sam');
      },
      add: async () => {
        throw new Error('Secret meeting with Sam');
      },
    };
    const agenda = agendaWith(broken, { logged });
    await assert.rejects(agenda.week(), {
      message: AGENDA_WORDS['read-failed'],
    });
    await assert.rejects(agenda.add('secret friday 1pm', null), {
      message: AGENDA_WORDS['add-failed'],
    });
    assert.ok(logged.length > 0);
    assert.ok(logged.every((line) => !/Secret|secret|Sam/.test(line)));
  });

  test('a call closed is passed on as cancelled', async () => {
    const slow: AgendaHelper = {
      access: async () => 'allowed',
      calendars: async () => [],
      events: async () => {
        throw new HelperError('cancelled', 'Cancelled');
      },
      add: async () => ({ id: 'x', calendar: 'y' }),
    };
    await assert.rejects(
      agendaWith(slow).week(),
      (error: unknown) =>
        error instanceof HelperError && error.code === 'cancelled',
    );
  });

  test('the helper is asked exactly what the protocol names', async () => {
    const calls: [string, unknown, unknown][] = [];
    const run = (async (
      command: string,
      request: unknown,
      options: unknown,
    ) => {
      calls.push([command, request, options]);
      switch (command) {
        case 'calendar-access':
          return { access: 'allowed' };
        case 'calendar-list':
          return { calendars: [] };
        case 'calendar-events':
          return { events: [], truncated: false };
        default:
          return { id: 'E', calendar: 'C' };
      }
    }) as unknown as HelperRun;
    const helper = helperAgenda(run);
    const signal = new AbortController().signal;
    await helper.access(false, signal);
    await helper.calendars(signal);
    const request: HelperRequests['calendar-events'] = {
      from: 0,
      to: 1,
      calendars: null,
    };
    await helper.events(request, signal);
    assert.deepEqual(
      calls.map(([command, request]) => [command, request]),
      [
        ['calendar-access', { ask: false }],
        ['calendar-list', {}],
        ['calendar-events', request],
      ],
    );
    assert.ok(
      calls.every(
        ([, , options]) => (options as { signal: unknown }).signal === signal,
      ),
    );
  });
});

describe('the calendars chosen, on disk', () => {
  let folder: string | null = null;
  afterEach(async () => {
    if (folder) await rm(folder, { recursive: true, force: true });
    folder = null;
  });

  test('kept, read back, and nothing of any event written', async () => {
    folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agenda-')));
    const file = path.join(folder, 'agenda.json');
    const { helper } = fakeHelper('allowed', [event({ title: 'Secret' })]);
    const agenda = agendaWith(helper, { store: new AgendaStore(file) });
    await agenda.week();
    await agenda.choose(['C1']);
    const text = await readFile(file, 'utf8');
    assert.deepEqual(JSON.parse(text), { v: 1, calendars: ['C1'] });
    assert.equal(/Secret/.test(text), false);
    assert.deepEqual(await new AgendaStore(file).choice(), ['C1']);
    await agenda.choose(null);
    assert.equal(await new AgendaStore(file).choice(), null);
  });

  test('a file missing or out of shape is every calendar', async () => {
    folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agenda-')));
    assert.equal(
      await new AgendaStore(path.join(folder, 'none.json')).choice(),
      null,
    );
    for (const text of [
      '',
      'nope',
      '[]',
      '{"calendars":"all"}',
      '{"calendars":[1]}',
    ]) {
      assert.equal(readChoice(text), null, text);
    }
    assert.deepEqual(readChoice('{"v":1,"calendars":["A","A"]}'), ['A']);
  });

  test('a choice that can’t be written isn’t kept as if it were', async () => {
    folder = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agenda-')));
    const store = new AgendaStore(path.join(folder, 'missing', 'agenda.json'));
    await assert.rejects(store.setChoice(['C1']));
    assert.equal(await store.choice(), null);
  });
});
