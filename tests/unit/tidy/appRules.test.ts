// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy's rules for apps: when an app counts as unused, which of what is
// in ~/Library a removed app left (and that an installed app's never is),
// and what login items say.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { LibraryPlace } from '../../../shared/launcher/leftovers';
import { parsePlist } from '../../../shared/launcher/plist';
import {
  agentListable,
  agentText,
  agentTickedAtFirst,
  appKeptText,
  appMovable,
  appMoveRefusal,
  bundleIdOfEntry,
  checkable,
  DEFAULT_UNUSED_MONTHS,
  lastOpenedText,
  launchAgentFacts,
  monthsBefore,
  monthsSince,
  parseLoginItems,
  programName,
  removedAppIds,
  removedLeftovers,
  stillInUse,
  unusedFor,
  unusedListable,
  unusedMonths,
} from '../../../shared/tidy/apps';
import { TIDY_METHODS } from '../../../shared/tidy/api';
import { parseFoundIds } from '../../../src/tidy/apps';

const OWN = { bundleId: 'app.offlane.desktop', name: 'Offlane' };
const HOME = '/Users/sam';
const at = (text: string) => Date.parse(text);

describe('unused apps', () => {
  test('the months are one of those offered, else the default', () => {
    assert.equal(unusedMonths(12), 12);
    for (const bad of [5, '6', null, undefined, -3, 6.5, {}]) {
      assert.equal(unusedMonths(bad), DEFAULT_UNUSED_MONTHS, String(bad));
    }
  });

  test('months are counted as a calendar counts them', () => {
    assert.equal(
      monthsBefore(at('2026-12-08T10:00:00Z'), 6),
      at('2026-06-08T10:00:00Z'),
    );
    // A day past the end of a shorter month is its last.
    assert.equal(
      monthsBefore(at('2026-05-31T00:00:00Z'), 3),
      at('2026-02-28T00:00:00Z'),
    );
    assert.equal(
      monthsBefore(at('2028-05-31T00:00:00Z'), 3),
      at('2028-02-29T00:00:00Z'),
    );
    assert.equal(
      monthsBefore(at('2027-01-15T00:00:00Z'), 24),
      at('2025-01-15T00:00:00Z'),
    );
    assert.equal(
      monthsSince(at('2026-06-08T10:00:00Z'), at('2026-12-08T10:00:00Z')),
      6,
    );
    assert.equal(
      monthsSince(at('2026-06-09T00:00:00Z'), at('2026-12-08T10:00:00Z')),
      5,
    );
    assert.equal(
      monthsSince(at('2027-01-01T00:00:00Z'), at('2026-12-08T10:00:00Z')),
      0,
    );
  });

  test('an app is unused from the later of when it was opened and when it came', () => {
    const now = at('2026-12-08T00:00:00Z');
    const long = at('2025-01-01T00:00:00Z');
    const lately = at('2026-11-01T00:00:00Z');
    assert.equal(unusedFor({ lastUsed: long, addedAt: long }, now, 6), true);
    assert.equal(unusedFor({ lastUsed: lately, addedAt: long }, now, 6), false);
    // Installed last month and not opened yet: not unused.
    assert.equal(unusedFor({ lastUsed: null, addedAt: lately }, now, 6), false);
    // Never opened, and here for long: unused.
    assert.equal(unusedFor({ lastUsed: null, addedAt: long }, now, 6), true);
    // Nothing known: never called unused.
    assert.equal(unusedFor({ lastUsed: null, addedAt: null }, now, 6), false);
    assert.equal(
      unusedFor({ lastUsed: 0, addedAt: Number.NaN }, now, 6),
      false,
    );
    // Just inside and just past the line.
    const line = monthsBefore(now, 6);
    assert.equal(unusedFor({ lastUsed: line, addedAt: null }, now, 6), false);
    assert.equal(
      unusedFor({ lastUsed: line - 1, addedAt: null }, now, 6),
      true,
    );
    // A time in the future counts as now.
    assert.equal(
      unusedFor({ lastUsed: now + 1e10, addedAt: long }, now, 6),
      false,
    );
  });

  test('when it was opened, as its row says it', () => {
    const now = at('2026-12-08T00:00:00Z');
    assert.equal(lastOpenedText(null, now), 'No record of it being opened');
    assert.equal(
      lastOpenedText(at('2026-12-01T00:00:00Z'), now),
      'Opened this month',
    );
    assert.equal(
      lastOpenedText(at('2026-11-01T00:00:00Z'), now),
      'Last opened a month ago',
    );
    assert.equal(
      lastOpenedText(at('2026-03-01T00:00:00Z'), now),
      'Last opened 9 months ago',
    );
    assert.equal(
      lastOpenedText(at('2023-12-01T00:00:00Z'), now),
      'Last opened 3 years ago',
    );
  });

  test('only apps App Remover could remove are ever listed', () => {
    const app = (bundleId: string, where: string) => ({
      bundleId,
      path: where,
      name: 'Some App',
    });
    assert.equal(
      unusedListable(
        app('com.maker.notes', '/Applications/Notes.app'),
        HOME,
        OWN,
      ),
      true,
    );
    assert.equal(
      unusedListable(
        app('com.maker.notes', `${HOME}/Applications/Notes.app`),
        HOME,
        OWN,
      ),
      true,
    );
    for (const refused of [
      app('com.apple.Safari', '/Applications/Safari.app'),
      app('com.maker.calc', '/System/Applications/Calculator.app'),
      app(OWN.bundleId, '/Applications/Offlane.app'),
      app('com.maker.tool', '/opt/tools/Tool.app'),
      app('com.maker.inner', '/Applications/Big.app/Contents/Inner.app'),
      app('/Applications/NoId.app', '/Applications/NoId.app'),
    ]) {
      assert.equal(unusedListable(refused, HOME, OWN), false, refused.path);
    }
  });
});

