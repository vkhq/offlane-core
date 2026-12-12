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
  macosOfBuild,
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
  BUILDS,
  DISPLAYS,
  KEYBOARD,
  MENU_BAR,
  SCREEN_SAVER,
  SIRI,
  SPOTLIGHT,
  TRANSFER_RESET,
  VERSIONS,
  WALLPAPER,
  writePane,
  writeVersion,
} from './settingsVersions';

const GENERAL = 'com.apple.systempreferences.GeneralSettings';

let dir = '';
let root = '';
let plugIns = '';
let cache = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-words-')));
  root = path.join(dir, 'Extensions');
  plugIns = path.join(dir, 'PlugIns');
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

/** A version's panes, read as on a Mac of that version: from both folders
 *  of panes, with its build. */
async function readVersion(version: (typeof VERSIONS)[number]) {
  rmSync(root, { recursive: true, force: true });
  rmSync(plugIns, { recursive: true, force: true });
  rmSync(cache, { force: true });
  writeVersion(root, version, plugIns);
  const { options, turn } = provider({
    roots: [root, plugIns],
    build: async () => BUILDS[version],
  });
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
      const macos = macosOfBuild(BUILDS[version]);
      for (const keyword of SETTING_KEYWORDS) {
        const goes = [
          ...settingWords(here, options.options(), [keyword], macos),
        ];
        assert.ok(goes.length <= 1, keyword.words);
        if (goes.length === 0) {
          // Dropped: no row carries it as this keyword's.
          assert.ok(
            !rowsOf(options).some((row) => hasWords(row, keyword.words)),
            keyword.words,
          );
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
      const macos = macosOfBuild(BUILDS[version]);
      for (const keyword of SETTING_KEYWORDS) {
        if (settingWords(here, options.options(), [keyword], macos).size > 0) {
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

describe('macOS 13 and 14, as their installers have them', () => {
  /** The row a word goes to on a version, if any. */
  const goesTo = async (
    version: (typeof VERSIONS)[number],
    words: string,
  ): Promise<string | null> => {
    const options = await readVersion(version);
    const row = rowsOf(options).find((each) => hasWords(each, words));
    return row?.id ?? null;
  };

  test('“erase”: Transfer or Reset where it opens by link, else General', async () => {
    assert.equal(await goesTo('13', 'erase'), `setting:${GENERAL}`);
    assert.equal(await goesTo('14', 'erase'), `setting:${GENERAL}`);
    for (const version of ['15', '26', '27'] as const) {
      assert.equal(await goesTo(version, 'erase'), `setting:${TRANSFER_RESET}`);
    }
  });

  test('“search indexing”: Spotlight where it has a pane, else Siri & Spotlight', async () => {
    for (const version of ['13', '14'] as const) {
      const options = await readVersion(version);
      // On 13 the pane is read from System Settings' own folder.
      const siri = options.panes().find(({ id }) => id === `setting:${SIRI}`);
      assert.equal(siri?.title, 'Siri & Spotlight', version);
      assert.ok(hasWords(siri, 'search indexing'), version);
      assert.equal(
        rank('search indexing', options.panes())[0]?.id,
        `setting:${SIRI}`,
        version,
      );
      assert.ok(
        !options.panes().some(({ id }) => id === `setting:${SPOTLIGHT}`),
      );
    }
    assert.equal(await goesTo('15', 'search indexing'), `setting:${SPOTLIGHT}`);
  });

  test('“apple intelligence”: nowhere before macOS 15, Siri’s pane from it', async () => {
    assert.equal(await goesTo('13', 'apple intelligence'), null);
    assert.equal(await goesTo('14', 'apple intelligence'), null);
    assert.equal(await goesTo('15', 'apple intelligence'), `setting:${SIRI}`);
    assert.equal(await goesTo('27', 'apple intelligence'), `setting:${SIRI}`);
  });

  test('“key repeat”: every entry under one spot is kept', async () => {
    const options = await readVersion('13');
    const found = options.search('key repeat', learnt);
    assert.equal(found[0]?.title, 'Keyboard sensitivity');
    assert.equal(found[0]?.id, `setting:${KEYBOARD}/keyboard-sensitivity`);
    // The first entry keeps its spot as its id, so what was pinned holds.
    const first = options.find(`setting:${KEYBOARD}?Keyboard`);
    assert.equal(first?.title, 'Set up Bluetooth keyboard');
    // Both open at that spot.
    assert.equal(options.find(found[0]!.id)?.anchor, 'Keyboard');
    assert.equal(first?.anchor, 'Keyboard');
    // On 14 the strings' option leads, and the entry is there too.
    const newer = await readVersion('14');
    const titles = newer.search('key repeat', learnt).map(({ title }) => title);
    assert.ok(titles.includes('Key repeat rate'));
    assert.ok(titles.includes('Keyboard sensitivity'));
  });

  test('a pane in both folders is read once, from the first', async () => {
    writeVersion(root, '14');
    writePane(plugIns, '14', {
      bundle: 'SiriPreferenceExtension.appex',
      id: SIRI,
      name: 'Siri (older copy)',
      terms: { Old: { title: 'Older Siri option' } },
    });
    const { options, turn } = provider({
      roots: [root, plugIns],
      build: async () => BUILDS['14'],
    });
    options.start();
    await turn();
    const siri = options.panes().filter(({ id }) => id === `setting:${SIRI}`);
    assert.deepEqual(
      siri.map(({ title }) => title),
      ['Siri & Spotlight'],
    );
    assert.ok(
      !options.options().some(({ title }) => title === 'Older Siri option'),
    );
  });

  test('the major version of a build', () => {
    assert.equal(macosOfBuild('20G1427'), 11);
    assert.equal(macosOfBuild('22H730'), 13);
    assert.equal(macosOfBuild('23J631'), 14);
    assert.equal(macosOfBuild('24G325'), 15);
    assert.equal(macosOfBuild('25A1'), 26);
    assert.equal(macosOfBuild('26A434'), 27);
    for (const odd of ['', '19H2', '7', 'abc', '2A1']) {
      assert.equal(macosOfBuild(odd), null, odd);
    }
  });

  test('a word for what came later goes nowhere on an older macOS, and where the version isn’t known, it goes', () => {
    const later: SettingKeyword = {
      words: 'later',
      targets: [{ pane: DISPLAYS }],
      since: 15,
    };
    const here = new Set([DISPLAYS]);
    assert.equal(settingWords(here, [], [later], 14).size, 0);
    assert.deepEqual(
      settingWords(here, [], [later], 15).get(`setting:${DISPLAYS}`),
      ['later'],
    );
    assert.equal(settingWords(here, [], [later], null).size, 1);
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
