// SPDX-License-Identifier: GPL-3.0-or-later
// System Settings' panes and options pinned and hidden: kept by ids that
// can never hold a path, offered Pin and Unpin (⌘⇧P) in ⌘K, listed in the
// empty launcher's Pinned section from the options held in memory, kept
// across a rebuild of the options, and kept, though not listed, while an
// option is away from this Mac. The Mac's files are faked in a temporary
// folder; nothing else on the disk is touched.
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

import {
  checkItemId,
  checkRunRequest,
  describeActions,
} from '../../../shared/launcher/commands';
import type { Effect } from '../../../shared/launcher/effects';
import {
  arrangePins,
  keptWhenGone,
  MAX_PINS,
  pinnable,
  readItemIds,
} from '../../../shared/launcher/pins';
import { SETTINGS_EXTENSION_POINT } from '../../../shared/launcher/settingsOptions';
import type { LauncherItem, ScoredItem } from '../../../shared/launcher/types';
import {
  type ActionDeps,
  listActions,
  runItem,
} from '../../../src/launcher/actions';
import { Effects } from '../../../src/launcher/effects';
import { Pins } from '../../../src/launcher/features/pins';
import { NO_CONTEXT, orderedAnswer } from '../../../src/launcher/ordered';
import {
  createSettingsOptions,
  type SettingsOptions,
} from '../../../src/launcher/providers/settingsOptions';
import { LauncherStore } from '../../../src/launcher/store';

const DISPLAYS = 'com.apple.Displays-Settings.extension';
const KEYBOARD = 'com.apple.Keyboard-Settings.extension';
const NIGHT_SHIFT = `setting:${DISPLAYS}?nightShiftSection`;
const KEY_REPEAT = `setting:${KEYBOARD}/key-repeat-rate`;
const KEYBOARD_PANE = `setting:${KEYBOARD}`;

let dir = '';
let root = '';
let cache = '';

const write = (file: string, value: unknown) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value));
};

/** One pane's extension, under `root`, as plutil gives its files. */
function extension(
  name: string,
  id: string,
  title: string,
  more: { strings?: unknown; terms?: Record<string, unknown> } = {},
) {
  const contents = path.join(root, name, 'Contents');
  write(path.join(contents, 'Info.plist'), {
    CFBundleIdentifier: id,
    EXAppExtensionAttributes: {
      EXExtensionPointIdentifier: SETTINGS_EXTENSION_POINT,
      SettingsExtensionAttributes: {
        allowsXAppleSystemPreferencesURLScheme: true,
      },
    },
  });
  write(path.join(contents, 'Resources', 'InfoPlist.loctable'), {
    en: { CFBundleDisplayName: title },
  });
  if (more.strings !== undefined) {
    write(
      path.join(contents, 'Resources', 'Localizable.loctable'),
      more.strings,
    );
  }
  for (const [file, value] of Object.entries(more.terms ?? {})) {
    write(path.join(contents, 'Resources', file), value);
  }
}

/** The keyboard pane, with Key repeat rate among its strings, or without
 *  it, as a macOS update may leave it. */
const keyboard = (withKeyRepeat = true) =>
  extension('Keyboard.appex', KEYBOARD, 'Keyboard', {
    strings: {
      en: withKeyRepeat
        ? {
            KR: 'Key repeat rate',
            KR_AX: 'Change key repeat rate',
            OTHER: 'Delay until repeat',
            OTHER_AX: 'Change delay until repeat',
          }
        : {
            OTHER: 'Delay until repeat',
            OTHER_AX: 'Change delay until repeat',
          },
    },
  });

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'settings-pins-')));
  root = path.join(dir, 'Extensions');
  cache = path.join(dir, 'userData', 'launcher', 'settings-index.json');
  extension('Displays.appex', DISPLAYS, 'Displays', {
    terms: {
      'en.lproj/Displays.searchTerms': {
        nightShiftSection: {
          localizableStrings: [{ title: 'Night Shift', index: 'blue light' }],
        },
      },
    },
  });
  keyboard();
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A provider over the fake folder, its background turn run when asked,
 *  for the macOS build `build.now`. */
