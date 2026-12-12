// SPDX-License-Identifier: GPL-3.0-or-later
// The hand-written words System Settings' rows are found by, each going to
// the first of its targets the Mac has, and to nothing where it has none;
// and the ids of the options, which stay the same when macOS is updated or
// the person's language changes, so that what was pinned or named holds. A
// pinned or named row that an update took away is marked, not deleted.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { keysKindOf } from '../../../shared/launcher/keysPage';
import { rank } from '../../../shared/launcher/rank';
import {
  SETTING_KEYWORDS,
  settingWords,
  type SettingKeyword,
} from '../../../shared/launcher/settingsKeywords';
import { titleIdPart } from '../../../shared/launcher/settingsOptions';
import {
  isSettingRowId,
  settingItems,
  settingTitleFromId,
} from '../../../shared/launcher/settingsPanes';
import type { LauncherItem } from '../../../shared/launcher/types';
import { nameOfItem } from '../../../src/launcher/actions';
import {
  createSettingsOptions,
  type SettingsOptionsDeps,
} from '../../../src/launcher/providers/settingsOptions';
import {
  DISPLAYS,
  MENU_BAR,
  SCREEN_SAVER,
  VERSIONS,
  WALLPAPER,
  writePane,
  writeVersion,
} from './settingsVersions';

let dir = '';
let root = '';
let cache = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-words-')));
  root = path.join(dir, 'Extensions');
  cache = path.join(dir, 'settings-index.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function provider(overrides: Partial<SettingsOptionsDeps> = {}) {
  const turns: (() => void)[] = [];
  const options = createSettingsOptions({
    file: cache,
    language: () => 'en-GB',
    root,
    build: async () => '25A1',
    readPlist: async (file) =>
      JSON.parse(readFileSync(file, 'utf8')) as unknown,
    later: (run) => turns.push(run),
    log: () => {},
    ...overrides,
  });
  const turn = async () => {
    for (const run of turns.splice(0)) run();
    await options.idle();
  };
  return { options, turn };
}

async function readVersion(version: (typeof VERSIONS)[number]) {
  rmSync(root, { recursive: true, force: true });
  rmSync(cache, { force: true });
  writeVersion(root, version);
  const { options, turn } = provider();
  options.start();
  await turn();
  return options;
}

/** Every row the Mac's settings give, panes and options. */
const rowsOf = (options: Awaited<ReturnType<typeof readVersion>>) => [
  ...options.panes(),
  ...options.items(),
];

const hasWords = (row: LauncherItem | undefined, words: string) =>
  (row?.keywords ?? []).some((word) => word === words);

const learnt = { frecency: {}, affinity: {}, now: 0 };

