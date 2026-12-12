// SPDX-License-Identifier: GPL-3.0-or-later
// A word a row goes by, typed whole, puts it first in the main search: "dl"
// lists the Downloads folder above every app that merely holds the letters,
// though apps are otherwise listed before the other kinds. Among the rows
// named so, what the person made leads, then the launcher's own folders,
// then tools and commands, then apps. Checked over the real tools, commands
// and System Settings panes, with the apps a Mac has scored as the service
// scores them, so everyday searches are seen not to get worse.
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

type Quicklinks = OrderedInput['state']['quicklinks'];

/** The ids of the Results section for `query`, in order. */
function results(
  query: string,
  frecency: Frecency = {},
  quicklinks: Quicklinks = [],
): string[] {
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
      quicklinks,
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

  test('an app named surely comes first when nothing else is', () => {
    assert.equal(results('saf')[0], appId('Safari'));
    assert.equal(results('chrome')[0], appId('Google Chrome'));
    assert.equal(results('notes')[0], appId('Notes'));
  });

  test('a folder comes before an app named as surely', () => {
    // Both are named by their whole title.
    const music = results('music');
    assert.equal(music[0], 'folder:music');
    assert.equal(music[1], appId('Music'));
    // A word it goes by names the folder as surely as a title does.
    const photos = results('photos');
    assert.equal(photos[0], 'folder:pictures');
    assert.equal(photos[1], appId('Photos'));
  });

  test('a tool comes before an app named as surely', () => {
    const trim = results('trim');
    assert.equal(trim[0], 'tool:trim-audio');
    assert.ok(trim.indexOf('tool:trim-video') < trim.indexOf(appId('Trimmer')));
  });

  test('a whole title typed still puts an app above a tool going by it', () => {
    const music = results('music');
    assert.ok(
      music.indexOf(appId('Music')) < music.indexOf('tool:extract-audio'),
    );
    const photos = results('photos');
    assert.ok(
      photos.indexOf(appId('Photos')) < photos.indexOf('tool:compress-images'),
    );
    assert.equal(results('mail')[0], appId('Mail'));
  });

  test('a quicklink the person made leads a folder named the same', () => {
    const links: Quicklinks = [
      { id: 'q1', name: 'Downloads Page', arguments: [], icon: 'link' },
      {
        id: 'q2',
        name: 'Share Drive',
        tags: ['dl'],
        arguments: [],
        icon: 'link',
      },
    ];
    const downloads = results('downloads', {}, links);
    assert.equal(downloads[0], 'quicklink:q1');
    assert.equal(downloads[1], 'folder:downloads');
    // Named only by a word it goes by (a tag), it still leads.
    const dl = results('dl', {}, links);
    assert.equal(dl[0], 'quicklink:q2');
    assert.equal(dl[1], 'folder:downloads');
    // Not named by what is typed, it doesn't.
    assert.equal(results('docs', {}, links)[0], 'folder:documents');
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

  test('use still breaks ties among rows of a kind named alike', () => {
    const plain = results('d');
    assert.equal(plain[0], 'folder:desktop');
    const used = results('d', { 'folder:downloads': [20, NOW] });
    assert.equal(used[0], 'folder:downloads');
    // Among the apps, too, below every row of another kind named alike.
    const apps = (found: string[]) =>
      found.filter((id) => id.startsWith('app:'));
    assert.notEqual(apps(plain)[0], appId('Disk Utility'));
    const usedApp = results('d', { [appId('Disk Utility')]: [20, NOW] });
    assert.equal(apps(usedApp)[0], appId('Disk Utility'));
    assert.ok(
      usedApp.indexOf('tool:delete-pages') <
        usedApp.indexOf(appId('Disk Utility')),
    );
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

  const ids = (query: string, given: ReturnType<typeof item>[]) =>
    leadersFirst(query, given).map(({ id }) => id);

  test('rows named surely come first, by kind', () => {
    const given = [
      item('t1', 'tool', 'Download Video'),
      item('a1', 'app', 'IDLE'),
      item('a2', 'app', 'DL Manager'),
      item('t2', 'tool', 'Get Video', ['dl']),
      item('f1', 'file', 'Downloads', ['dl']),
      item('c1', 'command', 'Dl'),
    ];
    // The folder, by a word it goes by, above the command it is the title
    // of; then the tool going by "dl", then the app it starts, then the
    // rest, apps first.
    assert.deepEqual(ids('dl', given), ['f1', 'c1', 't2', 'a2', 'a1', 't1']);
  });

  test('"dl": Downloads above a tool going by it, above IDLE', () => {
    const given = [
      item('a1', 'app', 'IDLE'),
      item('t1', 'tool', 'Get Video', ['dl']),
      item('f1', 'file', 'Downloads', ['dl', 'download']),
    ];
    assert.deepEqual(ids('dl', given), ['f1', 't1', 'a1']);
  });

  test('"apps": Applications above the Apps app and App Store', () => {
    const given = [
      item('a1', 'app', 'Apps'),
      item('a2', 'app', 'App Store'),
      item('f1', 'file', 'Applications', ['apps']),
    ];
    assert.deepEqual(ids('apps', given), ['f1', 'a1', 'a2']);
  });

  test('what the person made leads, however it is named', () => {
    const given = [
      item('a1', 'app', 'Music'),
      item('f1', 'file', 'Music'),
      item('t1', 'tool', 'Music'),
      item('n1', 'snippet', 'Signature', ['music']),
      item('s1', 'script', 'Music Mood'),
      item('q1', 'quicklink', 'Music Charts'),
    ];
    assert.deepEqual(ids('music', given), ['n1', 's1', 'q1', 'f1', 't1', 'a1']);
  });

  test('a whole title leads a word, then tools, apps and commands', () => {
    const given = [
      item('t1', 'tool', 'Extract Audio', ['music']),
      item('a2', 'app', 'Music Box'),
      item('c2', 'command', 'Music Player'),
      item('a1', 'app', 'Music'),
      item('c1', 'command', 'Music'),
    ];
    // The app, then the command, it is the title of; then those named by a
    // word: the tool, the app, then the command.
    assert.deepEqual(ids('music', given), ['a1', 'c1', 't1', 'a2', 'c2']);
  });

  test('"saf": Safari above a command that starts so', () => {
    const given = [
      item('c1', 'command', 'Safe Mode Help'),
      item('a1', 'app', 'Safari'),
    ];
    assert.deepEqual(ids('saf', given), ['a1', 'c1']);
  });

  test('"trim": Trim Audio, a tool, above Trimmer, an app', () => {
    const given = [
      item('a1', 'app', 'Trimmer'),
      item('t1', 'tool', 'Trim Audio'),
    ];
    assert.deepEqual(ids('trim', given), ['t1', 'a1']);
  });

  test('"downloads": the folder, then the commands that hold the word', () => {
    const given = [
      item('c1', 'command', 'Show Downloads'),
      item('c2', 'command', 'Clear Downloads'),
      item('f1', 'file', 'Downloads', ['dl', 'download']),
    ];
    assert.deepEqual(ids('downloads', given), ['f1', 'c1', 'c2']);
  });

  test('named as surely, settings and commands come after apps', () => {
    const given = [
      item('s1', 'setting', 'Display Resolution'),
      item('c1', 'command', 'Display Off'),
      item('a1', 'app', 'Display Menu'),
      item('t1', 'tool', 'Display Video', ['display']),
    ];
    assert.deepEqual(ids('display', given), ['t1', 'a1', 's1', 'c1']);
  });

  test('a row matched weakly never leads one named surely', () => {
    const given = [
      item('q1', 'quicklink', 'Wireless Safety'),
      item('a1', 'app', 'Safari'),
    ];
    assert.deepEqual(ids('saf', given), ['q1', 'a1']);
    assert.deepEqual(ids('afe', given), ['a1', 'q1']);
  });

  test('with nothing named surely, it is appsFirst', () => {
    const given = [
      item('t1', 'tool', 'Convert Video'),
      item('a1', 'app', 'Calvados'),
    ];
    assert.deepEqual(leadersFirst('cv', given), appsFirst(given));
  });
});