function provider() {
  const turns: (() => void)[] = [];
  const build = { now: '26A434' };
  const options = createSettingsOptions({
    file: cache,
    language: () => 'en-GB',
    root,
    build: async () => build.now,
    readPlist: async (file) =>
      JSON.parse(readFileSync(file, 'utf8')) as unknown,
    later: (run) => turns.push(run),
    log: () => {},
  });
  const turn = async () => {
    for (const run of turns.splice(0)) run();
    await options.idle();
  };
  return { options, turn, build };
}

/** Pins kept in a launcher.json in the temporary folder, naming settings
 *  as the provider does. */
function pinsOver(options: Pick<SettingsOptions, 'find'>, file?: string) {
  const store = new LauncherStore(
    file ?? path.join(dir, 'userData', 'launcher.json'),
    () => 1,
  );
  const pins = new Pins({
    store,
    nameOf: (id) => options.find(id)?.title ?? null,
    actionName: () => null,
    heldRow: () => null,
  });
  return { store, pins };
}

/** The empty launcher's rows by section, with what the core gave in its
 *  answer to the same empty search. */
function emptyLauncher(
  pinned: readonly string[],
  hidden: readonly string[],
  fromCore: readonly LauncherItem[],
  settingPanes?: readonly LauncherItem[],
) {
  return orderedAnswer({
    query: '',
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
      pins: { pinned: [...pinned], hidden: [...hidden] },
      returnOnFile: 'open',
      hints: [],
      ...(settingPanes && { settingPanes: [...settingPanes] }),
    },
    tools: [],
    main: {
      items: fromCore.map((item): ScoredItem => ({ item, score: 0 })),
    },
    files: { items: [], done: true },
    shown: NO_CONTEXT,
  }).sections;
}

const pinnedRows = (sections: ReturnType<typeof emptyLauncher>) =>
  sections.find(({ heading }) => heading === 'Pinned')?.items ?? [];

describe('which settings can be kept', () => {
  test('a pane, and an option by its title or its spot', () => {
    for (const id of [
      KEYBOARD_PANE,
      KEY_REPEAT,
      NIGHT_SHIFT,
      'setting:com.apple.systempreferences.GeneralSettings',
      `setting:${DISPLAYS}?nightShiftSection-2`,
      `setting:${'a'.repeat(255)}/${'b'.repeat(160)}`,
    ]) {
      assert.equal(pinnable(id), true, id);
    }
  });

  test('never a path, two parts, an empty part or anything over-long', () => {
    for (const id of [
      'setting:../x',
      'setting:..',
      'setting:a/..',
      'setting:a?..',
      'setting:a..b/c',
      'setting:a/b..c',
      'setting:a/b/c',
      'setting:a?b?c',
      'setting:a/b?c',
      'setting:',
      'setting:/',
      'setting:a/',
      'setting:a?',
      'setting://etc',
      'setting:/Users/someone/Documents',
      'setting:~/Documents',
      'setting:a b',
      'setting:a\n/b',
      `setting:${'a'.repeat(256)}`,
      `setting:a/${'b'.repeat(161)}`,
      'file:/Users/someone/a.txt',
      'Setting:a',
    ]) {
      assert.equal(pinnable(id), false, JSON.stringify(id));
    }
  });

  test('pins and hides read back from launcher.json take the same check', () => {
    assert.deepEqual(
      readItemIds(
        [KEY_REPEAT, 'setting:../x', NIGHT_SHIFT, 'setting:a/b/c', 7],
        10,
      ),
      [KEY_REPEAT, NIGHT_SHIFT],
    );
  });

  test('only a setting is kept while it is away', () => {
    assert.equal(keptWhenGone(KEY_REPEAT), true);
    assert.equal(keptWhenGone(KEYBOARD_PANE), true);
    assert.equal(keptWhenGone('setting:../x'), false);
    assert.equal(keptWhenGone('app:com.apple.Safari'), false);
    assert.equal(keptWhenGone('tool:compress-video'), false);
  });
});