describe('every hand-written word, on every version’s layout', () => {
  for (const version of VERSIONS) {
    test(`macOS ${version}: each goes to a row the Mac has, or nowhere`, async () => {
      const options = await readVersion(version);
      const rows = rowsOf(options);
      const byId = new Map(rows.map((row) => [row.id, row]));
      const here = new Set(
        options.panes().map(({ id }) => id.slice('setting:'.length)),
      );
      for (const keyword of SETTING_KEYWORDS) {
        const goes = [...settingWords(here, options.options(), [keyword])];
        assert.ok(goes.length <= 1, keyword.words);
        if (goes.length === 0) {
          // Dropped: no row carries it as this keyword's.
          continue;
        }
        const [id] = goes[0]!;
        const row = byId.get(id);
        assert.ok(row, `${keyword.words} → ${id}, which isn’t here`);
        assert.ok(hasWords(row, keyword.words), `${keyword.words} on ${id}`);
        // It is the first target the Mac has.
        const first = keyword.targets.find(({ pane, key }) =>
          key === undefined
            ? here.has(pane)
            : options
                .options()
                .some(
                  (option) => option.paneId === pane && option.anchor === key,
                ),
        );
        assert.ok(first, keyword.words);
        assert.ok(id.startsWith(`setting:${first.pane}`), keyword.words);
      }
      // And no row of a pane the Mac lacks is listed for any word.
      for (const row of options.panes()) {
        assert.ok(here.has(row.id.slice('setting:'.length)), row.id);
      }
    });
  }

  test('every word reaches a row on at least one version', async () => {
    const reached = new Set<string>();
    for (const version of VERSIONS) {
      const options = await readVersion(version);
      const here = new Set(
        options.panes().map(({ id }) => id.slice('setting:'.length)),
      );
      for (const keyword of SETTING_KEYWORDS) {
        if (settingWords(here, options.options(), [keyword]).size > 0) {
          reached.add(keyword.words);
        }
      }
    }
    for (const keyword of SETTING_KEYWORDS) {
      assert.ok(reached.has(keyword.words), keyword.words);
    }
  });

  test('“screen saver”: its own pane where there is one, else Wallpaper', async () => {
    const older = await readVersion('15');
    assert.equal(
      rank('screen saver', older.panes())[0]?.id,
      `setting:${SCREEN_SAVER}`,
    );
    assert.ok(
      !hasWords(
        older.panes().find(({ id }) => id === `setting:${WALLPAPER}`),
        'screen saver',
      ),
    );
    const newer = await readVersion('27');
    assert.equal(
      rank('screen saver', newer.panes())[0]?.id,
      `setting:${WALLPAPER}`,
    );
  });

  test('“screen saver”: Wallpaper’s option, where it has one, rather than the pane', async () => {
    writeVersion(root, '27');
    writePane(root, '27', {
      bundle: 'Wallpaper.appex',
      id: WALLPAPER,
      name: 'Wallpaper',
      strings: { SAVER: 'Screen Saver…' },
    });
    const { options, turn } = provider();
    options.start();
    await turn();
    const option = options
      .options()
      .find(({ title }) => title === 'Screen Saver');
    assert.equal(option?.anchor, 'ScreenSaver');
    assert.ok(option?.keywords?.includes('screen saver'));
    assert.ok(
      !hasWords(
        options.panes().find(({ id }) => id === `setting:${WALLPAPER}`),
        'screen saver',
      ),
    );
  });

  test('a word whose targets are all missing goes nowhere', () => {
    const lost: SettingKeyword = {
      words: 'lost',
      targets: [
        { pane: 'com.apple.Gone-Settings.extension' },
        { pane: DISPLAYS, key: 'noSuchSpot' },
      ],
    };
    assert.equal(settingWords(new Set([DISPLAYS]), [], [lost]).size, 0);
    // An option's target needs the option, not only its pane.
    assert.deepEqual(
      settingWords(
        new Set([DISPLAYS]),
        [
          {
            id: `setting:${DISPLAYS}?nightShiftSection`,
            paneId: DISPLAYS,
            anchor: 'nightShiftSection',
          },
        ],
        [
          {
            words: 'blue',
            targets: [{ pane: DISPLAYS, key: 'nightShiftSection' }],
          },
        ],
      ).get(`setting:${DISPLAYS}?nightShiftSection`),
      ['blue'],
    );
  });

  test('with only the table, its words go to its own panes', () => {
    const find = (title: string) =>
      settingItems.find((row) => row.title === title);
    assert.ok(hasWords(find('Wallpaper'), 'screen saver'));
    assert.ok(hasWords(find('Network'), 'firewall'));
    assert.equal(rank('dark mode', settingItems)[0]?.title, 'Appearance');
    assert.equal(rank('firewall', settingItems)[0]?.title, 'Network');
    assert.ok(!settingItems.some(({ id }) => id === `setting:${SCREEN_SAVER}`));
    // Lock Screen keeps its own words only.
    assert.ok(!hasWords(find('Lock Screen'), 'screen saver'));
  });
});

