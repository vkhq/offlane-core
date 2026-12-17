// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder in the launcher: Show Offlane Folder, Offlane Folder
// Settings and Save to Offlane Folder Now, and the one quiet line said as
// the panel shows when the folder needs something. The decisions are tried
// on made-up views; the commands through the launcher's own run, first on a
// faked service, then on the real one with a folder in a temporary folder
// that stands in for the home folder, so no test can reach a real Offlane
// folder. The Keychain is faked.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { FOLDER_REFUSALS, type FolderView } from '../../../shared/folder/api';
import {
  FOLDER_COMMANDS,
  FOLDER_LINES,
  FOLDER_SETTINGS_PAGE,
  folderLineOf,
  folderProblemOf,
  folderSubtitles,
  isFolderCommand,
  MAX_SAID,
  NO_FOLDER_WORDS,
  SAVED_NOTES,
  savedNote,
  saveRefusedNote,
  showFolderStep,
} from '../../../shared/folder/launcherCommands';
import { within } from '../../../shared/folder/pick';
import {
  FOLDER_STATE_WORDS,
  FOLDER_STATES,
  PRIVATE_WORDS,
} from '../../../shared/folder/saving';
import {
  APP_COMMANDS,
  checkRunRequest,
  mayDeepLink,
} from '../../../shared/launcher/commands';
import { bump } from '../../../shared/launcher/frecency';
import type { Effect } from '../../../shared/launcher/effects';
import {
  byScore,
  leadersFirst,
  rank,
  rankScored,
} from '../../../shared/launcher/rank';
import type { LauncherItem, RunResult } from '../../../shared/launcher/types';
import type { ListView } from '../../../shared/launcher/views';
import { OfflaneFolderInUse } from '../../../src/folder/inUse';
import { macFolderKey } from '../../../src/folder/macKey';
import { macPlaces } from '../../../src/folder/place';
import { OfflaneFolderService } from '../../../src/folder/service';
import { openSession } from '../../../src/folder/session';
import { thisMacId } from '../../../src/folder/thisMac';
import { folderOps } from '../../../src/folder/writer';
import { type ActionDeps, runItem } from '../../../src/launcher/actions';
import type { KeySealer } from '../../../src/launcher/db';
import { Effects } from '../../../src/launcher/effects';
import { Views } from '../../../src/launcher/views';
import { commandItems } from '../../../src/launcher/ordered';
import { allItems, appItems } from '../launcherItems';
import {
  chooseFolderView,
  type FolderCommandsDeps,
  OfflaneFolderCommands,
} from '../../../src/launcher/features/offlaneFolder';

const ROOT = '/Users/me/Offlane';

/** A folder that stands well, as `folder.state` answers. */
function viewOf(change: Partial<FolderView> = {}): FolderView {
  return {
    path: ROOT,
    state: 'ready',
    words: FOLDER_STATE_WORDS.ready,
    private: 'saved',
    privateWords: PRIVATE_WORDS.saved,
    savedAt: 1,
    waiting: 0,
    newer: 0,
    damaged: 0,
    newerIn: [],
    damagedIn: [],
    missingIn: [],
    notes: [],
    moving: null,
    ...change,
  };
}

const NO_FOLDER = viewOf({ path: null, state: 'none' });