describe('Pin and Unpin on a setting', () => {
  test('⌘K offers Pin, Unpin and Hide, where other kinds have them', () => {
    const item = checkItemId(KEY_REPEAT, new Set(), {
      has: (id) => id === KEY_REPEAT,
    });
    assert.equal(item?.kind, 'setting');
    const actions = describeActions(item!);
    assert.deepEqual(
      actions.map(({ id }) => id),
      [
        'open',
        'set-alias',
        'set-hotkey',
        'copy-deep-link',
        'pin',
        'unpin',
        'hide-item',
        'reset-ranking',
      ],
    );
    assert.equal(actions.find(({ id }) => id === 'pin')?.shortcut, '⌘⇧P');
    assert.equal(actions.find(({ id }) => id === 'unpin')?.shortcut, '⌘⇧P');
    const known = { has: (id: string) => id === KEY_REPEAT };
    for (const action of ['pin', 'unpin', 'hide-item']) {
      assert.equal(
        checkRunRequest(
          { itemId: KEY_REPEAT, action, query: '' },
          new Set(),
          known,
        )?.action,
        action,
      );
    }
    // An option not held is no item to act on.
    assert.equal(
      checkRunRequest(
        { itemId: `setting:${KEYBOARD}/forged`, action: 'pin', query: '' },
        new Set(),
        known,
      ),
      null,
    );
  });

  test('the rows say so too', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    for (const row of [
      ...options.items(),
      ...options.panes(),
      ...options.search('key repeat', { frecency: {}, affinity: {}, now: 0 }),
    ]) {
      assert.ok(row.actions.includes('pin'), row.id);
      assert.ok(row.actions.includes('unpin'), row.id);
      assert.ok(row.actions.includes('hide-item'), row.id);
    }
  });

  test('through ⌘K and ⌘⇧P: pinned, then unpinned, and ↵ opens it', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const { pins } = pinsOver(options);
    const fake = fakeDeps(options, pins);
    const ids = () =>
      listActions({ itemId: KEY_REPEAT }, fake.deps).map(({ id }) => id);
    assert.ok(ids().includes('pin'));
    assert.ok(!ids().includes('unpin'));
    const pinned = await runItem(
      { itemId: KEY_REPEAT, action: 'pin', query: '' },
      fake.deps,
    );
    assert.equal(pinned.kind === 'done' && pinned.toast, 'Pinned');
    assert.deepEqual(pins.state().pinned, [KEY_REPEAT]);
    assert.ok(ids().includes('unpin'));
    assert.ok(!ids().includes('pin'));
    // ⌘⇧P sends Pin whatever it is: on what is pinned, it unpins.
    const again = await runItem(
      { itemId: KEY_REPEAT, action: 'pin', query: '' },
      fake.deps,
    );
    assert.equal(again.kind === 'done' && again.toast, 'Unpinned');
    assert.deepEqual(pins.state().pinned, []);
    await runItem({ itemId: NIGHT_SHIFT, action: 'pin', query: '' }, fake.deps);
    await runItem(
      { itemId: NIGHT_SHIFT, action: 'unpin', query: '' },
      fake.deps,
    );
    assert.deepEqual(pins.state().pinned, []);
    // ↵ on the pinned row opens it as from a search, at its spot.
    await runItem({ itemId: NIGHT_SHIFT, action: 'pin', query: '' }, fake.deps);
    const opened = await fake.deps.fx.collect(() =>
      runItem({ itemId: NIGHT_SHIFT, action: 'open', query: '' }, fake.deps),
    );
    assert.deepEqual(
      [...fake.batches.flat(), ...opened.effects].filter(
        (effect) => effect.kind === 'open',
      ),
      [
        {
          kind: 'open',
          url: `x-apple.systempreferences:${DISPLAYS}?nightShiftSection`,
        },
      ],
    );
  });

  test('a pane is pinned the same, and counts towards the limit', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const { pins } = pinsOver(options);
    const fake = fakeDeps(options, pins);
    await runItem(
      { itemId: KEYBOARD_PANE, action: 'pin', query: '' },
      fake.deps,
    );
    await runItem({ itemId: KEY_REPEAT, action: 'pin', query: '' }, fake.deps);
    for (let i = 0; i < MAX_PINS - 2; i += 1) pins.run(`tool:t${i}`, 'pin');
    const over = await runItem(
      { itemId: NIGHT_SHIFT, action: 'pin', query: '' },
      fake.deps,
    );
    assert.match(
      over.kind === 'done' ? (over.toast ?? '') : '',
      /Up to 5 can be pinned/,
    );
    assert.equal(pins.state().pinned.length, MAX_PINS);
    assert.deepEqual(pins.state().pinned.slice(0, 2), [
      KEYBOARD_PANE,
      KEY_REPEAT,
    ]);
  });

  test('hidden, a setting is listed nowhere, and Settings names it', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const { pins } = pinsOver(options);
    const fake = fakeDeps(options, pins);
    await runItem({ itemId: KEY_REPEAT, action: 'pin', query: '' }, fake.deps);
    await runItem(
      { itemId: KEY_REPEAT, action: 'hide-item', query: '' },
      fake.deps,
    );
    assert.deepEqual(pins.state(), { pinned: [], hidden: [KEY_REPEAT] });
    assert.deepEqual(pins.rows(), [
      { id: KEY_REPEAT, title: 'Key repeat rate', what: 'hidden' },
    ]);
    const found = options.search('key repeat', {
      frecency: {},
      affinity: {},
      now: 0,
    });
    const sections = arrangePins(
      [{ heading: 'System Settings', items: found }],
      pins.state(),
      found,
      false,
    );
    assert.ok(
      sections.every(({ items }) => items.every(({ id }) => id !== KEY_REPEAT)),
    );
  });
});