describe('an option’s id across updates', () => {
  test('made from its title, the same whatever the string’s key or the language', async () => {
    writeVersion(root, '26');
    const first = provider();
    first.options.start();
    await first.turn();
    const background = first.options.search('menubar background', learnt)[0];
    assert.equal(
      background?.id,
      `setting:${MENU_BAR}/show-menu-bar-background`,
    );

    // macOS is updated and renames the string's key; the option stays.
    writePane(root, '26', {
      bundle: 'ControlCenterSettings.appex',
      id: MENU_BAR,
      name: 'Menu Bar',
      strings: {
        MENU_BAR_BACKGROUND_TOGGLE: 'Show menu bar background',
        MENU_BAR_BACKGROUND_TOGGLE_AX: 'Change show menu bar background',
      },
    });
    const second = provider({ build: async () => '25B9' });
    second.options.start();
    await second.turn();
    assert.ok(second.options.find(background!.id));
    assert.equal(
      nameOfItem(background!.id, depsOf(second.options)),
      'Show menu bar background',
    );

    // A search-terms option keeps its spot as its id.
    assert.ok(second.options.find(`setting:${DISPLAYS}?nightShiftSection`));
  });

  test('the title’s part: plain letters and digits, joined', () => {
    assert.equal(
      titleIdPart('Show menu bar background'),
      'show-menu-bar-background',
    );
    assert.equal(titleIdPart('Wi-Fi & Network'), 'wi-fi-network');
    assert.equal(titleIdPart('Résumé…'), 'resume');
    assert.equal(titleIdPart('  '), null);
    assert.equal(titleIdPart('日本語'), null);
    assert.ok((titleIdPart('a '.repeat(200)) ?? '').length <= 120);
    assert.ok(!(titleIdPart('a '.repeat(200)) ?? '').endsWith('-'));
  });
});

/** What nameOfItem needs, with the provider as the options. */
function depsOf(options: Awaited<ReturnType<typeof readVersion>>) {
  return {
    apps: { find: () => undefined },
    quicklinks: new Map(),
    scripts: { titleOf: () => null },
    catalog: { ids: new Set<string>(), names: new Map() },
    settingOptions: options,
  } as unknown as Parameters<typeof nameOfItem>[1];
}

describe('a row an update took away', () => {
  test('isn’t named, found or listed once the Mac is read; until then nothing is said', async () => {
    writeVersion(root, '15');
    const first = provider();
    first.options.start();
    await first.turn();
    assert.equal(first.options.current(), true);
    const saver = `setting:${SCREEN_SAVER}`;
    assert.equal(nameOfItem(saver, depsOf(first.options)), 'Screen Saver');

    // macOS 26 has no Screen Saver pane, nor this option.
    rmSync(root, { recursive: true });
    writeVersion(root, '26');
    const gone = `setting:${MENU_BAR}/clock-options`;
    assert.ok(first.options.find(gone));
    const second = provider({ build: async () => '25B9' });
    second.options.start();
    await second.options.idle();
    // The old cache answers, but isn't yet known to be this Mac's.
    assert.equal(second.options.current(), false);
    await second.turn();
    assert.equal(second.options.current(), true);
    assert.equal(nameOfItem(saver, depsOf(second.options)), null);
    assert.ok(!second.options.panes().some(({ id }) => id === saver));
    assert.equal(
      rank('screen saver', second.options.panes())[0]?.id,
      `setting:${WALLPAPER}`,
    );
    // The table's pane that the Mac lacks isn't named either.
    rmSync(path.join(root, 'Wallet.appex'), { recursive: true });
    const third = provider({ build: async () => '25C1' });
    third.options.start();
    await third.turn();
    assert.equal(
      nameOfItem(
        'setting:com.apple.WalletSettingsExtension',
        depsOf(third.options),
      ),
      null,
    );
  });

  test('its kind and a name come from its id alone', () => {
    for (const id of [
      `setting:${MENU_BAR}/show-menu-bar-background`,
      `setting:${DISPLAYS}?nightShiftSection`,
      `setting:${SCREEN_SAVER}`,
    ]) {
      assert.ok(isSettingRowId(id), id);
      assert.equal(keysKindOf(id), 'setting', id);
    }
    assert.equal(
      settingTitleFromId(`setting:${MENU_BAR}/show-menu-bar-background`),
      'Show menu bar background',
    );
    assert.equal(
      settingTitleFromId(`setting:${DISPLAYS}?nightShiftSection`),
      'Night shift section',
    );
    assert.equal(settingTitleFromId(`setting:${DISPLAYS}`), 'Displays');
    assert.equal(settingTitleFromId(`setting:${SCREEN_SAVER}`), 'Screen Saver');
    assert.equal(
      settingTitleFromId(
        'setting:com.apple.Game-Controller-Settings.extension',
      ),
      'Game Controller',
    );
    for (const odd of [
      'setting:',
      'setting:a b',
      'setting:x?y?z',
      'app:/x',
      'setting:x/../y',
    ]) {
      assert.equal(settingTitleFromId(odd), null, odd);
      assert.notEqual(keysKindOf(odd), 'setting', odd);
    }
  });
});
