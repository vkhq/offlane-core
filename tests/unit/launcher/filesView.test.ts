// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { APP_COMMANDS, checkItemId } from '../../../shared/launcher/commands';
import type { LauncherItem } from '../../../shared/launcher/types';
import {
  commandItems,
  NO_CONTEXT,
  type OrderedInput,
  orderedNotes,
  orderedSections,
} from '../../../src/launcher/ordered';

const file = (name: string): LauncherItem => ({
  id: `file:/Users/me/${name}`,
  source: 'file',
  title: name,
  actions: ['open'],
});

/** What a face is given for a query, with these files found. */
function answer(query: string, items: LauncherItem[] = []) {
  const input: OrderedInput = {
    query,
    now: 1_700_000_000_000,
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
      pins: { pinned: [], hidden: [] },
      returnOnFile: 'open',
      hints: [],
    },
    tools: [],
    main: { items: [] },
    files: { items, done: true },
    shown: NO_CONTEXT,
  };
  const sections = orderedSections(input);
  const rows = sections.flatMap((section) => section.items);
  return {
    headings: sections.map(({ heading }) => heading),
    notes: orderedNotes(input, rows.length).map(({ text }) => text),
  };
}

describe('the files view', () => {
  test('with nothing typed its rows are headed Recent Files, filters or not', () => {
    const rows = [file('a.txt')];
    assert.deepEqual(answer('f ', rows).headings, ['Recent Files']);
    assert.deepEqual(answer('f kind:pdf date:week', rows).headings, [
      'Recent Files',
    ]);
    assert.deepEqual(answer('f report', rows).headings, ['Files']);
    assert.deepEqual(answer('f report kind:pdf', rows).headings, ['Files']);
  });

  test('says what is missing when there is nothing to list', () => {
    assert.deepEqual(answer('f ').notes, ['No recent files']);
    assert.deepEqual(answer('f in:Documents').notes, ['No recent files']);
    assert.deepEqual(answer('f r').notes, ['Type part of a file’s name']);
    assert.deepEqual(answer('f report').notes, ['No results']);
    assert.deepEqual(answer('f report kind:pdf').notes, ['No results']);
    assert.deepEqual(answer('f ', [file('a.txt')]).notes, []);
  });
});

describe('the commands for searching inside files', () => {
  const ids = APP_COMMANDS.map(({ id }) => id as string);
  const listed = commandItems.map(({ id }) => id);

  test('Search File Contents is a command the launcher lists', () => {
    const item = commandItems.find(
      ({ id }) => id === 'command:search-file-contents',
    );
    assert.equal(item?.title, 'Search File Contents');
    assert.equal(item?.actions[0], 'run');
  });

  test('the row for more is a command, but never listed among them', () => {
    assert.ok(ids.includes('command:more-file-contents'));
    assert.ok(!listed.includes('command:more-file-contents'));
    assert.deepEqual(checkItemId('command:more-file-contents', new Set()), {
      kind: 'command',
      itemId: 'command:more-file-contents',
      id: 'command:more-file-contents',
    });
  });
});
