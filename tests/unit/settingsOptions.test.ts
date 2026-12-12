// SPDX-License-Identifier: GPL-3.0-or-later
// The Settings options: the three files a pane gives, as plutil reads them,
// written here by hand in their shapes; the rule that picks options from a
// pane's strings; and how they rank against what else the launcher lists.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { matchScore, rank } from '../../shared/launcher/rank';
import {
  isCurrentIndex,
  isLinkablePane,
  labelKey,
  looksLikeOption,
  optionItem,
  optionTitle,
  paneOptions,
  parseIndex,
  parseLoctable,
  parseSearchTerms,
  pickLanguage,
  readPane,
  SETTINGS_EXTENSION_POINT,
  SETTINGS_READER_VERSION,
  settingOptionUrl,
  type SettingPane,
} from '../../shared/launcher/settingsOptions';
import { settingItems } from '../../shared/launcher/settingsPanes';
import { optionEntries } from '../../shared/launcher/settingsSearch';
import type { LauncherItem } from '../../shared/launcher/types';

const MENU_BAR_ID = 'com.apple.ControlCenter-Settings.extension';

/** An Info.plist of a Settings pane, in the newer form. */
const info = (id: string, allowed = true) => ({
  CFBundleIdentifier: id,
  CFBundleName: 'ControlCenterSettings',
  EXAppExtensionAttributes: {
    EXExtensionPointIdentifier: SETTINGS_EXTENSION_POINT,
    SettingsExtensionAttributes: {
      allowsXAppleSystemPreferencesURLScheme: allowed,
    },
  },
});

const names = {
  en: { CFBundleDisplayName: 'Menu Bar' },
  de: { CFBundleDisplayName: 'Menüleiste' },
};

/** A Localizable.loctable: languages, then strings by key, with a plural
 *  rule (a dictionary) and a provenance entry that aren't strings. */
const localizable = {
  LocProvenance: { en: 1 },
  en: {
    BG: 'Show menu bar background',
    BG_AX: 'Change show menu bar background',
    RECENT: 'Recent documents, applications and servers',
    AUTOHIDE: 'Automatically hide and show the menu bar',
    AUTOHIDE_AX: 'Change automatically hide and show the menu bar',
    CLOCK: 'Clock Options…',
    PROSE: 'Show the menu bar background so that it stands out.',
    ALERT: 'Are you sure?',
    FORMAT: '%@ items',
    KEY: 'AX_MENU_BAR',
    ADD: 'Add Item',
    DONE: 'Done',
    TURN_ON: 'Turn On',
    LOWER: 'lower case words',
    QUOTED: 'Show “Now Playing”',
    LONG: 'This One Has Far Too Many Words To Be The Name Of An Option',
    PLURAL: { NSStringLocalizedFormatKey: '%#@n@' },
    SPACES: 'Show Spaces',
    SPACES2: 'Show spaces',
  },
  de: {
    BG: 'Menüleistenhintergrund anzeigen',
    SPACES: 'Spaces anzeigen',
  },
};

/** A .searchTerms list: keyed by the spot, entries under
 *  localizableStrings, extra words split by commas. */
const searchTerms = {
  RecentItems: {
    localizableStrings: [
      { title: 'Recent documents', index: 'recents, history, Recent Items' },
    ],
  },
  'bad key/../x': {
    localizableStrings: [{ title: 'Ignored', index: '' }],
  },
  Empty: { localizableStrings: [{ index: 'no title' }] },
};

const pane: SettingPane = { id: MENU_BAR_ID, name: 'Menu Bar' };

