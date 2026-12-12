// SPDX-License-Identifier: GPL-3.0-or-later
// The Settings options provider against a fake extensions folder in a
// temporary folder. Its property lists are written as the JSON plutil turns
// them into, and read by a fake reader that counts what it reads, so the
// tests can tell when the Mac's files are read and when they aren't.
import assert from 'node:assert/strict';
import {
  existsSync,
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
  SETTINGS_EXTENSION_POINT,
  SETTINGS_READER_VERSION,
} from '../../../shared/launcher/settingsOptions';
import {
  createSettingsOptions,
  type SettingsOptionsDeps,
} from '../../../src/launcher/providers/settingsOptions';

const MENU_BAR = 'com.apple.ControlCenter-Settings.extension';
const DISPLAYS = 'com.apple.Displays-Settings.extension';

let dir = '';
let root = '';
let cache = '';

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(
    file,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
};

/** One extension's files, under `root`. */
function extension(
  name: string,
  id: string,
  files: {
    names?: unknown;
    strings?: unknown;
    terms?: Record<string, unknown>;
    point?: string;
  },
) {
  const resources = path.join(root, name, 'Contents', 'Resources');
  write(path.join(root, name, 'Contents', 'Info.plist'), {
    CFBundleIdentifier: id,
    EXAppExtensionAttributes: {
      EXExtensionPointIdentifier: files.point ?? SETTINGS_EXTENSION_POINT,
      SettingsExtensionAttributes: {
        allowsXAppleSystemPreferencesURLScheme: true,
      },
    },
  });
  if (files.names !== undefined) {
    write(path.join(resources, 'InfoPlist.loctable'), files.names);
  }
  if (files.strings !== undefined) {
    write(path.join(resources, 'Localizable.loctable'), files.strings);
  }
  for (const [file, value] of Object.entries(files.terms ?? {})) {
    write(path.join(resources, file), value);
  }
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-options-')));
  root = path.join(dir, 'Extensions');
  cache = path.join(dir, 'userData', 'launcher', 'settings-index.json');
  extension('ControlCenterSettings.appex', MENU_BAR, {
    names: {
      en: { CFBundleDisplayName: 'Menu Bar' },
      de: { CFBundleDisplayName: 'Menüleiste' },
    },
    strings: {
      en: {
        BG: 'Show menu bar background',
        BG_AX: 'Change show menu bar background',
        PROSE: 'Shows the background.',
      },
      de: { BG: 'Menüleistenhintergrund anzeigen' },
    },
  });
  extension('Displays.appex', DISPLAYS, {
    names: { en: { CFBundleDisplayName: 'Displays' } },
    terms: {
      'en.lproj/Displays.searchTerms': {
        nightShiftSection: {
          localizableStrings: [{ title: 'Night Shift', index: 'blue light' }],
        },
      },
      'de.lproj/Displays.searchTerms': {
        nightShiftSection: {
          localizableStrings: [{ title: 'Night Shift', index: 'Blaulicht' }],
        },
      },
    },
  });
  // A widget, not a pane: read, but gives nothing.
  extension('Widget.appex', 'com.apple.widget', {
    point: 'com.apple.widgetkit-extension',
    strings: { en: { A: 'Should Not Show' } },
  });
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A provider over the fake folder, with its reads counted and its
 *  background turn run only when the test says. */
function provider(overrides: Partial<SettingsOptionsDeps> = {}) {
  const reads: string[] = [];
  const turns: (() => void)[] = [];
  const logs: string[] = [];
  const options = createSettingsOptions({
    file: cache,
    language: () => 'en-GB',
    root,
    build: async () => '26A434',
    readPlist: async (file) => {
      reads.push(file);
      return JSON.parse(readFileSync(file, 'utf8')) as unknown;
    },
    later: (run) => turns.push(run),
    log: (line) => logs.push(line),
    ...overrides,
  });
  const turn = async () => {
    for (const run of turns.splice(0)) run();
    await options.idle();
  };
  return { options, reads, turns, turn, logs };
}

const titles = (items: readonly { title: string }[]) =>
  items.map(({ title }) => title).sort();

describe('the Settings options provider', () => {
  test('reads nothing until its background turn', () => {
    const { options, reads, turns } = provider();
    options.start();
    assert.equal(turns.length, 1);
    assert.deepEqual(options.items(), []);
    assert.equal(reads.length, 0);
  });

  test('reads the panes on its turn, and writes the cache', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.deepEqual(titles(options.items()), [
      'Night Shift',
      'Show menu bar background',
    ]);
    const written = JSON.parse(readFileSync(cache, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(written.reader, SETTINGS_READER_VERSION);
    assert.equal(written.build, '26A434');
    assert.equal(written.language, 'en-GB');
  });

  test('searching reads nothing from the disk', async () => {
    const { options, reads, turn } = provider();
    options.start();
    await turn();
    const before = reads.length;
    for (const query of ['night', 'menubar background', 'zzqx']) {
      rank(query, options.items());
    }
    options.options();
    options.status();
    assert.equal(reads.length, before);
  });

  test('menubar background finds its option first', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.equal(
      rank('menubar background', options.items())[0]?.title,
      'Show menu bar background',
    );
  });

  test('the cache is used when the build and language match', async () => {
    const first = provider();
    first.options.start();
    await first.turn();

    const second = provider();
    second.options.start();
    await second.turn();
    assert.equal(second.reads.length, 0);
    assert.deepEqual(
      titles(second.options.items()),
      titles(first.options.items()),
    );
  });

  test('read again for another build, the old cache answering meanwhile', async () => {
    const first = provider();
    first.options.start();
    await first.turn();

    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const second = provider({
      build: async () => '26B100',
      readPlist: async (file) => {
        await gate;
        return JSON.parse(readFileSync(file, 'utf8')) as unknown;
      },
    });
    second.options.start();
    for (const run of second.turns.splice(0)) run();
    // Let the cache be read before the gate holds the Mac's files back.
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(
      titles(second.options.items()),
      titles(first.options.items()),
    );
    assert.equal(second.options.status().reading, true);
    release();
    await second.options.idle();
    const written = JSON.parse(readFileSync(cache, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(written.build, '26B100');
  });

  test('read again for another language, in that language', async () => {
    const first = provider();
    first.options.start();
    await first.turn();

    const second = provider({ language: () => 'de-DE' });
    second.options.start();
    await second.turn();
    assert.ok(second.reads.length > 0);
    const items = second.options.items();
    assert.deepEqual(titles(items), [
      'Menüleistenhintergrund anzeigen',
      'Night Shift',
    ]);
    assert.equal(
      items.find(({ title }) => title === 'Night Shift')?.subtitle,
      'Displays',
    );
    // English words still find it.
    assert.equal(
      rank('menubar background', items)[0]?.title,
      'Menüleistenhintergrund anzeigen',
    );
  });

  test('read again when the reader changed', async () => {
    write(cache, {
      reader: SETTINGS_READER_VERSION - 1,
      build: '26A434',
      language: 'en-GB',
      skipped: 0,
      options: [],
    });
    const { options, reads, turn } = provider();
    options.start();
    await turn();
    assert.ok(reads.length > 0);
    assert.equal(options.items().length, 2);
  });

  test('a cache that is not JSON is read again, not trusted', async () => {
    write(cache, '{ not json');
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.equal(options.items().length, 2);
  });

  test('a file that can’t be read is skipped and counted', async () => {
    write(
      path.join(
        root,
        'Displays.appex',
        'Contents',
        'Resources',
        'en.lproj',
        'Broken.searchTerms',
      ),
      'not a plist',
    );
    write(
      path.join(
        root,
        'ControlCenterSettings.appex',
        'Contents',
        'Resources',
        'Localizable.loctable',
      ),
      'not a plist',
    );
    write(path.join(root, 'Broken.appex', 'Contents', 'Info.plist'), 'junk');
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.equal(options.status().skipped, 3);
    // What could be read still is.
    assert.deepEqual(titles(options.items()), ['Night Shift']);
  });

  test('no extensions folder gives no options and no error', async () => {
    const { options, turn, logs } = provider({ root: path.join(dir, 'none') });
    options.start();
    await turn();
    assert.deepEqual(options.items(), []);
    assert.ok(!logs.some((line) => line.startsWith("Couldn't")));
  });

  test('with no panes to read, as off a Mac, nothing is run or written', async () => {
    let builds = 0;
    const { options, turn, reads, logs } = provider({
      root: path.join(dir, 'none'),
      build: async () => {
        builds += 1;
        return '26A434';
      },
    });
    options.start();
    await turn();
    assert.equal(builds, 0);
    assert.deepEqual(reads, []);
    assert.equal(existsSync(cache), false);
    assert.deepEqual(logs, []);
    assert.equal(options.status().reading, false);
  });

  test('stopped while reading, it writes nothing', async () => {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { options, turns } = provider({
      readPlist: async (file) => {
        await gate;
        return JSON.parse(readFileSync(file, 'utf8')) as unknown;
      },
    });
    options.start();
    for (const run of turns.splice(0)) run();
    options.stop();
    release();
    await options.idle();
    assert.equal(existsSync(cache), false);
    assert.deepEqual(options.items(), []);
  });

  test('stopped before its turn, it reads nothing', async () => {
    const { options, reads, turn } = provider();
    options.start();
    options.stop();
    await turn();
    assert.equal(reads.length, 0);
  });

  test('started twice, it reads once', async () => {
    const { options, turns } = provider();
    options.start();
    options.start();
    assert.equal(turns.length, 1);
  });
});

describe('the Settings options straight after a start', () => {
  /** A cache written by a first provider, for the Mac and language given. */
  async function cached(overrides: Partial<SettingsOptionsDeps> = {}) {
    const first = provider(overrides);
    first.options.start();
    await first.turn();
    return titles(first.options.items());
  }

  test('the cache is held at once, before the background turn, reading nothing of the Mac’s', async () => {
    const before = await cached();
    const { options, reads, turns } = provider();
    options.start();
    await options.idle();
    assert.equal(turns.length, 1, 'the turn is still to come');
    assert.equal(reads.length, 0);
    assert.deepEqual(titles(options.items()), before);
    assert.equal(
      options.search('menubar background', {
        frecency: {},
        affinity: {},
        now: 0,
      })[0]?.title,
      'Show menu bar background',
    );
    assert.ok(options.paneIcons().length > 0);
  });

  test('a cache of another build is held at once, then read again on its turn', async () => {
    const before = await cached();
    const { options, reads, turn } = provider({ build: async () => '26B100' });
    options.start();
    await options.idle();
    assert.deepEqual(titles(options.items()), before);
    assert.equal(reads.length, 0);
    await turn();
    assert.ok(reads.length > 0);
    const written = JSON.parse(readFileSync(cache, 'utf8')) as Record<
      string,
      unknown
    >;
    assert.equal(written.build, '26B100');
  });

  test('a cache of the right build is still checked on its turn, and kept', async () => {
    const before = await cached();
    const { options, reads, turn } = provider();
    options.start();
    await turn();
    assert.equal(reads.length, 0);
    assert.deepEqual(titles(options.items()), before);
  });

  test('a cache of another language isn’t held', async () => {
    await cached();
    const { options } = provider({ language: () => 'de-DE' });
    options.start();
    await options.idle();
    assert.deepEqual(options.items(), []);
  });

  test('a cache of another reader isn’t held', async () => {
    await cached();
    const written = JSON.parse(readFileSync(cache, 'utf8')) as Record<
      string,
      unknown
    >;
    write(cache, { ...written, reader: SETTINGS_READER_VERSION + 1 });
    const { options } = provider();
    options.start();
    await options.idle();
    assert.deepEqual(options.items(), []);
  });

  test('no cache, or one that isn’t JSON: nothing held, nothing said', async () => {
    const none = provider();
    none.options.start();
    await none.options.idle();
    assert.deepEqual(none.options.items(), []);
    write(cache, '{not json');
    const broken = provider();
    broken.options.start();
    await broken.options.idle();
    assert.deepEqual(broken.options.items(), []);
    assert.deepEqual([...none.logs, ...broken.logs], []);
  });

  test('stopped before the cache is read, nothing is held', async () => {
    await cached();
    const { options } = provider();
    options.start();
    options.stop();
    await options.idle();
    assert.deepEqual(options.items(), []);
  });
});

describe('the Settings options in the main search', () => {
  const learnt = { frecency: {}, affinity: {}, now: 0 };

  test('found by their words, with their pane under them and its icon', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const [row] = options.search('menubar background', learnt);
    assert.equal(row?.title, 'Show menu bar background');
    assert.equal(row?.subtitle, 'Menu Bar');
    assert.equal(row?.source, 'setting');
    const pane = options
      .paneIcons()
      .find(({ bundleId }) => bundleId === MENU_BAR);
    assert.equal(pane?.path, path.join(root, 'ControlCenterSettings.appex'));
    assert.equal(pane?.name, 'Menu Bar');
    assert.deepEqual(row?.icon, {
      type: 'cached',
      key: `${MENU_BAR}-${pane?.mtime}`,
    });
    assert.deepEqual(options.search('zzqx', learnt), []);
    assert.deepEqual(options.search('', learnt), []);
  });

  test('searching reads nothing from the disk', async () => {
    const { options, reads, turn } = provider();
    options.start();
    await turn();
    const before = reads.length;
    for (const query of ['n', 'night', 'menubar background', 'zzqx']) {
      options.search(query, learnt);
    }
    options.find('setting:x');
    options.paneIcons();
    assert.equal(reads.length, before);
  });

  test('empty until the first read is done', () => {
    const { options } = provider();
    options.start();
    assert.deepEqual(options.search('night', learnt), []);
    assert.deepEqual(options.paneIcons(), []);
    assert.equal(
      options.find(`setting:${DISPLAYS}?nightShiftSection`),
      undefined,
    );
  });

  test('an option is found by its id, with the spot it opens at', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const night = options.find(`setting:${DISPLAYS}?nightShiftSection`);
    assert.equal(night?.title, 'Night Shift');
    assert.equal(night?.anchor, 'nightShiftSection');
    const background = options.search('menubar background', learnt)[0];
    // A label opens at the spot its English words name.
    assert.equal(
      options.find(background?.id ?? '')?.anchor,
      'ShowMenuBarBackground',
    );
    assert.equal(options.find(`setting:${DISPLAYS}?forged`), undefined);
  });

  test('the cache keeps the panes, and their icons come back with it', async () => {
    const first = provider();
    first.options.start();
    await first.turn();
    const written = JSON.parse(readFileSync(cache, 'utf8')) as {
      panes: { id: string; bundle: string }[];
    };
    assert.deepEqual(
      written.panes.map(({ id }) => id).sort(),
      [MENU_BAR, DISPLAYS].sort(),
    );
    const second = provider();
    second.options.start();
    await second.turn();
    assert.equal(second.reads.length, 0);
    assert.deepEqual(second.options.paneIcons(), first.options.paneIcons());
  });

  test('a pane the cache places outside the folder read gets no icon', async () => {
    write(cache, {
      reader: SETTINGS_READER_VERSION,
      build: '26A434',
      language: 'en-GB',
      skipped: 0,
      options: [
        {
          id: `setting:${DISPLAYS}?nightShiftSection`,
          paneId: DISPLAYS,
          pane: 'Displays',
          title: 'Night Shift',
          anchor: 'nightShiftSection',
          strong: true,
        },
      ],
      panes: [
        {
          id: DISPLAYS,
          name: 'Displays',
          bundle: '/Applications/Evil.app/x.appex',
          mtime: 1,
        },
      ],
    });
    const { options, turn } = provider();
    options.start();
    await turn();
    assert.deepEqual(options.paneIcons(), []);
    assert.equal(options.search('night', learnt)[0]?.icon, undefined);
  });
});