describe('what the folder needs, as the launcher says it', () => {
  test('a folder that stands well, or none, needs nothing', () => {
    assert.equal(folderProblemOf(viewOf()), null);
    assert.equal(folderProblemOf(NO_FOLDER), null);
    // Without a password nothing private is saved, as was chosen: that is
    // said in Settings, not in the launcher.
    assert.equal(folderProblemOf(viewOf({ private: 'no-password' })), null);
  });

  test('every state but none, ready and migrating has a line', () => {
    for (const state of FOLDER_STATES) {
      const problem = folderProblemOf(viewOf({ state }));
      if (state === 'none' || state === 'ready' || state === 'migrating') {
        assert.equal(problem, null, state);
      } else {
        assert.equal(problem, state, state);
        assert.ok(FOLDER_LINES[problem!].length > 0, state);
      }
    }
  });

  test('a move the person started needs nothing from them', () => {
    const moving = { from: ROOT, to: '/Volumes/Work/Offlane' };
    assert.equal(folderProblemOf(viewOf({ state: 'full', moving })), null);
  });

  test('the folder’s state comes first, then the password, then its things', () => {
    assert.equal(
      folderProblemOf(viewOf({ state: 'away', private: 'locked', newer: 3 })),
      'away',
    );
    assert.equal(
      folderProblemOf(viewOf({ private: 'locked', newer: 3, damaged: 1 })),
      'locked',
    );
    assert.equal(
      folderProblemOf(viewOf({ newer: 3, damaged: 1 })),
      'newer-things',
    );
    assert.equal(folderProblemOf(viewOf({ damaged: 1 })), 'damaged-files');
  });

  test('no line holds a path', () => {
    for (const line of Object.values(FOLDER_LINES)) {
      assert.equal(line.includes('/'), false, line);
    }
  });
});

describe('the quiet line', () => {
  test('is said once for each problem, and never twice', () => {
    const away = viewOf({ state: 'away' });
    const first = folderLineOf(away, []);
    assert.equal(first?.line, FOLDER_LINES.away);
    assert.equal(folderLineOf(away, first!.said), null);
    // Put right, then back: still said already.
    assert.equal(folderLineOf(viewOf(), first!.said), null);
    assert.equal(folderLineOf(away, first!.said), null);
  });

  test('another problem, or another folder, is said in its turn', () => {
    const first = folderLineOf(viewOf({ state: 'away' }), [])!;
    const full = folderLineOf(viewOf({ state: 'full' }), first.said);
    assert.equal(full?.line, FOLDER_LINES.full);
    const elsewhere = folderLineOf(
      viewOf({ state: 'away', path: '/Volumes/Work/Offlane' }),
      full!.said,
    );
    assert.equal(elsewhere?.line, FOLDER_LINES.away);
  });

  test('nothing is said, or remembered, when nothing is needed', () => {
    assert.equal(folderLineOf(viewOf(), []), null);
    assert.equal(folderLineOf(NO_FOLDER, []), null);
    assert.equal(folderLineOf(viewOf({ state: 'migrating' }), []), null);
  });

  test('what is remembered stays within its limit', () => {
    let said: string[] = [];
    for (let i = 0; i < MAX_SAID * 3; i += 1) {
      const next = folderLineOf(
        viewOf({ state: 'away', path: `/Volumes/Disk${i}/Offlane` }),
        said,
      );
      assert.ok(next);
      said = next.said;
    }
    assert.equal(said.length, MAX_SAID);
  });
});