describe('reading a pane', () => {
  test('a Settings pane that may be opened by link is read', () => {
    assert.deepEqual(readPane(info(MENU_BAR_ID), names, 'en-GB'), pane);
  });

  test('its name is in the person’s language where the Mac has it', () => {
    assert.equal(
      readPane(info(MENU_BAR_ID), names, 'de-DE')?.name,
      'Menüleiste',
    );
  });

  test('without names, the hand-written name, then the bundle’s', () => {
    assert.equal(
      readPane(info(MENU_BAR_ID), undefined, 'en')?.name,
      'Menu Bar',
    );
    assert.equal(
      readPane(info('com.apple.Unknown-Settings.extension'), null, 'en')?.name,
      'ControlCenterSettings',
    );
  });

  test('the older form of the extension point counts', () => {
    assert.equal(
      isLinkablePane({
        CFBundleIdentifier: 'x',
        NSExtension: {
          NSExtensionPointIdentifier: SETTINGS_EXTENSION_POINT,
          NSExtensionAttributes: {
            SettingsExtensionAttributes: {
              allowsXAppleSystemPreferencesURLScheme: true,
            },
          },
        },
      }),
      true,
    );
  });

  test('a pane that refuses links, or another kind of extension, is not', () => {
    assert.equal(readPane(info(MENU_BAR_ID, false), names, 'en'), null);
    assert.equal(
      readPane(
        {
          CFBundleIdentifier: 'com.apple.widget',
          EXAppExtensionAttributes: {
            EXExtensionPointIdentifier: 'com.apple.widgetkit-extension',
            SettingsExtensionAttributes: {
              allowsXAppleSystemPreferencesURLScheme: true,
            },
          },
        },
        names,
        'en',
      ),
      null,
    );
    assert.equal(readPane('not a plist', names, 'en'), null);
    assert.equal(readPane(null, names, 'en'), null);
  });

  test('an id that could reach outside a link is refused', () => {
    assert.equal(readPane(info('a?b&c'), names, 'en'), null);
    assert.equal(readPane(info(''), names, 'en'), null);
  });
});

describe('languages', () => {
  test('the same, then less of it, then any of the same language', () => {
    assert.equal(pickLanguage(['en', 'de', 'en_GB'], 'en-GB'), 'en_GB');
    assert.equal(pickLanguage(['en', 'de'], 'en-GB'), 'en');
    assert.equal(pickLanguage(['zh_CN', 'zh_TW'], 'zh-Hans-CN'), 'zh_CN');
    assert.equal(pickLanguage(['pt_BR'], 'pt'), 'pt_BR');
    assert.equal(pickLanguage(['English', 'German'], 'en'), 'English');
    assert.equal(pickLanguage(['en', 'de'], 'fr'), null);
    assert.equal(pickLanguage(['en'], ''), null);
  });
});

describe('the three formats', () => {
  test('a loctable keeps strings by language, skipping plural rules', () => {
    const tables = parseLoctable(localizable);
    assert.equal(tables.get('en')?.BG, 'Show menu bar background');
    assert.equal(tables.get('en')?.PLURAL, undefined);
    assert.equal(tables.get('de')?.BG, 'Menüleistenhintergrund anzeigen');
    assert.equal(parseLoctable('junk').size, 0);
    assert.equal(parseLoctable([1, 2]).size, 0);
  });

  test('search terms give a title, its words and its spot', () => {
    assert.deepEqual(parseSearchTerms(searchTerms), [
      {
        key: 'RecentItems',
        title: 'Recent documents',
        words: ['recents', 'history', 'Recent Items'],
      },
    ]);
    assert.deepEqual(parseSearchTerms(null), []);
    assert.deepEqual(parseSearchTerms({ A: 'text' }), []);
  });

  test('an entry held without the list is taken too', () => {
    assert.deepEqual(
      parseSearchTerms({ Spot: { title: 'True Tone', index: 'colour' } }),
      [{ key: 'Spot', title: 'True Tone', words: ['colour'] }],
    );
  });
});

describe('the option rule', () => {
  test('option names pass', () => {
    for (const title of [
      'Show menu bar background',
      'Natural scrolling',
      'Tap to click',
      'Night Shift',
      'Hot Corners',
      'Wi-Fi',
      'Key repeat rate',
      '夜间模式',
    ]) {
      assert.equal(looksLikeOption(title), true, title);
    }
  });

  test('prose, alerts, keys, list actions and buttons don’t', () => {
    for (const title of [
      'Show the menu bar background so that it stands out.',
      'Are you sure?',
      'Choose a colour:',
      '%@ items',
      'AX_MENU_BAR',
      'Add Item',
      'Remove Printer',
      'Rename',
      'Change show menu bar background',
      'Done',
      'Turn On',
      'Learn More',
      'Show When Active',
      'lower case words',
      'Show “Now Playing”',
      'Open (Default)',
      'Line one\nline two',
      'This One Has Far Too Many Words To Be The Name Of An Option',
      '',
    ]) {
      assert.equal(looksLikeOption(title), false, title);
    }
  });

  test('a trailing ellipsis is dropped, not refused', () => {
    assert.equal(optionTitle('Night Shift…'), 'Night Shift');
    assert.equal(optionTitle('Hot Corners...'), 'Hot Corners');
    assert.equal(looksLikeOption(optionTitle('Night Shift…')), true);
  });

  test('a word that only begins like a list action is kept', () => {
    assert.equal(looksLikeOption('Address book'), true);
    assert.equal(looksLikeOption('Editor font'), true);
  });
});

