// SPDX-License-Identifier: GPL-3.0-or-later
// System Settings' panes read from the Mac rather than from a table: on each
// version of macOS's layout, a pane the table doesn't know is listed under
// its own name, one the table has that the Mac lacks isn't, and General,
// part of System Settings itself before 27, is kept. Where nothing can be
// read, the table's panes are listed, so the launcher never loses them.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import { rank } from '../../../shared/launcher/rank';
import {
  readPane,
  SETTINGS_EXTENSION_POINT,
  SETTINGS_READER_VERSION,
  settingOptionUrl,
} from '../../../shared/launcher/settingsOptions';
import {
  isPaneId,
  paneItems,
  settingItems,
} from '../../../shared/launcher/settingsPanes';
import type { LauncherItem } from '../../../shared/launcher/types';
import { type ActionDeps, nameOfItem } from '../../../src/launcher/actions';
import { NO_CONTEXT, orderedAnswer } from '../../../src/launcher/ordered';
import {
  createSettingsOptions,
  type SettingsOptionsDeps,
} from '../../../src/launcher/providers/settingsOptions';
import {
  AIRDROP,
  DISPLAYS,
  GAME_CONTROLLERS,
  GENERAL,
  HOME,
  MENU_BAR,
  PANES,
  SCREEN_SAVER,
  VERSIONS,
  writePane,
  writeVersion,
} from './settingsVersions';