describe('what each command decides', () => {
  test('the three commands are listed with the rest, each once', () => {
    for (const command of FOLDER_COMMANDS) {
      assert.equal(
        APP_COMMANDS.filter(({ id }) => id === command.id).length,
        1,
        command.id,
      );
      assert.ok(isFolderCommand(command.id));
    }
    assert.equal(isFolderCommand('command:show-save-folder'), false);
    assert.deepEqual(
      FOLDER_COMMANDS.map(({ title }) => title),
      [
        'Show Offlane Folder',
        'Offlane Folder Settings',
        'Save to Offlane Folder Now',
      ],
    );
  });

  test('a word typed alone still finds the app it names first', () => {
    const app = (name: string): LauncherItem => ({
      id: `app:/System/Applications/${name}.app`,
      source: 'app',
      title: name,
      actions: ['open'],
    });
    const apps = ['System Settings', 'Passwords', 'Finder'].map(app);
    for (const [typed, first] of [
      ['settings', 'Settings'],
      ['password', 'Passwords'],
      ['finder', 'Finder'],
    ] as const) {
      const found = rank(typed, [...commandItems, ...apps]);
      assert.equal(found[0]?.title, first, typed);
      const own = found.findIndex(({ id }) => isFolderCommand(id));
      const theApp = found.findIndex(({ source }) => source === 'app');
      assert.ok(own === -1 || own > theApp, typed);
    }
  });

  // As the ranking tests list them: the page's tools and commands with the
  // Mac's apps, ranked together, and as the launcher lists them, apps
  // scored apart and merged, with what is named surely on top. By id, as
  // titles change: the save folder's command has been renamed before.
  const together = (typed: string) =>
    rank(typed, [...allItems, ...appItems], undefined, 20).map(({ id }) => id);
  const merged = (typed: string) =>
    leadersFirst(
      typed,
      [
        ...rankScored(typed, allItems, undefined, 20),
        ...rankScored(typed, appItems, undefined, 20),
      ]
        .sort(byScore)
        .map(({ item }) => item),
    ).map(({ id }) => id);

  const SYSTEM_SETTINGS = 'app:/System/Applications/System Settings.app';

  test('the rows these name are the ones meant', () => {
    const title = (id: string) =>
      [...allItems, ...appItems].find((item) => item.id === id)?.title;
    assert.equal(title('command:settings'), 'Settings');
    assert.equal(title(SYSTEM_SETTINGS), 'System Settings');
    assert.equal(title('command:show-save-folder'), 'Show Download Folder');
  });

  test('"settings" still finds Settings, then System Settings', () => {
    for (const list of [together('settings'), merged('settings')]) {
      assert.deepEqual(list.slice(0, 2), ['command:settings', SYSTEM_SETTINGS]);
      assert.ok(
        list.indexOf('command:offlane-folder-settings') > 1,
        list.join(', '),
      );
    }
  });

  test('"folder" still finds Show Download Folder first', () => {
    for (const list of [together('folder'), merged('folder')]) {
      assert.equal(list[0], 'command:show-save-folder', list.join(', '));
    }
  });

  test('"offlane folder" finds Show Offlane Folder first', () => {
    for (const list of [together('offlane folder'), merged('offlane folder')]) {
      assert.equal(list[0], 'command:show-offlane-folder', list.join(', '));
    }
  });

  test('of the three, Show Offlane Folder comes first for a word they share', () => {
    const own = (list: string[]) => list.filter((id) => isFolderCommand(id));
    for (const typed of ['folder', 'offlane folder', 'offlane']) {
      for (const list of [together(typed), merged(typed)]) {
        assert.deepEqual(
          own(list),
          [
            'command:show-offlane-folder',
            'command:offlane-folder-settings',
            'command:save-offlane-folder',
          ],
          typed,
        );
      }
    }
  });

  test('"offlane folder settings" finds Offlane Folder Settings first', () => {
    for (const list of [
      together('offlane folder settings'),
      merged('offlane folder settings'),
    ]) {
      assert.equal(list[0], 'command:offlane-folder-settings', list.join(', '));
    }
  });

  test('each is found first by its whole title', () => {
    for (const { id, title } of FOLDER_COMMANDS) {
      assert.equal(together(title)[0], id, title);
      assert.equal(merged(title)[0], id, title);
    }
  });

  test('what use teaches still raises one that gives way', () => {
    const now = Date.UTC(2026, 11, 1);
    let entry;
    for (let i = 0; i < 20; i += 1) entry = bump(entry, now);
    const context = {
      frecency: { 'command:show-offlane-folder': entry! },
      affinity: {},
      now,
    };
    const found = rank('folder', [...allItems, ...appItems], context);
    assert.equal(found[0]?.id, 'command:show-offlane-folder');
  });

  describe('once the others have been run, and with an app named for folders', () => {
    const now = Date.UTC(2026, 11, 1);
    let used;
    for (let i = 0; i < 20; i += 1) used = bump(used, now);
    // As on a Mac where Settings and Save Now were tried: run often, and
    // just now, for both words.
    const context = {
      frecency: {
        'command:offlane-folder-settings': used!,
        'command:save-offlane-folder': used!,
      },
      affinity: {},
      now,
    };
    const folderApp: LauncherItem = {
      id: 'app:/System/Library/CoreServices/Applications/Folder Actions Setup.app',
      source: 'app',
      title: 'Folder Actions Setup',
      actions: ['open'],
    };
    const apps = [...appItems, folderApp];
    // As the launcher lists them: apps scored apart and merged, with what
    // is named surely on top.
    const listed = (typed: string) =>
      leadersFirst(
        typed,
        [
          ...rankScored(typed, allItems, context, 20),
          ...rankScored(typed, apps, context, 20),
        ]
          .sort(byScore)
          .map(({ item }) => item),
      ).map(({ id }) => id);
    const before = (list: string[], first: string, then: string) =>
      list.indexOf(first) !== -1 && list.indexOf(first) < list.indexOf(then);

    test('"offlane folder" still lists Show Offlane Folder first', () => {
      const list = listed('offlane folder');
      assert.equal(list[0], 'command:show-offlane-folder', list.join(', '));
    });

    test('"folder" lists Show Offlane Folder above the other two and the app', () => {
      const list = listed('folder');
      for (const then of [
        'command:offlane-folder-settings',
        'command:save-offlane-folder',
        folderApp.id,
      ]) {
        assert.ok(
          before(list, 'command:show-offlane-folder', then),
          list.join(', '),
        );
      }
      // The Download Folder, the older, is still first.
      assert.equal(list[0], 'command:show-save-folder', list.join(', '));
    });

    test('a word that only starts a title still lists the app first', () => {
      // "fold" names no row surely as its title: the app leads, as ever.
      const list = listed('fold');
      assert.ok(
        before(list, folderApp.id, 'command:show-offlane-folder'),
        list.join(', '),
      );
    });
  });

  test('Save to Offlane Folder Now can’t be run by a link', () => {
    assert.equal(mayDeepLink('command:save-offlane-folder'), false);
    assert.equal(mayDeepLink('command:show-offlane-folder'), true);
    assert.equal(mayDeepLink('command:offlane-folder-settings'), true);
    // Nor is a link to it offered.
    assert.equal(
      checkRunRequest(
        {
          itemId: 'command:save-offlane-folder',
          action: 'copy-deep-link',
          query: '',
        },
        new Set(),
      ),
      null,
    );
  });

  test('Show Offlane Folder shows it, says it’s away, or that there is none', () => {
    assert.deepEqual(showFolderStep(viewOf()), { do: 'open', path: ROOT });
    assert.deepEqual(showFolderStep(viewOf({ state: 'refused' })), {
      do: 'open',
      path: ROOT,
    });
    assert.deepEqual(showFolderStep(viewOf({ state: 'away' })), {
      do: 'say',
      text: FOLDER_LINES.away,
    });
    assert.deepEqual(showFolderStep(NO_FOLDER), {
      do: 'choose',
      line: 'You haven’t chosen an Offlane folder yet.',
    });
    // While it moves, the folder in use is still where it was.
    assert.deepEqual(
      showFolderStep(
        viewOf({ state: 'away', moving: { from: ROOT, to: '/Volumes/W/O' } }),
      ),
      { do: 'open', path: ROOT },
    );
  });

  test('saving now says how the folder stands after', () => {
    assert.equal(savedNote(viewOf()), SAVED_NOTES.saved);
    assert.equal(savedNote(viewOf({ waiting: 2 })), SAVED_NOTES.waiting);
    assert.equal(savedNote(viewOf({ state: 'full' })), FOLDER_LINES.full);
    assert.equal(savedNote(viewOf({ state: 'away' })), FOLDER_LINES.away);
    assert.equal(savedNote(viewOf({ state: 'locked' })), FOLDER_LINES.locked);
    assert.equal(savedNote(viewOf({ private: 'locked' })), FOLDER_LINES.locked);
    // Things that need a newer Offlane are left whole: the rest is saved.
    assert.equal(savedNote(viewOf({ newer: 4 })), SAVED_NOTES.saved);
    assert.equal(
      savedNote(viewOf({ state: 'migrating' })),
      FOLDER_STATE_WORDS.migrating,
    );
    assert.equal(savedNote(viewOf({ state: 'none' })), FOLDER_REFUSALS.notNow);
    assert.equal(savedNote(NO_FOLDER), FOLDER_REFUSALS.none);
  });

  test('with no folder, Save to Offlane Folder Now’s row says so', () => {
    assert.deepEqual(folderSubtitles(NO_FOLDER), {
      'command:save-offlane-folder': 'No Offlane folder chosen yet',
    });
    // With one, whatever its state, each row says what it always says.
    for (const state of FOLDER_STATES) {
      assert.deepEqual(folderSubtitles(viewOf({ state })), {}, state);
    }
  });

  test('with no folder, saving says where to choose one', () => {
    assert.equal(
      savedNote(NO_FOLDER),
      'There’s no Offlane folder yet. Choose one in Settings.',
    );
  });

  test('a refusal is said only in the folder’s own words', () => {
    assert.equal(
      saveRefusedNote(new Error(FOLDER_REFUSALS.moving)),
      FOLDER_REFUSALS.moving,
    );
    assert.equal(
      saveRefusedNote(new Error('EACCES: permission denied, open /Users/me')),
      FOLDER_REFUSALS.notNow,
    );
    assert.equal(saveRefusedNote('odd'), FOLDER_REFUSALS.notNow);
  });
});