describe('what removed apps left', () => {
  test('the bundle id an entry is named by', () => {
    const cases: [LibraryPlace, string, string | null][] = [
      ['Preferences', 'com.maker.gone.plist', 'com.maker.gone'],
      ['Caches', 'com.maker.gone', 'com.maker.gone'],
      [
        'Saved Application State',
        'com.maker.gone.savedstate',
        'com.maker.gone',
      ],
      ['HTTPStorages', 'com.maker.gone.binarycookies', 'com.maker.gone'],
      ['Group Containers', 'ABCDE12345.com.maker.gone', 'com.maker.gone'],
      ['Group Containers', 'group.com.maker.gone', 'com.maker.gone'],
      [
        'Preferences/ByHost',
        'com.maker.gone.0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0.plist',
        'com.maker.gone',
      ],
      ['Caches', 'Maker Notes', null],
      ['Preferences', 'loginwindow.plist', null],
      ['Preferences', 'com.maker', null],
      ['Caches', '.hidden.com.maker', null],
      ['Caches', '', null],
      ['Caches', 'com.maker.a b', null],
    ];
    for (const [place, name, id] of cases) {
      assert.equal(bundleIdOfEntry(place, name), id, `${place}/${name}`);
    }
  });

  test('anything something here may still use is never called gone', () => {
    const known = ['com.maker.notes', 'org.team.editor.pro'];
    assert.equal(stillInUse('com.apple.Safari', known), true);
    assert.equal(stillInUse('com.maker.notes', known), true);
    assert.equal(stillInUse('COM.MAKER.NOTES.helper', known), true);
    // The family of an app here: its maker's updater or another of its apps.
    assert.equal(stillInUse('com.maker.updater', known), true);
    // An id an app here is under.
    assert.equal(stillInUse('org.team.editor', known), true);
    assert.equal(stillInUse('com.other.gone', known), false);
  });

  const listing = (entries: Partial<Record<LibraryPlace, string[]>>) =>
    new Map(Object.entries(entries)) as Map<LibraryPlace, string[]>;

  test('a removed app’s leftovers are found, those of an installed app never shown', () => {
    const library = listing({
      'Application Support': [
        'com.gone.player',
        'Maker Notes',
        'com.maker.notes',
      ],
      Caches: [
        'com.gone.player',
        'com.gone.player.ShipIt',
        'com.maker.notes',
        'com.maker.updater',
        'com.apple.Safari',
        'app.offlane.desktop',
      ],
      Preferences: [
        'com.gone.player.plist',
        'com.maker.notes.plist',
        'com.apple.finder.plist',
        'loginwindow.plist',
      ],
      'Preferences/ByHost': [
        'com.gone.player.0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0.plist',
      ],
      'Group Containers': [
        'ABCDE12345.com.gone.player',
        'ABCDE12345.com.maker.shared',
        'group.com.apple.notes',
      ],
      Containers: ['com.gone.player.extension', 'com.maker.notes'],
      LaunchAgents: ['com.gone.player.agent.plist'],
    });
    const known = ['com.maker.notes', 'app.offlane.desktop'];
    assert.deepEqual(removedAppIds(library, known), ['com.gone.player']);
    const found = removedLeftovers(library, known);
    assert.deepEqual(
      found.map(({ place, name }) => `${place}/${name}`),
      [
        'Application Support/com.gone.player',
        'Caches/com.gone.player',
        'Caches/com.gone.player.ShipIt',
        'Preferences/com.gone.player.plist',
        'Preferences/ByHost/com.gone.player.0F1E2D3C-4B5A-6978-8796-A5B4C3D2E1F0.plist',
        'Containers/com.gone.player.extension',
        'Group Containers/ABCDE12345.com.gone.player',
        'LaunchAgents/com.gone.player.agent.plist',
      ],
    );
    assert.ok(found.every(({ appId }) => appId === 'com.gone.player'));
    // Once it is installed again, nothing of it is shown.
    assert.deepEqual(
      removedLeftovers(library, [...known, 'com.gone.player']),
      [],
    );
  });

  test('a group container two removed apps of one maker may share is never offered', () => {
    const library = listing({
      Caches: ['com.duo.one', 'com.duo.two'],
      'Group Containers': ['ABCDE12345.com.duo'],
    });
    const found = removedLeftovers(library, []);
    assert.deepEqual(
      found.map(({ name }) => name),
      ['com.duo.one', 'com.duo.two'],
    );
  });

  test('Spotlight’s answer names only the ids asked', () => {
    const out = [
      '/Volumes/Old/Player.app   kMDItemCFBundleIdentifier = "com.gone.player"',
      '/Applications/Other.app   kMDItemCFBundleIdentifier = "com.not.asked"',
      'garbage',
    ].join('\n');
    assert.deepEqual(
      parseFoundIds(out, ['com.Gone.Player', 'com.gone.other']),
      ['com.Gone.Player'],
    );
  });
});

