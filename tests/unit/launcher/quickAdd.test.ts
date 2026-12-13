// SPDX-License-Identifier: GPL-3.0-or-later
// Quick Add's view in the launcher: what a line would become as it is
// typed, ↵ to add it, its row to take it back, what is attached, and what
// is said where Reminders or the browser won't let Offlane.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { QuickAdd, type RemindersHelper } from '../../../src/agenda/quickAdd';
import {
  type PageAnswer,
  QuickAddView,
  REMINDERS_REFUSED,
} from '../../../src/launcher/features/quickAdd';
import { Views } from '../../../src/launcher/views';
import type { ReminderAccess } from '../../../shared/agenda/reminders';
import type { HelperRequests } from '../../../shared/helper/protocol';
import {
  checkItemId,
  checkRunRequest,
  ITEM_ACTIONS,
} from '../../../shared/launcher/commands';
import {
  QUICK_ADD_ID,
  QUICK_ADD_PAGE_ID,
  QUICK_ADD_SELECTION_ID,
  QUICK_ADD_UNDO_ID,
  quickAddFilter,
} from '../../../shared/launcher/quickAdd';
import type { RunDone } from '../../../shared/launcher/types';
import type {
  ListView,
  ViewPatch,
  ViewSection,
} from '../../../shared/launcher/views';

// Sunday 13 December 2026, 10am in London.
const NOW = Date.parse('2026-12-13T10:00:00Z');

interface Setup {
  access?: ReminderAccess;
  selected?: string | null;
  pasteReady?: boolean;
  browser?: boolean;
  page?: PageAnswer | Error;
}

function setUp(setup: Setup = {}) {
  let access: ReminderAccess = setup.access ?? 'allowed';
  const added: HelperRequests['reminder-add'][] = [];
  const removed: string[] = [];
  const pages: string[] = [];
  let selectionRead = 0;
  let pageRead = 0;
  const helper: RemindersHelper = {
    access: async (ask) => {
      if (ask && access === 'not-asked') access = 'denied';
      return access;
    },
    lists: async () => ({
      lists: [
        {
          id: 'L-1',
          title: 'Reminders',
          account: 'iCloud',
          colour: null,
          writable: true,
        },
      ],
      default: 'L-1',
    }),
    add: async (request) => {
      added.push(request);
      return { id: `R-${added.length}`, list: 'L-1' };
    },
    remove: async (id) => {
      removed.push(id);
      return true;
    },
    removeEvent: async () => true,
  };
  const core = new QuickAdd({
    helper: () => helper,
    agenda: { add: async () => ({}) as never, refresh: () => {} },
    notes: () => ({
      create: async ({ text }) => {
        pages.push(text);
        return { id: `P-${pages.length}` };
      },
      remove: async () => {},
    }),
    now: () => NOW,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
  });
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const view = new QuickAddView({
    quickAdd: core,
    views,
    use: {
      pasteReady: () => setup.pasteReady ?? true,
      selectedText: async () => {
        selectionRead += 1;
        return setup.selected ?? null;
      },
      browserInFront: () => setup.browser ?? false,
      readPage: async () => {
        pageRead += 1;
        if (setup.page instanceof Error) throw setup.page;
        return setup.page ?? { kind: 'link', link: 'https://example.com/a' };
      },
    },
    now: () => NOW,
    timeZone: () => 'Europe/London',
    locale: () => 'en-GB',
  });
  return {
    view,
    views,
    patches,
    added,
    removed,
    pages,
    selectionRead: () => selectionRead,
    pageRead: () => pageRead,
  };
}

const rowsOf = (sections: ViewSection[]) =>
  sections.flatMap(({ items }) => items);

async function opened(setup: Setup = {}) {
  const parts = setUp(setup);
  const pushed = await parts.view.open();
  assert.equal(pushed.kind, 'push');
  const { viewId, view: shown } = pushed as {
    viewId: string;
    view: ListView;
  };
  const type = (query: string, filter?: string) =>
    parts.views.search(viewId, query, filter);
  const run = (itemId: string, action: 'add' | 'undo') =>
    parts.view.run({
      kind: 'quick-add',
      itemId,
      action,
      query: '',
    }) as Promise<RunDone>;
  return { ...parts, viewId, shown, type, run };
}

describe('its rows', () => {
  test('are known only while the view is open, with Add and Undo', () => {
    const known = new Set([QUICK_ADD_ID]);
    assert.deepEqual(checkItemId(QUICK_ADD_ID, new Set(), known), {
      kind: 'quick-add',
      itemId: QUICK_ADD_ID,
    });
    assert.equal(checkItemId(QUICK_ADD_UNDO_ID, new Set(), known), null);
    assert.equal(checkItemId('quick-add:anything', new Set(), known), null);
    assert.deepEqual([...ITEM_ACTIONS['quick-add']], ['add', 'undo']);
    assert.equal(
      checkRunRequest(
        { itemId: QUICK_ADD_ID, action: 'trash', query: '' },
        new Set(),
        known,
      ),
      null,
    );
  });
});