let dir = '';
let root = '';
let cache = '';

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-panes-')));
  root = path.join(dir, 'Extensions');
  cache = path.join(dir, 'settings-index.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A provider over the fake folder, its background turn run when asked. */
function provider(overrides: Partial<SettingsOptionsDeps> = {}) {
  const turns: (() => void)[] = [];
  const reads: string[] = [];
  const options = createSettingsOptions({
    file: cache,
    language: () => 'en-GB',
    root,
    build: async () => '25A1',
    readPlist: async (file) => {
      reads.push(file);
      return JSON.parse(readFileSync(file, 'utf8')) as unknown;
    },
    later: (run) => turns.push(run),
    log: () => {},
    ...overrides,
  });
  const turn = async () => {
    for (const run of turns.splice(0)) run();
    await options.idle();
  };
  return { options, turn, reads };
}

const idsOf = (rows: readonly LauncherItem[]) =>
  rows.map(({ id }) => id.slice('setting:'.length));
const titleOf = (rows: readonly LauncherItem[], paneId: string) =>
  rows.find(({ id }) => id === `setting:${paneId}`)?.title;

const learnt = { frecency: {}, affinity: {}, now: 0 };

describe('the panes, on each version’s layout', () => {
  for (const version of VERSIONS) {
    test(`macOS ${version}`, async () => {
      writeVersion(root, version);
      const { options, turn } = provider();
      options.start();
      await turn();
      const panes = options.panes();
      const ids = idsOf(panes);
      // Every pane that may be opened by link, each once, and no other.
      const linkable = PANES[version]
        .filter(({ link }) => link !== false)
        .map(({ id }) => id);
      for (const id of linkable) assert.ok(ids.includes(id), id);
      assert.equal(new Set(ids).size, ids.length);
      assert.ok(!ids.includes(HOME), 'a pane not opened by link');
      // General is kept, an extension or not.
      assert.ok(ids.includes(GENERAL));
      assert.equal(ids.length, linkable.length + (version === '27' ? 0 : 1));
      // One the table doesn't know, under its own name.
      assert.equal(titleOf(panes, GAME_CONTROLLERS), 'Game Controllers');
      // Names as the Mac gives them.
      const older = Number(version) < 26;
      assert.equal(
        titleOf(panes, MENU_BAR),
        older ? 'Control Center' : 'Menu Bar',
      );
      assert.equal(
        titleOf(panes, AIRDROP),
        older ? 'AirDrop & Handoff' : 'AirDrop & Continuity',
      );
      assert.equal(ids.includes(SCREEN_SAVER), older);
      // Options are read from either kind of strings file.
      assert.equal(
        options.search('night shift', learnt)[0]?.title,
        'Night Shift',
      );
      assert.ok(
        options
          .search('clock options', learnt)
          .some(({ title }) => title === 'Clock Options'),
      );
      assert.equal(options.status().skipped, 0);
    });
  }

  test('a pane in the table that the Mac lacks isn’t listed', async () => {
    writeVersion(root, '27');
    rmSync(path.join(root, 'Wallet.appex'), { recursive: true });
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.ok(
      settingItems.some(
        ({ id }) => id === 'setting:com.apple.WalletSettingsExtension',
      ),
    );
    assert.equal(
      titleOf(options.panes(), 'com.apple.WalletSettingsExtension'),
      undefined,
    );
    assert.equal(rank('wallet', options.panes()).length, 0);
  });

  test('the table’s name finds a pane the Mac names otherwise', async () => {
    writeVersion(root, '15');
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.equal(rank('menu bar', options.panes())[0]?.title, 'Control Center');
    // And the table's words stay with it.
    assert.equal(rank('dark mode', options.panes())[0]?.title, 'Appearance');
  });

  test('the strings of the older layout are read in the person’s language too', async () => {
    writePane(
      root,
      '13',
      PANES['13'].find(({ id }) => id === MENU_BAR)!,
    );
    const resources = path.join(
      root,
      'ControlCenterSettings.appex',
      'Contents',
      'Resources',
    );
    for (const [file, value] of [
      ['InfoPlist.strings', { CFBundleDisplayName: 'Kontrollzentrum' }],
      ['Localizable.strings', { CLOCK: 'Uhr-Optionen' }],
    ] as const) {
      const folder = path.join(resources, 'de.lproj');
      mkdirSync(folder, { recursive: true });
      writeFileSync(path.join(folder, file), JSON.stringify(value));
    }
    const { options, turn } = provider({ language: () => 'de-DE' });
    options.start();
    await turn();
    assert.equal(titleOf(options.panes(), MENU_BAR), 'Kontrollzentrum');
    const found = options.search('uhr', learnt)[0];
    assert.equal(found?.title, 'Uhr-Optionen');
    // Found by its English words as well.
    assert.equal(options.search('clock options', learnt)[0]?.id, found?.id);
  });
});

describe('when the panes can’t be read', () => {
  test('no extensions folder: the table’s panes', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.deepEqual(options.panes(), settingItems);
  });

  test('before the first read: the table’s panes', () => {
    writeVersion(root, '27');
    const { options } = provider();
    options.start();
    assert.deepEqual(options.panes(), settingItems);
  });

  test('no Info.plist can be read: the table’s panes, each counted', async () => {
    writeVersion(root, '26');
    const { options, turn } = provider({
      readPlist: async () => {
        throw new Error('unreadable');
      },
    });
    options.start();
    await turn();
    assert.deepEqual(options.panes(), settingItems);
    assert.equal(options.status().skipped, PANES['26'].length);
  });

  test('a broken strings file is skipped and counted, its pane still listed', async () => {
    writeVersion(root, '14');
    const broken = path.join(
      root,
      'ControlCenterSettings.appex',
      'Contents',
      'Resources',
      'en.lproj',
      'Localizable.strings',
    );
    writeFileSync(broken, '{ not a plist');
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.equal(options.status().skipped, 1);
    assert.equal(titleOf(options.panes(), MENU_BAR), 'Control Center');
    assert.equal(options.search('clock options', learnt).length, 0);
  });

  test('a pane named nowhere takes the table’s name, else the bundle’s', () => {
    const info = (id: string) => ({
      CFBundleIdentifier: id,
      CFBundleName: 'Bundle Name',
      EXAppExtensionAttributes: {
        EXExtensionPointIdentifier: SETTINGS_EXTENSION_POINT,
        SettingsExtensionAttributes: {
          allowsXAppleSystemPreferencesURLScheme: true,
        },
      },
    });
    assert.equal(readPane(info(DISPLAYS), undefined, 'en')?.name, 'Displays');
    assert.equal(
      readPane(info('com.apple.New-Settings.extension'), undefined, 'en')?.name,
      'Bundle Name',
    );
    // Older names come after the loctable's.
    assert.equal(
      readPane(
        info(DISPLAYS),
        { en: { CFBundleDisplayName: 'Displays Here' } },
        'en',
        { english: { CFBundleDisplayName: 'Older' } },
      )?.name,
      'Displays Here',
    );
  });
});

describe('the panes across a macOS update', () => {
  test('a new build reads them again, the old cache’s panes answering meanwhile', async () => {
    writeVersion(root, '15');
    const first = provider();
    first.options.start();
    await first.turn();
    assert.equal(titleOf(first.options.panes(), MENU_BAR), 'Control Center');

    // macOS is updated: the panes change under the same folder.
    rmSync(root, { recursive: true });
    writeVersion(root, '26');
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = provider({
      build: async () => '25B2',
      readPlist: async (file) => {
        if (file.startsWith(root)) await gate;
        return JSON.parse(readFileSync(file, 'utf8')) as unknown;
      },
    });
    second.options.start();
    await second.options.idle();
    // The cache is held as the provider starts.
    assert.equal(titleOf(second.options.panes(), MENU_BAR), 'Control Center');
    const turned = second.turn();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(titleOf(second.options.panes(), MENU_BAR), 'Control Center');
    release();
    await turned;
    assert.equal(titleOf(second.options.panes(), MENU_BAR), 'Menu Bar');
    assert.equal(titleOf(second.options.panes(), SCREEN_SAVER), undefined);
    const written = JSON.parse(readFileSync(cache, 'utf8')) as {
      reader: number;
      build: string;
    };
    assert.equal(written.reader, SETTINGS_READER_VERSION);
    assert.equal(written.build, '25B2');
  });

  test('a cache of an earlier reader isn’t held: the table answers until the read', async () => {
    writeVersion(root, '27');
    writeFileSync(
      cache,
      JSON.stringify({
        reader: SETTINGS_READER_VERSION - 1,
        build: '25A1',
        language: 'en-GB',
        skipped: 0,
        options: [],
        panes: [],
      }),
    );
    const { options, turn } = provider();
    options.start();
    await options.idle();
    assert.deepEqual(options.panes(), settingItems);
    await turn();
    assert.equal(
      titleOf(options.panes(), GAME_CONTROLLERS),
      'Game Controllers',
    );
  });
});