describe('the Pinned section', () => {
  test('a pinned option shows with its title and pane, once', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const rows = options.pinned([KEY_REPEAT, 'tool:compress-video']);
    assert.deepEqual(
      rows.map(({ id, title, subtitle, source }) => ({
        id,
        title,
        subtitle,
        source,
      })),
      [
        {
          id: KEY_REPEAT,
          title: 'Key repeat rate',
          subtitle: 'Keyboard',
          source: 'setting',
        },
      ],
    );
    assert.equal(rows[0]?.icon?.type, 'cached');
    const sections = emptyLauncher(
      [KEY_REPEAT, KEYBOARD_PANE],
      [],
      rows,
      options.panes(),
    );
    assert.deepEqual(
      pinnedRows(sections).map(({ id, title }) => [id, title]),
      [
        [KEY_REPEAT, 'Key repeat rate'],
        [KEYBOARD_PANE, 'Keyboard'],
      ],
    );
    // Not listed again below.
    const ids = sections.flatMap(({ items }) => items.map(({ id }) => id));
    assert.equal(ids.filter((id) => id === KEY_REPEAT).length, 1);
    assert.equal(ids.filter((id) => id === KEYBOARD_PANE).length, 1);
  });

  test('a pinned setting that is hidden isn’t shown', async () => {
    const { options, turn } = provider();
    options.start();
    await turn();
    const sections = emptyLauncher(
      [KEY_REPEAT],
      [KEY_REPEAT],
      options.pinned([KEY_REPEAT]),
    );
    assert.deepEqual(pinnedRows(sections), []);
  });

  test('while the options are read at start, the pin waits', async () => {
    const { options, turn } = provider();
    options.start();
    // Nothing read yet: nothing to list, and nothing let go of.
    assert.deepEqual(options.pinned([KEY_REPEAT]), []);
    const { pins } = pinsOver(options);
    pins.run(KEY_REPEAT, 'pin');
    pins.prune((id) => options.find(id) !== undefined);
    assert.deepEqual(pins.state().pinned, [KEY_REPEAT]);
    assert.deepEqual(
      pinnedRows(emptyLauncher(pins.state().pinned, [], [])),
      [],
    );
    await turn();
    assert.deepEqual(
      pinnedRows(
        emptyLauncher(pins.state().pinned, [], options.pinned([KEY_REPEAT])),
      ).map(({ id }) => id),
      [KEY_REPEAT],
    );
  });

  test('rebuilt for another reader, still pinned and listed', async () => {
    const first = provider();
    first.options.start();
    await first.turn();
    const file = path.join(dir, 'userData', 'launcher.json');
    pinsOver(first.options, file).pins.run(KEY_REPEAT, 'pin');
    // The cache made by an earlier reader: it isn't held, and the options
    // are read again from the Mac's files.
    const written = JSON.parse(readFileSync(cache, 'utf8')) as {
      reader: number;
    };
    write(cache, { ...written, reader: written.reader - 1 });
    const second = provider();
    second.options.start();
    await second.options.idle();
    assert.deepEqual(second.options.pinned([KEY_REPEAT]), []);
    const { pins } = pinsOver(second.options, file);
    pins.prune((id) => second.options.find(id) !== undefined);
    assert.deepEqual(pins.state().pinned, [KEY_REPEAT]);
    await second.turn();
    assert.deepEqual(
      second.options.pinned(pins.state().pinned).map(({ id }) => id),
      [KEY_REPEAT],
    );
  });

  test('away after a macOS update: not listed, still kept, back when it returns', async () => {
    const { options, turn, build } = provider();
    options.start();
    await turn();
    const file = path.join(dir, 'userData', 'launcher.json');
    const { pins } = pinsOver(options, file);
    pins.run(KEY_REPEAT, 'pin');
    pins.run(NIGHT_SHIFT, 'hide-item');

    // An update takes Key repeat rate and the whole Displays pane away.
    keyboard(false);
    rmSync(path.join(root, 'Displays.appex'), { recursive: true });
    build.now = '26B100';
    const later = provider();
    later.build.now = '26B100';
    later.options.start();
    await later.turn();
    assert.equal(later.options.find(KEY_REPEAT), undefined);
    assert.deepEqual(later.options.pinned([KEY_REPEAT]), []);
    const away = pinsOver(later.options, file).pins;
    away.prune((id) => later.options.find(id) !== undefined);
    assert.deepEqual(away.state(), {
      pinned: [KEY_REPEAT],
      hidden: [NIGHT_SHIFT],
    });
    assert.deepEqual(
      pinnedRows(emptyLauncher(away.state().pinned, [], [])),
      [],
    );
    // Settings › Launcher still names what is kept, from its id.
    assert.deepEqual(
      away.rows().map(({ title, what }) => [title, what]),
      [
        ['Key repeat rate (not found)', 'pin'],
        ['Night shift section (not found)', 'hidden'],
      ],
    );

    // The next update brings them back.
    keyboard(true);
    extension('Displays.appex', DISPLAYS, 'Displays', {
      terms: {
        'en.lproj/Displays.searchTerms': {
          nightShiftSection: {
            localizableStrings: [{ title: 'Night Shift' }],
          },
        },
      },
    });
    const back = provider();
    back.build.now = '26C200';
    back.options.start();
    await back.turn();
    assert.deepEqual(
      pinnedRows(
        emptyLauncher(
          away.state().pinned,
          away.state().hidden,
          back.options.pinned(away.state().pinned),
        ),
      ).map(({ id }) => id),
      [KEY_REPEAT],
    );
    // Hidden it stays.
    assert.equal(away.isOff(NIGHT_SHIFT), true);
  });

  test('anything else that is gone is still let go of', async () => {
    const { options } = provider();
    const { pins } = pinsOver(options);
    pins.run('tool:gone', 'pin');
    pins.run(KEY_REPEAT, 'pin');
    pins.prune((id) => (id === 'tool:gone' ? false : undefined));
    assert.deepEqual(pins.state().pinned, [KEY_REPEAT]);
  });
});

