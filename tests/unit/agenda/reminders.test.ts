// SPDX-License-Identifier: GPL-3.0-or-later
// What goes to the Mac helper for Reminders, and what it answers: only the
// shapes the protocol names, each checked.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkDue,
  checkReminderAccessResult,
  checkReminderAddRequest,
  checkReminderAddResult,
  checkReminderLink,
  checkReminderListsResult,
  checkRemoveRequest,
  checkRemoveResult,
  checkRepeat,
} from '../../../shared/agenda/reminders';
import { checkHelperRequest } from '../../../shared/helper/checks';

const reminder = {
  title: 'Call Priya',
  notes: null,
  link: null,
  list: null,
  due: null,
  repeat: null,
};

describe('a reminder to add', () => {
  test('one with nothing more than a title', () => {
    assert.deepEqual(checkReminderAddRequest(reminder), reminder);
  });

  test('one with every part', () => {
    const full = {
      title: 'Water plants',
      notes: 'Line one\nLine two\twith a tab',
      link: 'https://example.com/page?a=1',
      list: 'L-1',
      due: { kind: 'timed', at: 1_800_000_000_000 },
      repeat: { unit: 'week', interval: 2, weekdays: [5, 1] },
    };
    assert.deepEqual(checkReminderAddRequest(full), {
      ...full,
      repeat: { unit: 'week', interval: 2, weekdays: [1, 5] },
    });
  });

  test('anything else is refused', () => {
    const bad: Record<string, unknown>[] = [
      { ...reminder, extra: 1 },
      { ...reminder, title: '' },
      { ...reminder, title: '   ' },
      { ...reminder, title: 'a\u0000b' },
      { ...reminder, title: 'x'.repeat(601) },
      { ...reminder, notes: 'a\u0007b' },
      { ...reminder, notes: 'x'.repeat(10_001) },
      { ...reminder, link: 'javascript:alert(1)' },
      { ...reminder, link: 'file:///etc/passwd' },
      { ...reminder, link: 'https://a:b@example.com/' },
      // Written otherwise than the parser writes it: not what was checked.
      { ...reminder, link: 'https://EXAMPLE.com' },
      { ...reminder, list: 'a\nb' },
      { ...reminder, list: 7 },
      { ...reminder, due: { kind: 'day', day: '2026-02-30' } },
      { ...reminder, due: { kind: 'timed', at: -1 } },
      { ...reminder, due: { kind: 'timed', at: 1.5 } },
      // A repeat with no day due.
      { ...reminder, repeat: { unit: 'day', interval: 1, weekdays: null } },
    ];
    for (const raw of bad) {
      assert.equal(checkReminderAddRequest(raw), null, JSON.stringify(raw));
    }
    const { title: _title, ...untitled } = reminder;
    assert.equal(checkReminderAddRequest(untitled), null);
  });

  test('through the helper’s own check of every request', () => {
    assert.deepEqual(checkHelperRequest('reminder-add', reminder), reminder);
    assert.equal(
      checkHelperRequest('reminder-add', { ...reminder, sneaky: true }),
      null,
    );
    assert.deepEqual(checkHelperRequest('reminder-remove', { id: 'R' }), {
      id: 'R',
    });
    assert.equal(checkHelperRequest('calendar-remove', { id: '' }), null);
  });
});

describe('when it is due and repeats', () => {
  test('a day or a moment', () => {
    assert.deepEqual(checkDue({ kind: 'day', day: '2026-12-25' }), {
      kind: 'day',
      day: '2026-12-25',
    });
    assert.equal(checkDue({ kind: 'day', day: '25/12/2026' }), null);
    assert.equal(checkDue({ kind: 'timed', at: 1, more: 2 }), null);
    assert.equal(checkDue({ kind: 'later' }), null);
  });

  test('a repeat: days of the week only weekly, each once', () => {
    assert.deepEqual(
      checkRepeat({ unit: 'month', interval: 3, weekdays: null }),
      {
        unit: 'month',
        interval: 3,
        weekdays: null,
      },
    );
    const bad = [
      { unit: 'month', interval: 1, weekdays: [1] },
      { unit: 'week', interval: 1, weekdays: [] },
      { unit: 'week', interval: 1, weekdays: [1, 1] },
      { unit: 'week', interval: 1, weekdays: [7] },
      { unit: 'week', interval: 0, weekdays: null },
      { unit: 'week', interval: 100, weekdays: null },
      { unit: 'hour', interval: 1, weekdays: null },
      { unit: 'week', interval: 1 },
    ];
    for (const raw of bad) {
      assert.equal(checkRepeat(raw), null, JSON.stringify(raw));
    }
  });

  test('a link: http or https only, as the parser writes it', () => {
    assert.equal(
      checkReminderLink('https://example.com/a b'),
      'https://example.com/a%20b',
    );
    assert.equal(
      checkReminderLink('http://example.com/'),
      'http://example.com/',
    );
    for (const bad of [
      'ftp://example.com/',
      'data:text/html,hi',
      'not a link',
      `https://example.com/${'a'.repeat(2048)}`,
      'https://example.com/\u0000',
    ]) {
      assert.equal(checkReminderLink(bad), null, bad);
    }
  });
});

describe('what the helper answers', () => {
  test('access, in one of its words only', () => {
    assert.deepEqual(checkReminderAccessResult({ access: 'not-asked' }), {
      access: 'not-asked',
    });
    // Reminders has no adding-only access.
    assert.equal(checkReminderAccessResult({ access: 'add-only' }), null);
  });

  test('lists, and the one new reminders go to', () => {
    const list = {
      id: 'L-1',
      title: 'Shopping',
      account: 'iCloud',
      colour: '#ff9500',
      writable: true,
    };
    assert.deepEqual(
      checkReminderListsResult({ lists: [list], default: 'L-1' }),
      {
        lists: [list],
        default: 'L-1',
      },
    );
    assert.deepEqual(checkReminderListsResult({ lists: [], default: null }), {
      lists: [],
      default: null,
    });
    for (const bad of [
      { lists: [list] },
      { lists: [{ ...list, colour: 'red' }], default: null },
      { lists: [{ ...list, writable: 'yes' }], default: null },
      { lists: 'all', default: null },
      { lists: [], default: 7 },
    ]) {
      assert.equal(checkReminderListsResult(bad), null, JSON.stringify(bad));
    }
  });

  test('what was added and taken back', () => {
    assert.deepEqual(checkReminderAddResult({ id: 'R', list: 'L' }), {
      id: 'R',
      list: 'L',
    });
    assert.equal(checkReminderAddResult({ id: 'R' }), null);
    assert.deepEqual(checkRemoveResult({ removed: false }), { removed: false });
    assert.equal(checkRemoveResult({ removed: 1 }), null);
    assert.equal(checkRemoveRequest({ id: 'R', all: true }), null);
  });
});