/** The launcher's deps, with only what a command uses. */
function fakeDeps(folderCommands?: OfflaneFolderCommands) {
  const batches: Effect[][] = [];
  const fx = new Effects(async (list) => {
    batches.push([...list]);
    return true;
  });
  const none = { has: () => false, lookup: () => undefined };
  const deps = {
    fx,
    visible: () => true,
    catalog: { ids: new Set<string>() },
    store: {
      recordUse: () => {},
      forget: () => {},
      calcEntry: () => undefined,
      getSettings: () => ({}),
    },
    apps: none,
    files: none,
    outputs: none,
    copiedLink: { lookup: () => null },
    finder: { lookup: () => null },
    held: { lookup: () => null },
    quickRuns: { offers: () => false },
    system: { refused: () => false },
    timers: none,
    clipboard: none,
    snippets: none,
    scripts: none,
    quicklinks: { get: () => undefined },
    views: new Views(() => {}),
    cameFrom: () => 'Safari',
    ...(folderCommands && { folderCommands }),
  } as unknown as ActionDeps;
  return { deps, batches };
}

/** Runs a command as the page asks it, collecting what it lists. */
async function runCommand(id: string, commands?: OfflaneFolderCommands) {
  const fake = fakeDeps(commands);
  const acted = await fake.deps.fx.collect(() =>
    runItem({ itemId: id, action: 'run', query: '' }, fake.deps),
  );
  return {
    result: acted.value,
    effects: [...fake.batches.flat(), ...acted.effects],
    deps: fake.deps,
  };
}

