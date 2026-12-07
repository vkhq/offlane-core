// SPDX-License-Identifier: GPL-3.0-or-later
// The launcher's Offlane Account row: found by its name and each of its
// keywords while sign-in is on, in the answer a face draws; found by none
// of them while it is off; and never among the commands a face lists for
// itself, which would show it whatever the switch says.

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { APP_COMMANDS } from '../../../shared/launcher/commands';
import type { PinState } from '../../../shared/launcher/pins';
import {
  ACCOUNT_ID,
  ACCOUNT_PAGE,
  accountAllows,
  accountItem,
  accountRows,
} from '../../../src/launcher/features/account';
import type { Learnt } from '../../../src/launcher/search';
import {
  commandItems,
  NO_CONTEXT,
  type OrderedInput,
  orderedSections,
} from '../../../src/launcher/ordered';

const NOW = 1_700_000_000_000;
const WORDS = ['account', 'sign in', 'sign out', 'profile'];
const noPins: PinState = { pinned: [], hidden: [] };
const nothingLearnt: Learnt = { frecency: {}, affinity: {} };

const rows = (
  text: string,
  on: boolean,
  given: Partial<Parameters<typeof accountRows>[1]> = {},
) =>
  accountRows(text, {
    on,
    learnt: nothingLearnt,
    pins: noPins,
    now: NOW,
    ...given,
  });

/** The sections a face is given for a search, with the service's rows. */
function sections(query: string, on: boolean, pins = noPins) {
  const input: OrderedInput = {
    query,
    now: NOW,
    state: {
      enabledExternal: [],
      ready: [],
      cantRun: {},
      frecency: {},
      affinity: {},
      aliases: {},
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: false,
      pins,
      returnOnFile: 'open',
      hints: [],
    },
    tools: [],
    main: { items: rows(query, on, { pins }) },
    files: { items: [], done: true },
    shown: NO_CONTEXT,
  };
  return orderedSections(input);
}

const listed = (query: string, on: boolean, pins = noPins) =>
  sections(query, on, pins).flatMap(({ items }) => items.map(({ id }) => id));

describe('the Offlane Account row', () => {
  test('is the command the list names, with its keywords', () => {
    const item = accountItem();
    assert.equal(item.id, ACCOUNT_ID);
    assert.equal(item.source, 'command');
    assert.equal(item.title, 'Offlane Account');
    assert.equal(item.subtitle, 'Offlane');
    assert.deepEqual(item.keywords, WORDS);
    assert.equal(item.actions[0], 'run');
  });

  test('is found by its name and by each keyword while sign-in is on', () => {
    for (const text of ['Offlane Account', ...WORDS]) {
      const found = rows(text, true);
      assert.deepEqual(
        found.map(({ item }) => item.id),
        [ACCOUNT_ID],
        text,
      );
      assert.ok(found[0].score > 0, text);
      // And it is in the answer a face draws, among the results.
      const results = sections(text, true).find(
        ({ heading }) => heading === 'Results',
      );
      assert.ok(
        results?.items.some(({ id }) => id === ACCOUNT_ID),
        text,
      );
    }
  });

  test('is found by part of a keyword, as other rows are', () => {
    assert.equal(rows('acc', true).length, 1);
    assert.equal(rows('sign', true).length, 1);
  });

  test('is not found by words that aren’t its own', () => {
    assert.deepEqual(rows('compress', true), []);
  });

  test('is found by nothing while sign-in is off', () => {
    for (const text of ['Offlane Account', 'acc', 'sign', ...WORDS]) {
      assert.deepEqual(rows(text, false), [], text);
      assert.ok(!listed(text, false).includes(ACCOUNT_ID), text);
    }
  });

  test('is not on the empty launcher while sign-in is off, even pinned or used', () => {
    const pins = { pinned: [ACCOUNT_ID], hidden: [] };
    const learnt = {
      frecency: { [ACCOUNT_ID]: [5, NOW] as [number, number] },
      affinity: {},
    };
    assert.deepEqual(rows('', false, { pins, learnt }), []);
    assert.ok(!listed('', false, pins).includes(ACCOUNT_ID));
  });

  test('is on the empty launcher only once used or pinned', () => {
    assert.deepEqual(rows('', true), []);
    const pins = { pinned: [ACCOUNT_ID], hidden: [] };
    assert.deepEqual(
      rows('', true, { pins }).map(({ item }) => item.id),
      [ACCOUNT_ID],
    );
    const pinned = sections('', true, pins).find(
      ({ heading }) => heading === 'Pinned',
    );
    assert.deepEqual(
      pinned?.items.map(({ id }) => id),
      [ACCOUNT_ID],
    );
    const learnt = {
      frecency: { [ACCOUNT_ID]: [5, NOW] as [number, number] },
      affinity: {},
    };
    assert.equal(rows('', true, { learnt }).length, 1);
  });

  test('is found nowhere once hidden from the launcher', () => {
    const pins = { pinned: [], hidden: [ACCOUNT_ID] };
    assert.deepEqual(rows('account', true, { pins }), []);
  });

  test('is never among the commands a face lists for itself', () => {
    // A face that lists the commands without asking would show it with
    // sign-in off: it is left out of that list as an unlisted command is.
    const command = APP_COMMANDS.find(({ id }) => id === ACCOUNT_ID);
    assert.ok(command && 'unlisted' in command && command.unlisted);
    assert.ok(!commandItems.some(({ id }) => id === ACCOUNT_ID));
  });

  test('opens Settings on its Account page', () => {
    assert.equal(ACCOUNT_PAGE, '/settings/account');
  });

  test('may be acted on only while sign-in is on; other items always', () => {
    assert.equal(accountAllows(ACCOUNT_ID, true), true);
    assert.equal(accountAllows(ACCOUNT_ID, false), false);
    assert.equal(accountAllows('command:settings', false), true);
    assert.equal(accountAllows(undefined, false), true);
  });
});
