// SPDX-License-Identifier: GPL-3.0-or-later
// Disk Tidy for apps, on a fixture home folder: unused apps, what removed
// apps left and login items are found, and what is moved to the Trash is
// looked at again first. Nothing of an installed app is ever shown, and
// nothing kept is ever moved.
import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { AppTidyItem } from '../../../shared/tidy/apps';
import type { KeptApp } from '../../../shared/tidy/rules';
import {
  AppTidy,
  type AppTidyDeps,
  type AppUses,
  type InstalledApp,
} from '../../../src/tidy/apps';

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse('2026-12-08T12:00:00Z');
const LONG_AGO = NOW - 400 * DAY;
const LATELY = NOW - 10 * DAY;
const OWN = { bundleId: 'app.offlane.desktop', name: 'Offlane' };

// The temporary folder is reached through a link on macOS: resolved, so
// paths compare as the scanner sees them.
const ROOT = realpathSync(mkdtempSync(path.join(tmpdir(), 'app-tidy-')));
after(() => rmSync(ROOT, { recursive: true, force: true }));
let homes = 0;

function put(file: string, bytes = 1_000) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, Buffer.alloc(bytes));
}

function agent(file: string, label: string, program: string) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>Label</key><string>${label}</string>
<key>ProgramArguments</key><array><string>${program}</string></array>
<key>RunAtLoad</key><true/>
</dict></plist>`,
  );
}

/** A home folder with apps in ~/Applications, things removed and
 *  installed apps left in ~/Library, and LaunchAgents. */
function fixture() {
  const home = path.join(ROOT, `home-${(homes += 1)}`);
  const at = (...parts: string[]) => path.join(home, ...parts);
  const outside = path.join(ROOT, `outside-${homes}`);
  put(path.join(outside, 'elsewhere.bin'), 5_000);
  // Apps: one unused, one used lately, one unused but open, one Apple's.
  put(at('Applications/Old Player.app/Contents/MacOS/player'), 30_000);
  put(at('Applications/Notes.app/Contents/MacOS/notes'), 20_000);
  put(at('Applications/Busy.app/Contents/MacOS/busy'), 10_000);
  put(at('Applications/Safari.app/Contents/MacOS/safari'), 10_000);
  // What a removed app left, and what installed ones keep.
  put(at('Library/Application Support/com.gone.player/db'), 8_000);
  put(at('Library/Caches/com.gone.player/a'), 4_000);
  put(at('Library/Preferences/com.gone.player.plist'), 300);
  put(at('Library/Caches/com.maker.notes/a'), 2_000);
  put(at('Library/Caches/com.maker.updater/a'), 2_000);
  put(at('Library/Caches/com.apple.Safari/a'), 2_000);
  put(at('Library/Caches/app.offlane.desktop/a'), 2_000);
  put(at('Library/Preferences/com.busy.app.plist'), 300);
  // An agent whose program is gone, one whose program is there, Apple's.
  const program = at('bin/tool');
  put(program, 100);
  agent(
    at('Library/LaunchAgents/com.gone.player.agent.plist'),
    'com.gone.player.agent',
    '/Applications/Old Player.app/Contents/MacOS/gone-helper',
  );
  agent(
    at('Library/LaunchAgents/org.tools.runner.plist'),
    'org.tools.runner',
    program,
  );
  agent(
    at('Library/LaunchAgents/com.apple.thing.plist'),
    'com.apple.thing',
    '/usr/libexec/thing',
  );
  // What the running tool keeps is still its own.
  put(at('Library/Caches/org.tools.runner/a'), 2_000);
  return { home, at, outside };
}

function apps(home: string): InstalledApp[] {
  const app = (bundleId: string, name: string, file = name) => ({
    bundleId,
    name,
    path: path.join(home, 'Applications', `${file}.app`),
  });
  return [
    app('com.old.player', 'Old Player'),
    app('com.maker.notes', 'Notes'),
    app('com.busy.app', 'Busy'),
    app('com.apple.Safari', 'Safari'),
  ];
}

function makeTidy(home: string, patch: Partial<AppTidyDeps> = {}) {
  const trashed: string[] = [];
  const installed = apps(home);
  const uses = new Map<string, { lastUsed: number }>([
    [installed[0].path, { lastUsed: LONG_AGO }],
    [installed[1].path, { lastUsed: LATELY }],
    [installed[2].path, { lastUsed: LONG_AGO }],
  ]);
  const running: KeptApp[] = [
    { bundleId: 'com.busy.app', path: installed[2].path },
  ];
  const state = {
    installed,
    uses: uses as Map<string, { lastUsed: number }> | null,
    running: running as KeptApp[] | null,
  };
  const deps: AppTidyDeps = {
    home,
    installed: async () => state.installed,
    uses: async () => state.uses as AppUses | null,
    running: () => state.running,
    own: OWN,
    appName: 'Offlane',
    addedAt: async () => LONG_AGO,
    trash: async (file) => {
      trashed.push(file);
      rmSync(file, { recursive: true, force: true });
    },
    now: () => NOW,
    ...patch,
  };
  return { tidy: new AppTidy(deps), trashed, state };
}

function everything(tidy: AppTidy, section?: string): AppTidyItem[] {
  const all: AppTidyItem[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const page = tidy.items({ section, offset, limit: 2 });
    all.push(...page.items);
    offset = page.next;
  }
  return all;
}

const labels = (items: readonly AppTidyItem[]) =>
  items.map(({ label }) => label).sort();

const byLabel = (tidy: AppTidy, label: string) => {
  const found = everything(tidy).find((item) => item.label === label);
  assert.ok(found, label);
  return found;
};

describe('the scan', () => {
  test('finds unused apps, removed apps’ leftovers and login items', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    const report = await tidy.scan();
    assert.equal(report.months, 6);
    assert.deepEqual(
      report.groups.map(({ section, state }) => [section, state]),
      [
        ['unused-apps', 'found'],
        ['leftovers', 'found'],
        ['login-items', 'found'],
      ],
    );
    // Notes was opened lately, Safari is Apple's.
    assert.deepEqual(labels(everything(tidy, 'unused-apps')), [
      'Busy',
      'Old Player',
    ]);
    const player = byLabel(tidy, 'Old Player');
    assert.equal(player.detail, 'Last opened 13 months ago');
    assert.equal(player.ticked, false);
    assert.equal(player.kept, null);
    assert.ok(player.bytes >= 30_000);
    assert.equal(byLabel(tidy, 'Busy').kept, 'running');
    // Only what the removed app left; never Notes', its maker's updater,
    // Apple's, Offlane's or a running agent's.
    assert.deepEqual(labels(everything(tidy, 'leftovers')), [
      '~/Library/Application Support/com.gone.player',
      '~/Library/Caches/com.gone.player',
      '~/Library/Preferences/com.gone.player.plist',
    ]);
    const left = byLabel(tidy, '~/Library/Caches/com.gone.player');
    assert.match(left.detail, /com\.gone\.player, which is no longer/);
    assert.equal(left.ticked, false);
    // Agents: Apple's isn't listed; the one whose program is gone is ticked.
    const agents = everything(tidy, 'login-items');
    assert.deepEqual(labels(agents), [
      '~/Library/LaunchAgents/com.gone.player.agent.plist',
      '~/Library/LaunchAgents/org.tools.runner.plist',
    ]);
    const gone = agents.find(({ label }) => label.includes('com.gone'));
    assert.equal(gone?.ticked, true);
    assert.match(gone?.detail ?? '', /What it starts is gone/);
    const runner = agents.find(({ label }) => label.includes('org.tools'));
    assert.equal(runner?.ticked, false);
    assert.match(runner?.detail ?? '', /It starts tool/);
    // Paths stay in the core: an item names none outside the home folder.
    for (const item of everything(tidy)) {
      assert.ok(!item.label.includes(home), item.label);
    }
    assert.equal(report.movableBytes < report.bytes, true);
  });

  test('the months chosen are kept to those offered', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home, { addedAt: async () => null });
    assert.equal((await tidy.scan({ months: 24 })).months, 24);
    // 400 days is not 24 months.
    assert.deepEqual(labels(everything(tidy, 'unused-apps')), []);
    assert.equal((await tidy.scan({ months: 7 })).months, 6);
  });

  test('an app added lately and never opened isn’t unused', async () => {
    const { home } = fixture();
    const { tidy, state } = makeTidy(home, { addedAt: async () => LATELY });
    state.uses = new Map([[state.installed[1].path, { lastUsed: LATELY }]]);
    await tidy.scan();
    assert.deepEqual(everything(tidy, 'unused-apps'), []);
  });

  test('with no record of apps opened, unused apps can’t be told', async () => {
    for (const uses of [null, new Map()]) {
      const { home } = fixture();
      const { tidy, state } = makeTidy(home);
      state.uses = uses;
      const report = await tidy.scan();
      const group = report.groups.find(
        ({ section }) => section === 'unused-apps',
      );
      assert.equal(group?.state, 'blocked');
      assert.match(group?.note ?? '', /can’t be told/);
      assert.deepEqual(everything(tidy, 'unused-apps'), []);
    }
  });

  test('where the running apps can’t be read, nothing an app may use can go', async () => {
    const { home } = fixture();
    const { tidy, state } = makeTidy(home);
    state.running = null;
    const report = await tidy.scan();
    for (const item of [
      ...everything(tidy, 'unused-apps'),
      ...everything(tidy, 'leftovers'),
    ]) {
      assert.equal(item.kept, 'apps-unknown', item.label);
    }
    const unused = report.groups.find(
      ({ section }) => section === 'unused-apps',
    );
    assert.equal(unused?.movableBytes, 0);
  });

  test('an app Spotlight finds elsewhere keeps what it left', async () => {
    const { home } = fixture();
    const asked: string[][] = [];
    const { tidy } = makeTidy(home, {
      appsWithIds: async (ids) => {
        asked.push([...ids]);
        return new Set(['com.gone.player']);
      },
    });
    await tidy.scan();
    assert.deepEqual(asked, [['com.gone.player']]);
    assert.deepEqual(everything(tidy, 'leftovers'), []);
  });

  test('if Spotlight can’t be asked, nothing is offered as left behind', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home, {
      appsWithIds: async () => {
        throw new Error('mdfind failed');
      },
    });
    await tidy.scan();
    assert.deepEqual(everything(tidy, 'leftovers'), []);
  });

  test('login items macOS keeps are listed only', async () => {
    const { home, at } = fixture();
    const { tidy } = makeTidy(home, {
      loginItems: async () => [
        { name: 'Maker Sync', path: at('Applications/Notes.app') },
        { name: 'Gone Helper', path: at('Applications/Gone.app') },
      ],
    });
    await tidy.scan();
    const sync = byLabel(tidy, 'Maker Sync');
    assert.equal(sync.kept, 'listed');
    assert.equal(sync.ticked, false);
    assert.match(byLabel(tidy, 'Gone Helper').detail, /what it opens is gone/);
  });

  test('login items System Events won’t list are said as that', async () => {
    const { home, at } = fixture();
    rmSync(at('Library/LaunchAgents'), { recursive: true });
    const { tidy } = makeTidy(home, { loginItems: async () => 'refused' });
    const report = await tidy.scan();
    const group = report.groups.find(
      ({ section }) => section === 'login-items',
    );
    assert.equal(group?.state, 'blocked');
    assert.match(group?.note ?? '', /Privacy & Security › Automation/);
    assert.ok(!group?.note?.includes(home));
  });

  test('a home folder that isn’t one finds nothing', async () => {
    const { tidy } = makeTidy('relative/home');
    const report = await tidy.scan();
    assert.equal(report.count, 0);
  });

  test('one scan runs at a time', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    const first = tidy.scan();
    assert.equal(tidy.scan(), first);
    await first;
    assert.notEqual(tidy.scan(), first);
  });
});

describe('pages', () => {
  test('come in parts, and bad asks are refused', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    assert.throws(() => tidy.items(), /Nothing has been looked at/);
    assert.equal(tidy.report(), null);
    await tidy.scan();
    const page = tidy.items({ section: 'leftovers', limit: 3 });
    assert.equal(page.items.length, 3);
    assert.equal(page.total, 3);
    assert.equal(page.next, null);
    assert.equal(tidy.items({ limit: 2 }).next, 2);
    for (const bad of [
      { section: 'caches' },
      { offset: -1 },
      { offset: 1.5 },
      { limit: 0 },
      { limit: 201 },
      { limit: '5' },
    ]) {
      assert.throws(() => tidy.items(bad), JSON.stringify(bad));
    }
  });
});

describe('moving to the Trash', () => {
  test('moves what is asked, and says how it went', async () => {
    const { home, at } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const ids = [
      byLabel(tidy, 'Old Player').id,
      byLabel(tidy, '~/Library/Caches/com.gone.player').id,
      byLabel(tidy, '~/Library/LaunchAgents/com.gone.player.agent.plist').id,
    ];
    const moved = await tidy.moveToTrash(ids);
    assert.equal(moved.moved, 3);
    assert.equal(moved.left, 0);
    assert.match(moved.text, /3 items .* were moved to the Trash/);
    assert.deepEqual(
      trashed.sort(),
      [
        at('Applications/Old Player.app'),
        at('Library/Caches/com.gone.player'),
        at('Library/LaunchAgents/com.gone.player.agent.plist'),
      ].sort(),
    );
    // What went is gone from the lists.
    for (const label of [
      'Old Player',
      '~/Library/LaunchAgents/com.gone.player.agent.plist',
    ]) {
      assert.equal(
        everything(tidy).some((item) => item.label === label),
        false,
        label,
      );
    }
    // An id moved already is left the next time.
    assert.equal((await tidy.moveToTrash([ids[0]])).left, 1);
  });

  test('an app that is open, or was opened since the scan, stays', async () => {
    const { home } = fixture();
    const { tidy, trashed, state } = makeTidy(home);
    await tidy.scan();
    const busy = byLabel(tidy, 'Busy').id;
    const player = byLabel(tidy, 'Old Player').id;
    state.uses = new Map([[state.installed[0].path, { lastUsed: NOW }]]);
    const moved = await tidy.moveToTrash([busy, player]);
    assert.deepEqual([moved.moved, moved.left], [0, 2]);
    assert.deepEqual(trashed, []);
    // Opened now, though it wasn't when the list was made.
    state.uses = new Map([[state.installed[0].path, { lastUsed: LONG_AGO }]]);
    state.running = [{ bundleId: 'com.old.player', path: '' }];
    assert.equal((await tidy.moveToTrash([player])).left, 1);
    assert.deepEqual(trashed, []);
  });

  test('what a removed app left stays once the app is back', async () => {
    const { home } = fixture();
    const { tidy, trashed, state } = makeTidy(home);
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.gone.player').id;
    state.installed = [
      ...state.installed,
      {
        bundleId: 'com.gone.player',
        path: '/Applications/Player.app',
        name: 'Player',
      },
    ];
    assert.equal((await tidy.moveToTrash([id])).left, 1);
    // Nor while which apps run can't be told.
    state.installed = apps(home);
    state.running = null;
    assert.equal((await tidy.moveToTrash([id])).left, 1);
    assert.deepEqual(trashed, []);
  });

  test('login items macOS keeps are never moved', async () => {
    const { home, at } = fixture();
    const { tidy, trashed } = makeTidy(home, {
      loginItems: async () => [{ name: 'Maker Sync', path: at('x') }],
    });
    await tidy.scan();
    const moved = await tidy.moveToTrash([byLabel(tidy, 'Maker Sync').id]);
    assert.deepEqual([moved.moved, moved.left], [0, 1]);
    assert.deepEqual(trashed, []);
  });

  test('a folder swapped for a link since the scan is left where it is', async () => {
    const { home, at, outside } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.gone.player').id;
    renameSync(at('Library/Caches'), at('Library/Caches-moved'));
    mkdirSync(path.join(outside, 'com.gone.player'));
    symlinkSync(outside, at('Library/Caches'));
    assert.equal((await tidy.moveToTrash([id])).left, 1);
    assert.deepEqual(trashed, []);
    assert.ok(existsSync(path.join(outside, 'com.gone.player')));
  });

  test('something gone already is forgotten without a word', async () => {
    const { home, at } = fixture();
    const { tidy, trashed } = makeTidy(home);
    await tidy.scan();
    const id = byLabel(tidy, '~/Library/Caches/com.gone.player').id;
    rmSync(at('Library/Caches/com.gone.player'), { recursive: true });
    const moved = await tidy.moveToTrash([id]);
    assert.deepEqual([moved.moved, moved.left], [0, 0]);
    assert.deepEqual(trashed, []);
  });

  test('a Trash that refuses leaves it counted as left', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home, {
      trash: async () => {
        throw new Error('no');
      },
    });
    await tidy.scan();
    const moved = await tidy.moveToTrash([
      byLabel(tidy, '~/Library/Caches/com.gone.player').id,
    ]);
    assert.deepEqual([moved.moved, moved.left], [0, 1]);
  });

  test('bad asks are refused, and ids before a scan too', async () => {
    const { home } = fixture();
    const { tidy } = makeTidy(home);
    await assert.rejects(
      tidy.moveToTrash(['1-1']),
      /Nothing has been looked at/,
    );
    await tidy.scan();
    for (const bad of [
      '1-1',
      [1],
      null,
      Array.from({ length: 10_001 }, () => 'x'),
    ]) {
      await assert.rejects(tidy.moveToTrash(bad), /can’t be moved/);
    }
    // Ids from nowhere are left, and said so.
    const moved = await tidy.moveToTrash(['nope', '../../etc']);
    assert.deepEqual([moved.moved, moved.left], [0, 2]);
  });
});