/** The folder's commands on a faked service that answers `view`. */
function faked(
  view: () => FolderView,
  saveNow: FolderCommandsDeps['saveNow'] = async () => view(),
) {
  const asked: string[] = [];
  const commands = new OfflaneFolderCommands({
    view: () => {
      asked.push('view');
      return view();
    },
    saveNow: () => {
      asked.push('saveNow');
      return saveNow();
    },
  });
  return { commands, asked };
}

describe('the commands, as the launcher runs them', () => {
  test('each is a command a run request may name', () => {
    for (const { id } of FOLDER_COMMANDS) {
      const checked = checkRunRequest(
        { itemId: id, action: 'run', query: '' },
        new Set(),
      );
      assert.equal(checked?.kind, 'command', id);
    }
  });

  test('Offlane Folder Settings opens its page', async () => {
    const { commands } = faked(() => viewOf());
    const done = await runCommand('command:offlane-folder-settings', commands);
    assert.deepEqual(done.effects, [
      {
        kind: 'openPage',
        request: { path: FOLDER_SETTINGS_PAGE, from: 'Safari' },
      },
    ]);
    assert.deepEqual(done.result, { kind: 'done', hide: true });
  });

  test('Show Offlane Folder opens it in Finder', async () => {
    const { commands } = faked(() => viewOf());
    const done = await runCommand('command:show-offlane-folder', commands);
    assert.deepEqual(done.effects, [
      { kind: 'hide' },
      { kind: 'open', path: ROOT },
    ]);
  });

  test('Show Offlane Folder without one says so, and offers to choose one', async () => {
    const { commands } = faked(() => NO_FOLDER);
    const done = await runCommand('command:show-offlane-folder', commands);
    // Nothing is opened, and the panel isn't hidden: the line is shown in
    // it, with the row that chooses a folder under it.
    assert.deepEqual(done.effects, []);
    assert.equal(done.result.kind, 'push');
    const { view } = done.result as Extract<RunResult, { kind: 'push' }>;
    assert.deepEqual(view, chooseFolderView(NO_FOLDER_WORDS.line));
    assert.equal(view.type, 'list');
    const [section] = (view as ListView).sections;
    assert.equal(section.title, 'You haven’t chosen an Offlane folder yet.');
    assert.equal(section.items.length, 1);
    const [row] = section.items;
    assert.equal(row.title, 'Choose a Folder in Settings');

    // ↵ on it opens Settings › Offlane Folder, as the panel runs a row.
    const chosen = await runCommand(row.id, commands);
    assert.deepEqual(chosen.effects, [
      {
        kind: 'openPage',
        request: { path: FOLDER_SETTINGS_PAGE, from: 'Safari' },
      },
    ]);
    assert.deepEqual(chosen.result, { kind: 'done', hide: true });
  });

  test('the rows’ subtitles follow the folder, and a failing service changes none', () => {
    let view = NO_FOLDER;
    const { commands } = faked(() => view);
    assert.deepEqual(commands.subtitles(), {
      'command:save-offlane-folder': NO_FOLDER_WORDS.saveSubtitle,
    });
    view = viewOf();
    assert.deepEqual(commands.subtitles(), {});
    const broken = new OfflaneFolderCommands({
      view: () => {
        throw new Error('broken');
      },
      saveNow: async () => NO_FOLDER,
    });
    assert.deepEqual(broken.subtitles(), {});
  });

  test('Show Offlane Folder says so when it can’t be found', async () => {
    const { commands } = faked(() => viewOf({ state: 'away' }));
    const done = await runCommand('command:show-offlane-folder', commands);
    assert.deepEqual(done.effects, []);
    assert.deepEqual(done.result, {
      kind: 'done',
      hide: false,
      toast: FOLDER_LINES.away,
      slow: true,
    });
  });

  test('Save to Offlane Folder Now saves, then says how it went', async () => {
    const { commands, asked } = faked(() => viewOf());
    const done = await runCommand('command:save-offlane-folder', commands);
    assert.deepEqual(asked, ['saveNow']);
    assert.deepEqual(done.effects, []);
    assert.deepEqual(done.result, {
      kind: 'done',
      hide: false,
      toast: SAVED_NOTES.saved,
      thenHide: true,
      slow: true,
    });
  });

  test('a refused save says why, and never a path', async () => {
    for (const [error, said] of [
      [new Error(FOLDER_REFUSALS.moving), FOLDER_REFUSALS.moving],
      [
        new Error(`ENOSPC: no space left, write '${ROOT}/x'`),
        FOLDER_REFUSALS.notNow,
      ],
    ] as const) {
      const { commands } = faked(
        () => viewOf(),
        async () => {
          throw error;
        },
      );
      const done = await runCommand('command:save-offlane-folder', commands);
      assert.equal((done.result as { toast?: string }).toast, said);
    }
  });

  test('Save to Offlane Folder Now without one says so in the panel, which stays', async () => {
    const noFolder = chooseFolderView(
      'There’s no Offlane folder yet. Choose one in Settings.',
      'Save to Offlane Folder Now',
    );
    // Refused by the service, as it refuses with no folder, or answered
    // with none: the same either way.
    for (const saveNow of [
      async (): Promise<FolderView> => {
        throw new Error(FOLDER_REFUSALS.none);
      },
      async () => NO_FOLDER,
    ]) {
      const { commands } = faked(() => NO_FOLDER, saveNow);
      const done = await runCommand('command:save-offlane-folder', commands);
      // Nothing hides the panel: no effect, and no note that hides it.
      assert.deepEqual(done.effects, []);
      assert.equal(done.result.kind, 'push');
      const { view } = done.result as Extract<RunResult, { kind: 'push' }>;
      assert.deepEqual(view, noFolder);
      const [section] = (view as ListView).sections;
      assert.equal(section.title, FOLDER_REFUSALS.none);
      const [row] = section.items;
      assert.equal(row.title, 'Choose a Folder in Settings');
      // ↵ on its row opens Settings › Offlane Folder.
      const chosen = await runCommand(row.id, commands);
      assert.deepEqual(chosen.effects, [
        {
          kind: 'openPage',
          request: { path: FOLDER_SETTINGS_PAGE, from: 'Safari' },
        },
      ]);
    }
  });

  test('without the folder’s service, they aren’t offered', async () => {
    for (const { id } of FOLDER_COMMANDS) {
      await assert.rejects(runCommand(id), /isn’t offered/, id);
    }
  });

  test('the quiet line is said once a problem, and asks only memory', () => {
    let view = viewOf({ state: 'away' });
    const { commands, asked } = faked(() => view);
    assert.equal(commands.lineOnShow(), FOLDER_LINES.away);
    assert.equal(commands.lineOnShow(), null);
    view = viewOf({ private: 'locked' });
    assert.equal(commands.lineOnShow(), FOLDER_LINES.locked);
    view = viewOf();
    assert.equal(commands.lineOnShow(), null);
    assert.ok(asked.every((call) => call === 'view'));
  });

  test('a service that fails to answer says nothing', () => {
    const commands = new OfflaneFolderCommands({
      view: () => {
        throw new Error('broken');
      },
      saveNow: async () => NO_FOLDER,
    });
    assert.equal(commands.lineOnShow(), null);
  });
});