const englishOptions = () =>
  paneOptions({
    pane,
    terms: { local: [], english: parseSearchTerms(searchTerms) },
    strings: { english: parseLoctable(localizable).get('en') },
  });

describe('a pane’s options', () => {
  test('search terms first, then strong strings, then weak ones', () => {
    const options = englishOptions();
    assert.deepEqual(
      options.map(({ title, strong }) => [title, strong]),
      [
        ['Recent documents', true],
        ['Show menu bar background', true],
        ['Automatically hide and show the menu bar', true],
        ['Recent documents, applications and servers', false],
        ['Clock Options', false],
        ['Show Spaces', false],
      ],
    );
  });

  test('a search term opens at its spot, with its words as keywords', () => {
    const [recent] = englishOptions();
    assert.equal(recent?.anchor, 'RecentItems');
    assert.deepEqual(recent?.keywords, ['recents', 'history', 'Recent Items']);
    assert.equal(
      recent && settingOptionUrl(recent),
      `x-apple.systempreferences:${MENU_BAR_ID}?RecentItems`,
    );
  });

  test('a string opens at the spot its English label names', () => {
    const byTitle = new Map(
      englishOptions().map((option) => [option.title, option]),
    );
    const background = byTitle.get('Show menu bar background');
    assert.equal(background?.anchor, 'ShowMenuBarBackground');
    assert.equal(
      background && settingOptionUrl(background),
      `x-apple.systempreferences:${MENU_BAR_ID}?ShowMenuBarBackground`,
    );
    // Its ellipsis is dropped, and its id is made from its title.
    assert.equal(byTitle.get('Clock Options')?.anchor, 'ClockOptions');
    assert.equal(
      byTitle.get('Clock Options')?.id,
      `setting:${MENU_BAR_ID}/clock-options`,
    );
    // In another language, still the English label's spot.
    const tables = parseLoctable(localizable);
    const german = paneOptions({
      pane: { id: MENU_BAR_ID, name: 'Menüleiste' },
      terms: { local: [], english: [] },
      strings: { english: tables.get('en'), local: tables.get('de') },
    }).find(({ title }) => title === 'Menüleistenhintergrund anzeigen');
    assert.equal(german?.anchor, 'ShowMenuBarBackground');
    // And the same id as in English, so pins and names hold.
    assert.equal(german?.id, background?.id);
    // Read back from the cache with it.
    const index = parseIndex({
      reader: SETTINGS_READER_VERSION,
      build: '27A1',
      language: 'en',
      options: englishOptions(),
    });
    assert.deepEqual(index?.options, englishOptions());
  });

  test('a label gives its spot in UpperCamelCase, and only a safe one', () => {
    assert.equal(labelKey('Hot Corners…'), 'HotCorners');
    assert.equal(labelKey('Hot Corners...'), 'HotCorners');
    assert.equal(labelKey('Show menu bar background'), 'ShowMenuBarBackground');
    assert.equal(labelKey('Wi-Fi & Network'), 'WiFiNetwork');
    assert.equal(labelKey('Don’t show again'), 'DontShowAgain');
    assert.equal(labelKey('Allow 3 apps'), 'Allow3Apps');
    // Nothing that couldn't sit in a link, nor anything at all.
    assert.equal(labelKey('Café options'), null);
    assert.equal(labelKey('…'), null);
    assert.equal(labelKey(' '), null);
    assert.equal(labelKey('Word '.repeat(30)), null);
  });

  test('a label that is its pane’s name again is still left to the pane row', () => {
    const options = paneOptions({
      pane: { id: MENU_BAR_ID, name: 'Menu Bar' },
      terms: { local: [], english: [] },
      strings: {
        english: { TITLE: 'Menu Bar', BG: 'Show menu bar background' },
      },
    });
    assert.equal(
      options.find(({ title }) => title === 'Menu Bar')?.anchor,
      'MenuBar',
    );
    assert.deepEqual(
      optionEntries(options).map(({ item }) => item.title),
      ['Show menu bar background'],
    );
  });

  test('repeats differing only in case are kept once', () => {
    const titles = englishOptions().map(({ title }) => title.toLowerCase());
    assert.equal(new Set(titles).size, titles.length);
  });

  test('ids are stable and unique', () => {
    const ids = englishOptions().map(({ id }) => id);
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual(
      ids,
      englishOptions().map(({ id }) => id),
    );
    assert.ok(ids.every((id) => id.startsWith(`setting:${MENU_BAR_ID}`)));
  });

  test('in another language: its titles, chosen by the English rule', () => {
    const tables = parseLoctable(localizable);
    const options = paneOptions({
      pane: { id: MENU_BAR_ID, name: 'Menüleiste' },
      terms: {
        local: [{ key: 'RecentItems', title: 'Zuletzt benutzt', words: [] }],
        english: parseSearchTerms(searchTerms),
      },
      strings: { english: tables.get('en'), local: tables.get('de') },
    });
    const byTitle = new Map(options.map((option) => [option.title, option]));
    // Strong by the English "Change …" label, titled in German, with the
    // English title kept as a keyword.
    assert.equal(byTitle.get('Menüleistenhintergrund anzeigen')?.strong, true);
    assert.deepEqual(byTitle.get('Menüleistenhintergrund anzeigen')?.keywords, [
      'Show menu bar background',
    ]);
    // A string with no German falls back to the English.
    assert.ok(byTitle.has('Automatically hide and show the menu bar'));
    // The German search term carries the English words.
    assert.deepEqual(byTitle.get('Zuletzt benutzt')?.keywords, [
      'Recent documents',
      'recents',
      'history',
      'Recent Items',
    ]);
    assert.equal(byTitle.get('Zuletzt benutzt')?.anchor, 'RecentItems');
  });

  test('a pane that gives nothing gives no options, and keeps its pane row', () => {
    assert.deepEqual(
      paneOptions({ pane, terms: { local: [], english: [] }, strings: {} }),
      [],
    );
    assert.ok(settingItems.some(({ id }) => id === `setting:${MENU_BAR_ID}`));
  });

  test('a row reads the option, with its pane under it', () => {
    const [recent] = englishOptions();
    assert.ok(recent);
    const item = optionItem(recent);
    assert.equal(item.title, 'Recent documents');
    assert.equal(item.subtitle, 'Menu Bar');
    assert.equal(item.source, 'setting');
    assert.equal(item.actions[0], 'open');
  });
});

