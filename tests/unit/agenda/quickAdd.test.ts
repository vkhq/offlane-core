// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add with a fake Mac helper, Agenda and Pad: Reminders asked for
// only by the first reminder made; refused, missing, with no list to add
// to; events through the Agenda; notes in Pad; and Undo, which takes back
// only what Quick Add added.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { AgendaError } from '../../../src/agenda/agenda';
import {
  ACCESS_KEPT_MS,
  checkAttachment,
  QUICK_ADD_WORDS,
  QuickAdd,
  QuickAddError,
  type RemindersHelper,
} from '../../../src/agenda/quickAdd';
import { HelperError } from '../../../src/helper/run';
import type {
  ReminderAccess,
  ReminderList,
} from '../../../shared/agenda/reminders';
import type { HelperRequests } from '../../../shared/helper/protocol';

// Sunday 13 December 2026, 10am in London.
const START = Date.parse('2026-12-13T10:00:00Z');

const list = (id: string, title: string, writable = true): ReminderList => ({
  id,
  title,
  account: 'iCloud',
  colour: null,
  writable,
});

interface FakeOptions {
  access?: ReminderAccess;
  /** What asking answers. */
  answer?: ReminderAccess;
  lists?: ReminderList[];
  chosen?: string | null;
  addFails?: HelperError;
}

function fake(options: FakeOptions = {}) {
  let access: ReminderAccess = options.access ?? 'allowed';
  const asked: string[] = [];
  const added: HelperRequests['reminder-add'][] = [];
  const removed: string[] = [];
  const events: string[] = [];
  const pages: { id: string; text: string; title: string }[] = [];
  const binned: string[] = [];
  let lists = options.lists ?? [
    list('L-1', 'Reminders'),
    list('L-2', 'Shopping'),
  ];
  const helper: RemindersHelper = {
    access: async (ask) => {
      asked.push(ask ? 'ask' : 'look');
      if (ask && access === 'not-asked') access = options.answer ?? 'allowed';
      return access;
    },
    lists: async () => {
      asked.push('lists');
      return {
        lists,
        default: options.chosen === undefined ? 'L-1' : options.chosen,
      };
    },
    add: async (request) => {
      if (options.addFails) throw options.addFails;
      added.push(request);
      return { id: `R-${added.length}`, list: request.list ?? 'L-1' };
    },
    remove: async (id) => {
      removed.push(id);
      return id.startsWith('R-');
    },
    removeEvent: async (id) => {
      removed.push(id);
      return true;
    },
  };
  let now = START;
  let refreshed = 0;
  let helperThere = true;
  let padThere = true;
  const quickAdd = new QuickAdd({
    helper: () => (helperThere ? helper : null),
    agenda: {
      add: async (text) => {
        events.push(text as string);
        if (text === 'call Sam') throw new AgendaError('no-event');
        return {
          id: `E-${events.length}`,
          calendar: 'C-1',
          draft: {
            title: 'lunch with Sam',
            location: null,
            when: { kind: 'timed', start: 1, end: 2 },
          },
        };
      },
      refresh: () => {
        refreshed += 1;
      },
    },
    notes: () =>
      padThere
        ? {
            create: async ({ text, title }) => {
              const page = { id: `P-${pages.length + 1}`, text, title };
              pages.push(page);
              return { id: page.id };
            },
            remove: async (id) => {
              binned.push(id);
            },
          }
        : null,
    now: () => now,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
  });
  return {
    quickAdd,
    asked,
    added,
    removed,
    events,
    pages,
    binned,
    setLists: (next: ReminderList[]) => {
      lists = next;
    },
    setAccess: (next: ReminderAccess) => {
      access = next;
    },
    later: (ms: number) => {
      now += ms;
    },
    refreshed: () => refreshed,
    noHelper: () => {
      helperThere = false;
    },
    noPad: () => {
      padThere = false;
    },
  };
}

const refusedWith =
  (reason: keyof typeof QUICK_ADD_WORDS) => (error: unknown) =>
    error instanceof QuickAddError &&
    error.reason === reason &&
    error.message === QUICK_ADD_WORDS[reason];