describe('login items', () => {
  const plist = (body: string) =>
    parsePlist(
      `<?xml version="1.0"?><plist version="1.0"><dict>${body}</dict></plist>`,
    );

  test('what a LaunchAgent says, read from its plist', () => {
    assert.deepEqual(
      launchAgentFacts(
        plist(
          '<key>Label</key><string>com.maker.sync</string><key>ProgramArguments</key><array><string>/Applications/Maker Sync.app/Contents/MacOS/sync</string><string>--quiet</string></array><key>RunAtLoad</key><true/>',
        ),
      ),
      {
        label: 'com.maker.sync',
        program: '/Applications/Maker Sync.app/Contents/MacOS/sync',
        runAtLoad: true,
        keepAlive: false,
        disabled: false,
      },
    );
    const kept = launchAgentFacts(
      plist(
        '<key>Program</key><string>/usr/local/bin/tool</string><key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict><key>Disabled</key><true/>',
      ),
    );
    assert.equal(kept?.label, null);
    assert.equal(kept?.program, '/usr/local/bin/tool');
    assert.equal(kept?.keepAlive, true);
    assert.equal(kept?.disabled, true);
    // Values of the wrong kind are taken as not there.
    const odd = launchAgentFacts(
      plist(
        '<key>Label</key><integer>4</integer><key>ProgramArguments</key><string>x</string>',
      ),
    );
    assert.deepEqual([odd?.label, odd?.program], [null, null]);
    assert.equal(launchAgentFacts(null), null);
    assert.equal(launchAgentFacts(['a']), null);
  });

  test('Apple’s and Offlane’s own agents are never listed', () => {
    assert.equal(agentListable('com.apple.thing.plist', null, OWN), false);
    assert.equal(
      agentListable('renamed.plist', { label: 'com.apple.thing' }, OWN),
      false,
    );
    assert.equal(
      agentListable('app.offlane.desktop.helper.plist', null, OWN),
      false,
    );
    assert.equal(
      agentListable('com.maker.sync.plist', { label: 'com.maker.sync' }, OWN),
      true,
    );
  });

  test('what an agent does, and whether it is ticked', () => {
    const facts = {
      label: 'com.maker.sync',
      program: '/Applications/Maker Sync.app/Contents/MacOS/sync',
      runAtLoad: true,
      keepAlive: false,
      disabled: false,
    };
    assert.equal(
      agentText(facts, false),
      'Starts at login. It starts Maker Sync.',
    );
    assert.equal(
      agentText(facts, true),
      'Starts at login. What it starts is gone.',
    );
    assert.equal(
      agentText({ ...facts, disabled: true, program: null }, null),
      'Turned off.',
    );
    assert.match(agentText(null, null), /can’t be read/);
    assert.equal(agentTickedAtFirst(true), true);
    assert.equal(agentTickedAtFirst(false), false);
    assert.equal(agentTickedAtFirst(null), false);
    assert.equal(programName('/usr/local/bin/tool'), 'tool');
    assert.equal(checkable('tool'), false);
    assert.equal(checkable('/usr/local/bin/tool'), true);
    assert.equal(checkable(null), false);
  });

  test('System Events’ list is read a line at a time', () => {
    assert.deepEqual(
      parseLoginItems(
        'Maker Sync\t/Applications/Maker Sync.app\n\nbroken line\nA\tb\tc\nOther\t/Applications/Other.app\r\n',
      ),
      [
        { name: 'Maker Sync', path: '/Applications/Maker Sync.app' },
        { name: 'Other', path: '/Applications/Other.app' },
      ],
    );
  });
});

describe('the view', () => {
  test('only what isn’t kept may go, and why the rest stays is said', () => {
    assert.equal(appMovable({ kept: null }), true);
    for (const kept of ['running', 'apps-unknown', 'listed'] as const) {
      assert.equal(appMovable({ kept }), false);
      assert.ok(appMoveRefusal({ kept }));
    }
    assert.equal(appMoveRefusal({ kept: null }), null);
    assert.equal(appKeptText('running'), 'Kept: it’s open.');
    assert.equal(appKeptText(null), null);
  });

  test('every method is named once', () => {
    assert.equal(new Set(TIDY_METHODS).size, TIDY_METHODS.length);
    assert.ok(TIDY_METHODS.every((name) => name.startsWith('tidy.')));
  });
});