/** The launcher's deps for acting on settings, with the Pins and the
 *  provider given, and everything else empty. */
function fakeDeps(options: SettingsOptions, pins: Pins) {
  const batches: Effect[][] = [];
  const fx = new Effects(async (list) => {
    batches.push([...list]);
    return true;
  });
  const none = { has: () => false, lookup: () => null };
  const deps = {
    fx,
    pins,
    settingOptions: options,
    catalog: {
      ids: new Set<string>(),
      names: new Map(),
      launches: () => new Map(),
    },
    store: {
      recordUse: () => {},
      forget: () => {},
      calcEntry: () => undefined,
      getSettings: () => ({ useFinderSelection: false }),
    },
    apps: {
      has: () => false,
      lookup: () => undefined,
      find: () => undefined,
      admit: () => {},
    },
    files: { has: () => false, lookup: () => undefined },
    outputs: { has: () => false, lookup: () => undefined },
    copiedLink: { lookup: () => null },
    finder: { lookup: () => null },
    held: { ...none, state: () => null, paths: () => [] },
    quickRuns: { offers: () => false, can: () => false },
    system: { refused: () => false },
    timers: { has: () => false },
    clipboard: { has: () => false },
    snippets: { has: () => false },
    scripts: { has: () => false, admit: () => {}, titleOf: () => null },
    quicklinks: { get: () => undefined },
    bindings: { hotkeyMode: () => 'open' },
  } as unknown as ActionDeps;
  return { deps, batches };
}