describe('ranking options', () => {
  const rows = (): LauncherItem[] => [
    ...settingItems,
    ...englishOptions().map(optionItem),
  ];

  test('menubar background finds Show menu bar background first', () => {
    assert.equal(
      rank('menubar background', rows())[0]?.title,
      'Show menu bar background',
    );
  });

  test('an option is found by its keywords, after its title', () => {
    assert.equal(rank('history', rows())[0]?.title, 'Recent documents');
    const recent = optionItem(englishOptions()[0]!);
    assert.ok(matchScore('recent', recent) > matchScore('history', recent));
  });
});

describe('the cache', () => {
  const file = (overrides: Record<string, unknown> = {}) => ({
    reader: SETTINGS_READER_VERSION,
    build: '26A434',
    language: 'en-GB',
    skipped: 2,
    options: englishOptions(),
    ...overrides,
  });

  test('read back whole when this reader wrote it', () => {
    const index = parseIndex(JSON.parse(JSON.stringify(file())));
    assert.deepEqual(index?.options, englishOptions());
    assert.equal(index?.skipped, 2);
    assert.ok(index && isCurrentIndex(index, '26A434', 'en-GB'));
  });

  test('not current for another build or language', () => {
    const index = parseIndex(file());
    assert.ok(index);
    assert.equal(isCurrentIndex(index, '26B100', 'en-GB'), false);
    assert.equal(isCurrentIndex(index, '26A434', 'de-DE'), false);
  });

  test('refused from another reader, or not a cache at all', () => {
    assert.equal(
      parseIndex(file({ reader: SETTINGS_READER_VERSION + 1 })),
      null,
    );
    assert.equal(parseIndex(file({ options: 'x' })), null);
    assert.equal(parseIndex('junk'), null);
    assert.equal(parseIndex(null), null);
  });

  test('options without an option’s shape are dropped', () => {
    const index = parseIndex(
      file({
        options: [
          ...englishOptions(),
          { id: 'tool:x', paneId: 'a', pane: 'A', title: 'T', strong: true },
          {
            id: 'setting:a',
            paneId: 'a?b',
            pane: 'A',
            title: 'T',
            strong: true,
          },
          {
            id: 'setting:a',
            paneId: 'a',
            pane: 'A',
            title: 'T',
            anchor: 'x&y',
            strong: true,
          },
          { id: 'setting:a', paneId: 'a', pane: 'A', title: '', strong: true },
          { id: 'setting:a', paneId: 'a', pane: 'A', title: 'T' },
          'junk',
        ],
        skipped: -1,
      }),
    );
    assert.deepEqual(index?.options, englishOptions());
    assert.equal(index?.skipped, 0);
  });
});
