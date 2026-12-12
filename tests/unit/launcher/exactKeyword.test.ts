// SPDX-License-Identifier: GPL-3.0-or-later
// A word a row goes by, typed whole, puts it first in the main search: "dl"
// lists the Downloads folder above every app that merely holds the letters,
// though apps are otherwise listed before the other kinds. Checked over the
// real tools, commands and System Settings panes, with the apps a Mac has
// scored as the service scores them, so everyday searches are seen not to
// get worse.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { searchCommonFolders } from '../../../shared/launcher/commonFolders';
import {
  appsFirst,
  leadersFirst,
  leadOf,
  rankScored,
} from '../../../shared/launcher/rank';
import type { LauncherItem, ScoredItem } from '../../../shared/launcher/types';
import {
  NO_CONTEXT,
  type OrderedInput,
  orderedAnswer,
  type ToolRow,
} from '../../../src/launcher/ordered';
import { toolItems } from '../launcherItems';

const HOME = '/Users/someone';
const NOW = Date.UTC(2026, 11, 12);

const APPS = [
  'App Store',
  'Calculator',
  'Calendar',
  'Digital Colour Meter',
  'Disk Utility',
  'DVD Player',
  'Google Chrome',
  'IDLE',
  'Mail',
  'Music',
  'Notes',
  'Photos',
  'Preview',
  'Safari',
  'Slack',
  'Spotify',
  'System Settings',
  'Terminal',
  'Trimmer',
].map(
  (name): LauncherItem => ({
    id: `app:/Applications/${name}.app`,
    source: 'app',
    title: name,
    actions: ['open'],
  }),
);

const TOOLS: ToolRow[] = toolItems.map((item) => ({
  item,
  featured: false,
  readiness: { id: item.id.slice('tool:'.length) },
}));

type Frecency = OrderedInput['state']['frecency'];

/** What the service sends for `query`: its apps and the common folders,
 *  ranked as it ranks them. */
function fromService(query: string, frecency: Frecency): ScoredItem[] {
  const learnt = { frecency, affinity: {}, now: NOW };
  return [
    ...rankScored(query, APPS, learnt, 60),
    ...searchCommonFolders(query, {
      home: HOME,
      learnt,
      pinned: [],
      hidden: [],
      exists: () => true,
    }),
  ];
}

/** The ids of the Results section for `query`, in order. */
function results(query: string, frecency: Frecency = {}): string[] {
  const answer = orderedAnswer({
    query,
    now: NOW,
    state: {
      enabledExternal: [],
      ready: TOOLS.map(({ readiness }) => readiness.id),
      cantRun: {},
      frecency,
      affinity: {},
      aliases: {},
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: true,
      pins: { pinned: [], hidden: [] },
      returnOnFile: 'open',
      hints: [],
    },
    tools: TOOLS,
    main: { items: fromService(query, frecency) },
    files: { items: [], done: true },
    shown: NO_CONTEXT,
  });
  const found = answer.sections.find(({ heading }) => heading === 'Results');
  return (found?.items ?? []).map(({ id }) => id);
}

const appId = (name: string) => `app:/Applications/${name}.app`;

describe('an exact keyword leads the main search', () => {
  test('"dl" puts Downloads first, above apps that hold the letters', () => {
    const found = results('dl');
    assert.equal(found[0], 'folder:downloads');
    // The apps are still listed, after it.
    assert.ok(found.includes(appId('IDLE')));
  });

  test('"apps" puts Applications first, above App Store', () => {
    assert.equal(results('apps')[0], 'folder:applications');
  });

  test('the other words the folders go by lead too', () => {
    assert.equal(results('bin')[0], 'folder:trash');
    assert.equal(results('docs')[0], 'folder:documents');
    assert.equal(results('icloud')[0], 'folder:icloud-drive');
  });

  test('an app whose name starts with what is typed still comes first', () => {
    assert.equal(results('saf')[0], appId('Safari'));
    assert.equal(results('trim')[0], appId('Trimmer'));
    assert.equal(results('music')[0], appId('Music'));
    assert.equal(results('photos')[0], appId('Photos'));
    assert.equal(results('s')[0], appId('Safari'));
  });

  test('typical searches don’t get worse', () => {
    assert.equal(results('chrome')[0], appId('Google Chrome'));
    assert.equal(results('cv')[0], 'tool:compress-video');
    // A title holding the words comes before a row that only goes by them.
    const trash = results('trash');
    assert.equal(trash[0], 'folder:trash');
    assert.ok(
      trash.indexOf('command:system-empty-trash') <
        trash.indexOf('command:clear-out-screenshots'),
    );
    const night = results('night shift');
    assert.ok(night.length > 0);
    assert.equal(leadOf('night shift', { title: '', keywords: [] }), 0);
  });

  test('use still breaks ties among rows named alike', () => {
    const plain = results('d');
    const used = results('d', {
      [appId('Disk Utility')]: [20, NOW],
    });
    assert.equal(used[0], appId('Disk Utility'));
    assert.notEqual(plain[0], appId('Disk Utility'));
  });
});

describe('leadOf', () => {
  const row = (title: string, keywords?: string[]) => ({ title, keywords });

  test('its title typed whole leads most, run together or not', () => {
    assert.equal(leadOf('downloads', row('Downloads')), 2);
    assert.equal(leadOf('wifi', row('Wi-Fi')), 2);
    assert.equal(leadOf('  Music ', row('Music')), 2);
  });

  test('a start of a word of its title, or a whole keyword, leads', () => {
    assert.equal(leadOf('saf', row('Safari')), 1);
    assert.equal(leadOf('trash', row('Empty Trash')), 1);
    assert.equal(leadOf('dl', row('Downloads', ['dl', 'download'])), 1);
    assert.equal(leadOf('DL', row('Downloads', ['dl'])), 1);
    assert.equal(leadOf('nightshift', row('Displays', ['night shift'])), 1);
    assert.equal(leadOf('~', row('Home', ['~'])), 1);
  });

  test('weaker matches don’t lead', () => {
    assert.equal(leadOf('dl', row('IDLE')), 0);
    assert.equal(leadOf('dl', row('DVD Player')), 0);
    // Part of a keyword, or initials, or words run together.
    assert.equal(leadOf('down', row('Files', ['download'])), 0);
    assert.equal(leadOf('cv', row('Convert Video')), 0);
    assert.equal(leadOf('apps', row('App Store')), 0);
    assert.equal(leadOf('', row('Anything')), 0);
  });
});

describe('leadersFirst', () => {
  const item = (
    id: string,
    source: LauncherItem['source'],
    title: string,
    keywords?: string[],
  ) => ({ id, source, title, keywords });

  test('rows named surely come first, apps first among each', () => {
    const given = [
      item('t1', 'tool', 'Download Video'),
      item('a1', 'app', 'IDLE'),
      item('f1', 'file', 'Downloads', ['dl']),
      item('a2', 'app', 'DL Manager'),
      item('c1', 'command', 'Dl'),
    ];
    assert.deepEqual(
      leadersFirst('dl', given).map(({ id }) => id),
      ['c1', 'a2', 'f1', 'a1', 't1'],
    );
  });

  test('with nothing named surely, it is appsFirst', () => {
    const given = [
      item('t1', 'tool', 'Convert Video'),
      item('a1', 'app', 'Calvados'),
    ];
    assert.deepEqual(leadersFirst('cv', given), appsFirst(given));
  });
});