describe('the view', () => {
  test('opens empty, its filter guessing, the selection kept to attach', async () => {
    const { shown, view } = await opened({ selected: '  Some words  ' });
    assert.equal(shown.title, 'Quick Add');
    assert.equal(shown.search, 'main');
    assert.deepEqual(shown.filter, quickAddFilter('auto'));
    // The line isn't the selection: it is only there to attach.
    assert.equal(shown.query, undefined);
    const [row] = rowsOf(shown.sections);
    assert.equal(row.id, QUICK_ADD_ID);
    assert.deepEqual(row.actions, []);
    assert.equal(view.has(QUICK_ADD_SELECTION_ID), true);
  });

  test('without Accessibility, nothing selected is read', async () => {
    const { selectionRead, view } = await opened({
      pasteReady: false,
      selected: 'secret',
    });
    assert.equal(selectionRead(), 0);
    assert.equal(view.has(QUICK_ADD_SELECTION_ID), false);
  });

  test('says what the line would become as it is typed', async () => {
    const { type, added } = await opened();
    const [reminder] = rowsOf(await type('call Priya tomorrow 4pm'));
    assert.equal(reminder.title, 'call Priya');
    assert.equal(reminder.subtitle, 'Reminder · Tomorrow 16:00 · Reminders');
    assert.equal(reminder.label, 'Reminder');
    assert.deepEqual(reminder.actions, ['add']);
    const [event] = rowsOf(await type('lunch with Sam friday 1pm 45m'));
    assert.equal(event.subtitle, 'Event · Friday 13:00–13:45');
    const [note] = rowsOf(await type('idea: shorter intro'));
    assert.equal(note.subtitle, 'Note · In Pad');
    // Nothing is made until ↵.
    assert.equal(added.length, 0);
  });

  test('the filter switches it, and an event needs a time', async () => {
    const { type } = await opened();
    const [asEvent] = rowsOf(await type('call Priya tomorrow 4pm', 'event'));
    assert.equal(asEvent.subtitle, 'Event · Tomorrow 16:00–17:00');
    const [noTime] = rowsOf(await type('buy milk', 'event'));
    assert.equal(noTime.subtitle, "That doesn't say when.");
    assert.deepEqual(noTime.actions, []);
    await assert.rejects(type('buy milk', 'task'), /Not one of its filters/);
  });
});

describe('adding and undoing', () => {
  test('↵ adds it, the field empties, and its row takes it back', async () => {
    const { type, run, added, removed, patches, view, viewId } = await opened();
    await type('call Priya tomorrow 4pm');
    const done = await run(QUICK_ADD_ID, 'add');
    assert.equal(done.toast, 'Added to Reminders');
    assert.equal(added.length, 1);
    assert.deepEqual(
      patches.find((patch) => patch.op === 'set-search'),
      { viewId, op: 'set-search', payload: { query: '', filter: 'auto' } },
    );
    const shownAfter = patches.at(-1);
    assert.equal(shownAfter?.op, 'set-items');
    const undoRow = rowsOf(
      (shownAfter as { payload: ViewSection[] }).payload,
    ).find(({ id }) => id === QUICK_ADD_UNDO_ID);
    assert.equal(undoRow?.title, 'Undo “call Priya”');
    assert.equal(view.has(QUICK_ADD_UNDO_ID), true);
    const undone = await run(QUICK_ADD_UNDO_ID, 'undo');
    assert.equal(undone.toast, 'Removed from Reminders');
    assert.deepEqual(removed, ['R-1']);
    assert.equal(view.has(QUICK_ADD_UNDO_ID), false);
  });

  test('⌘Z with nothing typed takes back what was just added', async () => {
    const { type, run, view, removed } = await opened();
    await type('buy milk');
    await run(QUICK_ADD_ID, 'add');
    assert.equal(await view.undoLatest(), 'Removed from Reminders');
    assert.deepEqual(removed, ['R-1']);
    assert.equal(await view.undoLatest(), null);
  });

  test('Reminders refused: nothing added, and where to allow it said', async () => {
    const { type, run, added } = await opened({ access: 'not-asked' });
    await type('buy milk');
    const done = await run(QUICK_ADD_ID, 'add');
    assert.equal(done.refused, REMINDERS_REFUSED);
    assert.equal(added.length, 0);
  });

  test('with the text that was selected', async () => {
    const { type, run, added } = await opened({ selected: 'Chapter two' });
    await type('read this later');
    await run(QUICK_ADD_SELECTION_ID, 'add');
    assert.equal(added[0].notes, 'Chapter two');
    assert.equal(added[0].link, null);
  });

  test('with the page in front, asked of the browser only then', async () => {
    const { type, run, added, pageRead } = await opened({ browser: true });
    const rows = rowsOf(await type('read this later'));
    assert.ok(rows.some(({ id }) => id === QUICK_ADD_PAGE_ID));
    assert.equal(pageRead(), 0);
    await run(QUICK_ADD_PAGE_ID, 'add');
    assert.equal(pageRead(), 1);
    assert.equal(added[0].link, 'https://example.com/a');
  });

  test('the browser refused, or not a web page: nothing added', async () => {
    const refused = await opened({
      browser: true,
      page: { kind: 'refused', browser: 'Safari' },
    });
    await refused.type('read this later');
    const done = await refused.run(QUICK_ADD_PAGE_ID, 'add');
    assert.equal(done.refused, 'Allow Offlane to control Safari');
    assert.equal(refused.added.length, 0);

    const local = await opened({
      browser: true,
      page: { kind: 'link', link: 'file:///Users/sam/notes.txt' },
    });
    await local.type('read this later');
    await assert.rejects(local.run(QUICK_ADD_PAGE_ID, 'add'));
    assert.equal(local.added.length, 0);
  });

  test('an event takes nothing attached', async () => {
    const { type } = await opened({ browser: true, selected: 'words' });
    const rows = rowsOf(await type('lunch with Sam friday 1pm 45m'));
    assert.deepEqual(
      rows.map(({ id }) => id),
      [QUICK_ADD_ID],
    );
  });

  test('once the panel hides, nothing of the view is left', async () => {
    const { type, view } = await opened({ selected: 'words' });
    await type('buy milk');
    view.clear();
    assert.equal(view.has(QUICK_ADD_ID), false);
    await assert.rejects(
      view.run({
        kind: 'quick-add',
        itemId: QUICK_ADD_ID,
        action: 'add',
        query: '',
      }),
      /Open Quick Add first/,
    );
  });
});