describe('Reminders access', () => {
  test('the first reminder asks, once; the next only looks', async () => {
    const { quickAdd, asked, added } = fake({ access: 'not-asked' });
    const first = await quickAdd.add('call Priya tomorrow 4pm', 'auto');
    assert.equal(first.kind, 'reminder');
    assert.equal(first.where, 'Reminders');
    assert.deepEqual(asked, ['look', 'ask', 'lists']);
    await quickAdd.add('buy milk', 'auto');
    assert.deepEqual(asked.slice(3), ['look']);
    assert.equal(added.length, 2);
    assert.equal(added[0].title, 'call Priya');
    assert.deepEqual(added[0].due, {
      kind: 'timed',
      at: Date.parse('2026-12-14T16:00:00Z'),
    });
  });

  test('refused when asked: nothing is added, and it says so', async () => {
    const { quickAdd, added } = fake({ access: 'not-asked', answer: 'denied' });
    await assert.rejects(
      quickAdd.add('call Priya tomorrow 4pm', 'auto'),
      refusedWith('reminders-not-allowed'),
    );
    assert.equal(added.length, 0);
  });

  test('refused before: macOS isn’t asked again, and nothing is added', async () => {
    for (const access of ['denied', 'restricted'] as const) {
      const { quickAdd, asked, added } = fake({ access });
      await assert.rejects(
        quickAdd.add('buy milk', 'reminder'),
        refusedWith('reminders-not-allowed'),
      );
      assert.deepEqual(asked, ['look']);
      assert.equal(added.length, 0);
    }
  });

  test('refused, events and notes are still made', async () => {
    const { quickAdd, events, pages } = fake({ access: 'denied' });
    await quickAdd.add('lunch with Sam friday 1pm 45m', 'auto');
    await quickAdd.add('idea: shorter intro', 'auto');
    assert.deepEqual(events, ['lunch with Sam friday 1pm 45m']);
    assert.equal(pages.length, 1);
  });

  test('off a Mac there is no helper: Reminders can’t be used', async () => {
    const { quickAdd, noHelper } = fake();
    noHelper();
    assert.equal(await quickAdd.access(), 'unavailable');
    assert.equal(await quickAdd.allow(), 'unavailable');
    await assert.rejects(
      quickAdd.add('buy milk', 'auto'),
      refusedWith('unavailable'),
    );
  });

  test('the helper saying it isn’t allowed is said in the same words', async () => {
    const { quickAdd } = fake({
      addFails: new HelperError('not-enabled', 'Not allowed'),
    });
    await assert.rejects(
      quickAdd.add('buy milk', 'auto'),
      refusedWith('reminders-not-allowed'),
    );
  });

  test('a failure is said plainly, its cause only in the log', async () => {
    const logged: string[] = [];
    const quickAdd = new QuickAdd({
      helper: () => ({
        access: async () => 'allowed',
        lists: async () => ({
          lists: [list('L-1', 'Reminders')],
          default: 'L-1',
        }),
        add: async () => {
          throw new HelperError('failed', 'EventKit said /Users/sam/secret');
        },
        remove: async () => true,
        removeEvent: async () => true,
      }),
      agenda: { add: async () => ({}) as never, refresh: () => {} },
      notes: () => null,
      log: (line) => logged.push(line),
    });
    await assert.rejects(quickAdd.add('pay Sam back £20', 'auto'), (error) => {
      assert.ok(error instanceof QuickAddError);
      assert.equal(error.message, QUICK_ADD_WORDS['add-failed']);
      assert.doesNotMatch(error.message, /Users/);
      return true;
    });
    assert.deepEqual(logged, ['Adding a reminder failed: helper failed']);
  });
});

describe('lists', () => {
  test('the one named, without case or spacing', async () => {
    const { quickAdd, added } = fake({
      lists: [list('L-1', 'Reminders'), list('L-2', 'Home Jobs')],
    });
    const made = await quickAdd.add('fix tap #home-jobs tomorrow', 'auto');
    assert.equal(added[0].list, 'L-2');
    assert.equal(made.where, 'Home Jobs');
  });

  test('none named: the one macOS adds new reminders to', async () => {
    const { quickAdd, added } = fake();
    await quickAdd.add('buy milk', 'auto');
    assert.equal(added[0].list, 'L-1');
  });

  test('no list to add to: it says so, and nothing is added', async () => {
    for (const options of [
      { chosen: null },
      { lists: [], chosen: null },
      { chosen: 'L-9' },
    ] satisfies FakeOptions[]) {
      const { quickAdd, added } = fake(options);
      await assert.rejects(
        quickAdd.add('buy milk', 'auto'),
        refusedWith('no-default-list'),
        JSON.stringify(options),
      );
      assert.equal(added.length, 0);
    }
  });

  test('a list by a name there isn’t: read again, then refused', async () => {
    const { quickAdd, asked, added, setLists } = fake();
    await quickAdd.add('buy milk', 'auto');
    const before = asked.length;
    await assert.rejects(
      quickAdd.add('buy bread #garden', 'auto'),
      refusedWith('no-list'),
    );
    // Looked at again, in case it was made since.
    assert.equal(
      asked.slice(before).filter((one) => one === 'lists').length,
      1,
    );
    setLists([list('L-1', 'Reminders'), list('L-3', 'Garden')]);
    await quickAdd.add('buy seeds #garden', 'auto');
    assert.equal(added.at(-1)?.list, 'L-3');
  });

  test('a list that can’t be added to is refused', async () => {
    const { quickAdd, added } = fake({
      lists: [list('L-1', 'Reminders'), list('L-2', 'Shared', false)],
    });
    await assert.rejects(
      quickAdd.add('buy milk #shared', 'auto'),
      refusedWith('read-only-list'),
    );
    assert.equal(added.length, 0);
  });

  test('none are listed until Reminders is allowed', async () => {
    const { quickAdd, asked } = fake({ access: 'not-asked' });
    assert.deepEqual(await quickAdd.reminderLists(), {
      access: 'not-asked',
      lists: [],
      default: null,
    });
    assert.deepEqual(asked, ['look']);
  });
});