describe('a pane the Mac has', () => {
  test('is found by id, opens as a pane, and is named as the Mac names it', async () => {
    writeVersion(root, '15');
    const { options, turn } = provider();
    options.start();
    await turn();
    const unknown = options.find(`setting:${GAME_CONTROLLERS}`);
    assert.equal(unknown?.title, 'Game Controllers');
    assert.equal(
      settingOptionUrl(unknown!),
      `x-apple.systempreferences:${GAME_CONTROLLERS}`,
    );
    assert.equal(
      options.find('setting:com.apple.Not-There.extension'),
      undefined,
    );
    const deps = {
      apps: { find: () => undefined },
      quicklinks: new Map(),
      scripts: { titleOf: () => null },
      catalog: { ids: new Set<string>(), names: new Map() },
      settingOptions: options,
    } as unknown as Parameters<typeof nameOfItem>[1] & Partial<ActionDeps>;
    assert.equal(nameOfItem(`setting:${MENU_BAR}`, deps), 'Control Center');
    assert.equal(
      nameOfItem(`setting:${GAME_CONTROLLERS}`, deps),
      'Game Controllers',
    );
  });

  test('a pane’s id is told from an option’s by its shape', () => {
    assert.ok(isPaneId(`setting:${GAME_CONTROLLERS}`));
    assert.ok(!isPaneId(`setting:${DISPLAYS}?nightShiftSection`));
    assert.ok(!isPaneId(`setting:${DISPLAYS}/BG`));
    assert.ok(!isPaneId('setting:'));
    assert.ok(!isPaneId('app:/Applications/Safari.app'));
  });

  test('the rows are those found, under their names, with General kept and icons given', () => {
    const rows = paneItems(
      [
        { id: MENU_BAR, name: 'Control Center' },
        { id: GAME_CONTROLLERS, name: 'Game Controllers' },
        { id: MENU_BAR, name: 'Again' },
      ],
      (id) => (id === MENU_BAR ? { type: 'cached', key: 'k' } : undefined),
    );
    assert.deepEqual(
      rows.map(({ title }) => title),
      ['Control Center', 'Game Controllers', 'General'],
    );
    assert.deepEqual(rows[0]?.icon, { type: 'cached', key: 'k' });
    assert.equal(rows[1]?.icon, undefined);
    assert.deepEqual(paneItems([]), settingItems);
  });
});

describe('the panes in the main search’s answer', () => {
  const answer = (query: string, settingPanes?: LauncherItem[]) =>
    orderedAnswer({
      query,
      now: 0,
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
        ...(settingPanes && { settingPanes }),
      },
      tools: [],
      main: { items: [] },
      files: { items: [], done: true },
      shown: NO_CONTEXT,
    });
  const rows = (found: ReturnType<typeof answer>) =>
    found.sections.flatMap(({ items }) => items.map(({ title }) => title));

  test('the Mac’s panes, as told, in place of the table’s', () => {
    const mac = paneItems([
      { id: GAME_CONTROLLERS, name: 'Game Controllers' },
      { id: MENU_BAR, name: 'Control Center' },
    ]);
    assert.ok(
      rows(answer('game controllers', mac)).includes('Game Controllers'),
    );
    assert.ok(!rows(answer('wallet', mac)).includes('Wallet & Apple Pay'));
    assert.ok(rows(answer('control center', mac)).includes('Control Center'));
  });

  test('the table’s, when the state doesn’t say', () => {
    assert.ok(rows(answer('wallet')).includes('Wallet & Apple Pay'));
    assert.ok(!rows(answer('game controllers')).includes('Game Controllers'));
  });

  test('every version’s layout gives rows the answer can list', async () => {
    for (const version of VERSIONS) {
      rmSync(root, { recursive: true, force: true });
      rmSync(cache, { force: true });
      writeVersion(root, version);
      const { options, turn } = provider();
      options.start();
      await turn();
      const found = rows(answer('general', [...options.panes()]));
      assert.ok(found.includes('General'), version);
    }
  });
});