/** The Keychain, faked: only it unwraps what it wrapped. */
const sealer: KeySealer = {
  encrypt: async (text) => Buffer.from(`sealed:${text}`, 'utf8'),
  decrypt: async (data) => {
    const text = data.toString('utf8');
    if (!text.startsWith('sealed:')) throw new Error('Not ours.');
    return text.slice(7);
  },
};

describe('the commands on a real folder', () => {
  let base = '';
  let home = '';
  let notes = '';
  let userData = '';
  const services: OfflaneFolderService[] = [];

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), 'folder-cmds-')));
    home = path.join(base, 'home');
    userData = path.join(home, 'Library', 'Application Support', 'Offlane');
    await mkdir(userData, { recursive: true });
    notes = path.join(base, 'notes');
  });

  afterEach(async () => {
    for (const service of services.splice(0)) await service.quit(0);
    await rm(base, { recursive: true, force: true });
  });

  /** A service on this test's folders, as the core makes one at start. */
  function made(): OfflaneFolderService {
    const macKey = macFolderKey(notes, sealer);
    const mac = macPlaces(home, userData);
    const service = new OfflaneFolderService({
      notes,
      // The temporary folder is the system's own on a Mac: the system's
      // folders that hold it are left out here, and only here.
      pick: {
        places: {
          ...mac,
          system: mac.system.filter((dir) => !within(base, dir)),
        },
        uid: process.getuid?.() ?? 0,
      },
      writtenBy: '9.9.9',
      macKey,
      inUse: new OfflaneFolderInUse(),
      keyCost: 10,
      find: { skip: [], byNumber: async () => null },
      open: (root, folderId) =>
        openSession({
          root,
          folderId,
          notes,
          writer: folderOps(root),
          macId: () => thisMacId(notes, async () => 'machine-test'),
          macKey,
          sealer,
          parts: [],
        }),
    });
    services.push(service);
    return service;
  }

  /** Waits until the folder in use has been looked at. */
  async function lookedAt(service: OfflaneFolderService) {
    for (let i = 0; i < 200 && service.view().state === 'none'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  const commandsOf = (service: OfflaneFolderService) =>
    new OfflaneFolderCommands({
      view: () => service.view(),
      saveNow: () => service.saveNow(),
    });

  test('without a folder: it is said, and saving is refused', async () => {
    const commands = commandsOf(made());
    const shown = await runCommand('command:show-offlane-folder', commands);
    assert.deepEqual(shown.effects, []);
    assert.deepEqual(
      (shown.result as Extract<RunResult, { kind: 'push' }>).view,
      chooseFolderView(NO_FOLDER_WORDS.line),
    );
    assert.deepEqual(commands.subtitles(), {
      'command:save-offlane-folder': NO_FOLDER_WORDS.saveSubtitle,
    });
    const saved = await runCommand('command:save-offlane-folder', commands);
    assert.deepEqual(saved.effects, []);
    assert.deepEqual(
      (saved.result as Extract<RunResult, { kind: 'push' }>).view,
      chooseFolderView(FOLDER_REFUSALS.none, 'Save to Offlane Folder Now'),
    );
    assert.equal(commands.lineOnShow(), null);
    // Nothing was made where a folder would go.
    await assert.rejects(realpath(path.join(home, 'Offlane')));
  });

  test('with a folder: it is shown and saved to, and its loss said once', async () => {
    const service = made();
    const root = path.join(home, 'Offlane');
    const chosen = await service.choose(root, 'make');
    assert.equal(chosen.done, true);
    await lookedAt(service);
    assert.equal(service.view().state, 'ready');
    const commands = commandsOf(service);

    const shown = await runCommand('command:show-offlane-folder', commands);
    assert.deepEqual(shown.effects, [
      { kind: 'hide' },
      { kind: 'open', path: root },
    ]);
    const saved = await runCommand('command:save-offlane-folder', commands);
    assert.equal((saved.result as { toast?: string }).toast, SAVED_NOTES.saved);
    assert.equal(commands.lineOnShow(), null);

    // Offlane quits, and its folder is gone at the next start, as an
    // unplugged disk's would be.
    await service.quit(0);
    await rm(root, { recursive: true, force: true });
    const again = made();
    await again.start();
    await lookedAt(again);
    assert.equal(again.view().state, 'away');
    const next = commandsOf(again);
    assert.equal(next.lineOnShow(), FOLDER_LINES.away);
    assert.equal(next.lineOnShow(), null);
    const away = await runCommand('command:show-offlane-folder', next);
    assert.deepEqual(away.effects, []);
    assert.equal((away.result as { toast?: string }).toast, FOLDER_LINES.away);
    const after = await runCommand('command:save-offlane-folder', next);
    assert.equal((after.result as { toast?: string }).toast, FOLDER_LINES.away);
    // Nothing was made where the folder was.
    await assert.rejects(realpath(root));
  });
});