describe('what a line would become, as it is typed', () => {
  test('nothing is asked of macOS, and nothing added', async () => {
    const { quickAdd, asked, added } = fake({ access: 'not-asked' });
    const preview = await quickAdd.preview('call Priya tomorrow 4pm', 'auto');
    assert.equal(preview.kind, 'reminder');
    assert.equal(preview.access, 'not-asked');
    assert.equal(preview.problem, null);
    assert.deepEqual(asked, ['look']);
    assert.equal(added.length, 0);
  });

  test('typing doesn’t start the helper on every key', async () => {
    const { quickAdd, asked, later } = fake();
    for (const text of ['c', 'ca', 'cal', 'call']) {
      await quickAdd.preview(text, 'auto');
    }
    assert.deepEqual(asked, ['look', 'lists']);
    later(ACCESS_KEPT_MS);
    await quickAdd.preview('call S', 'auto');
    assert.deepEqual(asked, ['look', 'lists', 'look']);
  });

  test('the list it goes to, and why it can’t be added', async () => {
    const { quickAdd } = fake();
    const shopping = await quickAdd.preview('milk #shopping', 'auto');
    assert.equal(shopping.list, 'Shopping');
    const missing = await quickAdd.preview('milk #garden', 'auto');
    assert.equal(missing.problem, QUICK_ADD_WORDS['no-list']);
    const refused = await fake({ access: 'denied' }).quickAdd.preview(
      'buy milk',
      'auto',
    );
    assert.equal(refused.problem, QUICK_ADD_WORDS['reminders-not-allowed']);
    const noTime = await quickAdd.preview('buy milk', 'event');
    assert.equal(noTime.kind, 'event');
    assert.equal(noTime.problem, QUICK_ADD_WORDS['no-event']);
  });
});

describe('events and notes', () => {
  test('an event goes through the Agenda, from the line without its first word', async () => {
    const { quickAdd, events } = fake();
    const made = await quickAdd.add(
      'e: lunch with Sam #work friday 1pm',
      'auto',
    );
    assert.deepEqual(events, ['lunch with Sam friday 1pm']);
    assert.equal(made.kind, 'event');
    assert.equal(made.where, 'Calendar');
  });

  test('an event needs a day or a time', async () => {
    const { quickAdd, events } = fake();
    await assert.rejects(
      quickAdd.add('buy milk', 'event'),
      refusedWith('no-event'),
    );
    assert.deepEqual(events, []);
  });

  test('a note goes to Pad, with what is attached under it', async () => {
    const { quickAdd, pages } = fake();
    await quickAdd.add('idea: shorter intro', 'auto', {
      text: 'Selected words',
      link: 'https://example.com/',
    });
    assert.deepEqual(pages, [
      {
        id: 'P-1',
        title: 'shorter intro',
        text: 'shorter intro\n\nSelected words\n\nhttps://example.com/',
      },
    ]);
  });

  test('no Pad while the launcher is off: notes can’t be added', async () => {
    const { quickAdd, noPad } = fake();
    noPad();
    await assert.rejects(
      quickAdd.add('idea: x', 'auto'),
      refusedWith('notes-unavailable'),
    );
  });

  test('switched: the same line made as each kind', async () => {
    const { quickAdd, added, events, pages } = fake();
    const line = 'call Priya tomorrow 4pm';
    await quickAdd.add(line, 'reminder');
    await quickAdd.add(line, 'event');
    await quickAdd.add(line, 'note');
    assert.equal(added.length, 1);
    assert.deepEqual(events, [line]);
    assert.equal(pages[0].text, line);
  });

  test('a reminder takes what is attached as its notes and link', async () => {
    const { quickAdd, added } = fake();
    await quickAdd.add('read this later', 'auto', {
      text: 'A paragraph',
      link: 'https://example.com/article',
    });
    // Reminders doesn't show a link given as one, so it is in the notes too.
    assert.equal(added[0].notes, 'A paragraph\n\nhttps://example.com/article');
    assert.equal(added[0].link, 'https://example.com/article');
    await quickAdd.add('read this later', 'auto', {
      text: 'x'.repeat(10_000),
      link: 'https://example.com/article',
    });
    assert.ok((added[1].notes ?? '').length <= 10_000);
    assert.match(added[1].notes ?? '', /…\n\nhttps:\/\/example\.com\/article$/);
  });

  test('a repeat goes to Reminders with its first day', async () => {
    const { quickAdd, added } = fake();
    await quickAdd.add('water plants every monday 9am', 'auto');
    assert.deepEqual(added[0].repeat, {
      unit: 'week',
      interval: 1,
      weekdays: [1],
    });
    assert.deepEqual(added[0].due, {
      kind: 'timed',
      at: Date.parse('2026-12-14T09:00:00Z'),
    });
  });
});

describe('undo', () => {
  test('each kind taken back, by the token handed out', async () => {
    const { quickAdd, removed, binned, refreshed } = fake();
    const reminder = await quickAdd.add('buy milk', 'auto');
    const event = await quickAdd.add('lunch with Sam friday 1pm 45m', 'auto');
    const note = await quickAdd.add('idea: shorter intro', 'auto');
    assert.equal((await quickAdd.undo(reminder.token)).kind, 'reminder');
    assert.equal((await quickAdd.undo(event.token)).kind, 'event');
    assert.equal((await quickAdd.undo(note.token)).kind, 'note');
    assert.deepEqual(removed, ['R-1', 'E-1']);
    assert.deepEqual(binned, ['P-1']);
    // The week kept is read again without the event.
    assert.equal(refreshed(), 1);
  });

  test('only once, and only what Quick Add added', async () => {
    const { quickAdd, removed } = fake();
    const made = await quickAdd.add('buy milk', 'auto');
    await quickAdd.undo(made.token);
    await assert.rejects(quickAdd.undo(made.token), refusedWith('undo-gone'));
    await assert.rejects(quickAdd.undo('R-1'), refusedWith('undo-gone'));
    await assert.rejects(
      quickAdd.undo('0'.repeat(32)),
      refusedWith('undo-gone'),
    );
    assert.deepEqual(removed, ['R-1']);
  });

  test('two at once: the second finds nothing to undo', async () => {
    const { quickAdd, removed } = fake();
    const made = await quickAdd.add('buy milk', 'auto');
    const results = await Promise.allSettled([
      quickAdd.undo(made.token),
      quickAdd.undo(made.token),
    ]);
    assert.deepEqual(
      results.map(({ status }) => status),
      ['fulfilled', 'rejected'],
    );
    assert.deepEqual(removed, ['R-1']);
  });

  test('one removed in Reminders since is said to be gone', async () => {
    const { quickAdd, setAccess } = fake();
    const made = await quickAdd.add('buy milk', 'auto');
    setAccess('allowed');
    // The fake says an id it doesn't know is gone.
    (quickAdd as unknown as { made: { id: string }[] }).made[0].id = 'X';
    await assert.rejects(quickAdd.undo(made.token), refusedWith('undo-gone'));
  });

  test('⌘Z’s newest only for a few seconds', async () => {
    const { quickAdd, later } = fake();
    const made = await quickAdd.add('buy milk', 'auto');
    assert.equal(quickAdd.latest()?.token, made.token);
    later(10_001);
    assert.equal(quickAdd.latest(), null);
    // Its row can still undo it.
    assert.equal((await quickAdd.undo(made.token)).title, 'buy milk');
  });

  test('a failed undo is kept, to be tried again', async () => {
    const { quickAdd, noPad } = fake();
    const made = await quickAdd.add('idea: x', 'auto');
    noPad();
    await assert.rejects(
      quickAdd.undo(made.token),
      refusedWith('notes-unavailable'),
    );
    assert.equal(quickAdd.has(made.token), true);
  });
});

describe('what is attached', () => {
  test('text without controls, its lines kept; a link only http or https', () => {
    assert.deepEqual(checkAttachment(undefined), { text: null, link: null });
    assert.deepEqual(
      checkAttachment({ text: ' a\u0007b\r\nc ', link: 'https://example.com' }),
      { text: 'ab\nc', link: 'https://example.com/' },
    );
    assert.deepEqual(checkAttachment({ text: '   ' }), {
      text: null,
      link: null,
    });
    const long = checkAttachment({ text: 'x'.repeat(20_000) });
    assert.equal(long?.text?.length, 10_000);
    for (const bad of [
      { link: 'javascript:alert(1)' },
      { text: 7 },
      { path: '/etc/passwd' },
      'text',
      [],
      { text: 'x'.repeat(40_001) },
    ]) {
      assert.equal(checkAttachment(bad), null, JSON.stringify(bad));
    }
  });
});
