// SPDX-License-Identifier: GPL-3.0-or-later
// System Settings' options in the main search: found by their words from
// what is held in memory, listed in a section of their own after the
// results, and opened at their spot, with System Settings asked to quit
// first if it runs. The options are written by hand here, in the shape the
// provider reads them into.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { checkItemId } from '../../../shared/launcher/commands';
import type { RunningApp } from '../../../shared/launcher/appActions';
import type { Effect } from '../../../shared/launcher/effects';
import {
  normalize,
  rank,
  type RankContext,
  rankScored,
  titleHolds,
} from '../../../shared/launcher/rank';
import {
  optionItem,
  parseIndex,
  SETTINGS_READER_VERSION,
  type SettingOption,
} from '../../../shared/launcher/settingsOptions';
import {
  findOptions,
  optionEntries,
  SETTING_RESULTS,
  settleSettingRows,
} from '../../../shared/launcher/settingsSearch';
import { settingItems } from '../../../shared/launcher/settingsPanes';
import type { LauncherItem } from '../../../shared/launcher/types';
import {
  type ActionDeps,
  deepLinkItem,
  nameOfItem,
  runHotkey,
  runItem,
} from '../../../src/launcher/actions';
import { Effects } from '../../../src/launcher/effects';
import { AppControl } from '../../../src/launcher/features/appControl';
import {
  NO_CONTEXT,
  type OrderedInput,
  orderedAnswer,
} from '../../../src/launcher/ordered';

const ACCESSIBILITY = 'com.apple.Accessibility-Settings.extension';
const DESKTOP = 'com.apple.Desktop-Settings.extension';
const MENU_BAR = 'com.apple.ControlCenter-Settings.extension';
const DISPLAYS = 'com.apple.Displays-Settings.extension';
const TRACKPAD = 'com.apple.Trackpad-Settings.extension';

const option = (
  paneId: string,
  pane: string,
  title: string,
  more: Partial<SettingOption> = {},
): SettingOption => ({
  id: `setting:${paneId}/${title.replace(/\W/g, '_')}`,
  paneId,
  pane,
  title,
  strong: true,
  ...more,
});

const NIGHT_SHIFT = option(DISPLAYS, 'Displays', 'Night Shift', {
  id: `setting:${DISPLAYS}?nightShiftSection`,
  anchor: 'nightShiftSection',
  keywords: ['blue light'],
});
const BACKGROUND = option(MENU_BAR, 'Menu Bar', 'Show menu bar background');
const NATURAL = option(TRACKPAD, 'Trackpad', 'Natural scrolling', {
  strong: false,
});

// A label picked by the loose rule, and a search term that has its words
// in its index, as macOS 27 gives them.
const HOT_CORNERS = option(DESKTOP, 'Desktop & Dock', 'Hot Corners', {
  id: `setting:${DESKTOP}/HOT_CORNERS`,
  anchor: 'HotCorners',
  strong: false,
});
const DWELL_CORNERS = option(ACCESSIBILITY, 'Accessibility', 'Dwell Corners', {
  id: `setting:${ACCESSIBILITY}?DwellCorners`,
  anchor: 'DwellCorners',
  keywords: ['hot corners', 'dwell'],
});

const OPTIONS: SettingOption[] = [
  NIGHT_SHIFT,
  HOT_CORNERS,
  DWELL_CORNERS,
  BACKGROUND,
  NATURAL,
  option(MENU_BAR, 'Menu Bar', 'Automatically hide and show the menu bar'),
  option(MENU_BAR, 'Menu Bar', 'Recent documents', { keywords: ['history'] }),
  option(TRACKPAD, 'Trackpad', 'Tap to click'),
  option(TRACKPAD, 'Trackpad', 'Tracking speed', { strong: false }),
  option(TRACKPAD, 'Trackpad', 'Scroll direction', { strong: false }),
  // The pane's own row again, which the apps' list has already.
  option(TRACKPAD, 'Trackpad', 'Trackpad'),
];

const LEARNT: RankContext = { frecency: {}, affinity: {}, now: 1_000_000 };

const titles = (items: readonly LauncherItem[]) =>
  items.map(({ title }) => title);

describe('finding options', () => {
  const entries = optionEntries(OPTIONS);

  test('menubar background finds its option first', () => {
    assert.equal(
      findOptions('menubar background', entries, LEARNT)[0]?.title,
      'Show menu bar background',
    );
  });

  test('a query that names an option shows it, with its pane under it', () => {
    const [night] = findOptions('night shift', entries, LEARNT);
    assert.equal(night?.id, NIGHT_SHIFT.id);
    assert.equal(night?.subtitle, 'Displays');
    assert.equal(findOptions('blue light', entries, LEARNT)[0]?.id, night?.id);
    assert.deepEqual(findOptions('zzqx', entries, LEARNT), []);
    assert.deepEqual(findOptions('  ', entries, LEARNT), []);
  });

  test('one picked by the loose rule comes after one that isn’t', () => {
    const found = titles(findOptions('t', entries, LEARNT, 10));
    assert.ok(
      found.indexOf('Tap to click') < found.indexOf('Tracking speed'),
      found.join(', '),
    );
  });

  test('one whose title holds what is typed comes above those found by their words', () => {
    assert.deepEqual(titles(findOptions('hot corners', entries, LEARNT)), [
      'Hot Corners',
      'Dwell Corners',
    ]);
    // Even where the other is used, and for every limit.
    const used: RankContext = {
      ...LEARNT,
      frecency: { [DWELL_CORNERS.id]: [50, LEARNT.now] },
    };
    assert.deepEqual(titles(findOptions('hot corners', entries, used)), [
      'Hot Corners',
      'Dwell Corners',
    ]);
    assert.deepEqual(titles(findOptions('hot corners', entries, used, 1)), [
      'Hot Corners',
    ]);
    // An alias typed whole still wins.
    const named: RankContext = {
      ...LEARNT,
      aliases: { [DWELL_CORNERS.id]: 'hot corners' },
    };
    assert.equal(
      findOptions('hot corners', entries, named)[0]?.id,
      DWELL_CORNERS.id,
    );
  });

  test('a pane’s own name is left to its row with the apps', () => {
    assert.deepEqual(titles(findOptions('trackpad', entries, LEARNT)), []);
  });

  test('matched by the prefix rules, not loosely', () => {
    assert.deepEqual(findOptions('nght shft', entries, LEARNT), []);
  });

  test('raised by use, and first for its alias typed whole', () => {
    assert.equal(
      findOptions('scroll', entries, LEARNT)[0]?.title,
      'Scroll direction',
    );
    const used: RankContext = {
      ...LEARNT,
      frecency: { [NATURAL.id]: [50, LEARNT.now] },
    };
    assert.equal(findOptions('scroll', entries, used)[0]?.id, NATURAL.id);
    const named: RankContext = { ...LEARNT, aliases: { [NATURAL.id]: 'ns' } };
    assert.equal(findOptions('ns', entries, named)[0]?.id, NATURAL.id);
  });

  test('gives what ranking every option in full would', () => {
    // Many, with ties, use and an alias: the quick look and the cut to
    // the best few must never change the answer.
    const words = ['show', 'menu', 'bar', 'night', 'sound', 'tap', 'scroll'];
    const many = Array.from({ length: 600 }, (_, at) =>
      option(
        `com.apple.p${at % 7}`,
        `Pane ${at % 7}`,
        `${words[at % 7]} ${words[(at * 3) % 7]} ${at % 11}`,
        {
          id: `setting:com.apple.p${at % 7}/k${at}`,
          strong: at % 3 !== 0,
          keywords: at % 4 === 0 ? [`${words[(at * 5) % 7]} more`] : undefined,
        },
      ),
    );
    const context: RankContext & { aliases: Record<string, string> } = {
      now: LEARNT.now,
      frecency: {
        'setting:com.apple.p3/k10': [9, LEARNT.now],
        'setting:com.apple.p1/k500': [2, LEARNT.now],
      },
      affinity: { s: { 'setting:com.apple.p2/k44': [3, 0] } },
      aliases: { 'setting:com.apple.p5/k5': 'zz' },
    };
    const index = optionEntries(many);
    const full = (query: string) =>
      rankScored(
        query,
        many.map(optionItem),
        { ...context, strictness: 'strict' },
        many.length,
      )
        .map(({ item, score }) => ({
          item,
          score:
            many.find(({ id }) => id === item.id)?.strong ||
            context.aliases[item.id] === query
              ? score
              : score * 0.8,
          tier:
            context.aliases[item.id] === query
              ? -1
              : titleHolds(normalize(query), normalize(item.title))
                ? 0
                : 1,
        }))
        .sort(
          (a, b) =>
            a.tier - b.tier ||
            b.score - a.score ||
            a.item.title.localeCompare(b.item.title),
        )
        .map(({ item }) => item.id);
    for (const query of [
      's',
      'sh',
      'menu bar',
      'menubar',
      'mb',
      'zz',
      '7',
      'more',
      'sound more',
    ]) {
      for (const limit of [1, 5, 40]) {
        assert.deepEqual(
          findOptions(query, index, context, limit).map(({ id }) => id),
          full(query).slice(0, limit),
          `${query}, ${limit}`,
        );
      }
    }
  });
});

/** The answer for what is typed, with the service's answer given. */
function answer(
  query: string,
  main: OrderedInput['main'],
  aliases: Record<string, string> = {},
) {
  return orderedAnswer({
    query,
    now: LEARNT.now,
    state: {
      enabledExternal: [],
      ready: [],
      cantRun: {},
      frecency: {},
      affinity: {},
      aliases,
      quicklinks: [],
      locale: 'en-GB',
      numbers: { decimal: '.', group: ',', locale: 'en-GB' },
      clipboardHistory: false,
      pins: { pinned: [], hidden: [] },
      returnOnFile: 'open',
      hints: [],
    },
    tools: [],
    main,
    files: { items: [], done: true },
    shown: NO_CONTEXT,
  });
}

describe('the System Settings section', () => {
  const entries = optionEntries(OPTIONS);
  const settings = (query: string) => findOptions(query, entries, LEARNT);

  test('comes after the results and before what was typed can be used with', () => {
    const found = answer('night', { items: [], settings: settings('night') });
    assert.equal(found.done, true);
    const headings = found.sections.map(({ heading }) => heading);
    assert.deepEqual(headings.slice(-2), [
      'System Settings',
      'Use “night” with…',
    ]);
    // Displays has "night shift" among its words: it follows the option
    // whose title starts with what is typed.
    assert.deepEqual(titles(found.sections.at(-2)?.items ?? []), [
      'Night Shift',
      'Displays',
    ]);
    assert.ok(found.footers[NIGHT_SHIFT.id]);

    const withApps = answer('displays', {
      items: [],
      settings: [optionItem(NIGHT_SHIFT)],
    });
    assert.deepEqual(
      withApps.sections.map(({ heading }) => heading),
      ['Results', 'System Settings', 'Use “displays” with…'],
    );
  });

  test('an option whose title holds what is typed comes above a pane found by its words', () => {
    // Displays has "night shift" among its words; the option is titled so.
    const found = answer('night shift', {
      items: [],
      settings: settings('night shift'),
    });
    const rows = found.sections.flatMap(({ items }) => items);
    const night = rows.findIndex(({ id }) => id === NIGHT_SHIFT.id);
    const displays = rows.findIndex(({ id }) => id === `setting:${DISPLAYS}`);
    assert.ok(night >= 0 && displays > night, titles(rows).join(', '));
    assert.deepEqual(
      titles(
        found.sections.find(({ heading }) => heading === 'System Settings')
          ?.items ?? [],
      ),
      ['Night Shift', 'Displays'],
    );
    assert.ok(found.footers[`setting:${DISPLAYS}`]);
  });

  test('a pane found by its words stays in the results where no option’s title holds what is typed', () => {
    const found = answer('monitor', { items: [], settings: [] });
    assert.equal(found.sections[0].heading, 'Results');
    assert.ok(
      found.sections[0].items.some(({ id }) => id === `setting:${DISPLAYS}`),
    );
    // Nor is it moved below an option found only by its words.
    const { results, options } = settleSettingRows(
      'night shift',
      settingItems.filter(({ id }) => id === `setting:${DISPLAYS}`),
      [optionItem({ ...NIGHT_SHIFT, title: 'Colour temperature' })],
    );
    assert.deepEqual(titles(results), ['Displays']);
    assert.deepEqual(titles(options), ['Colour temperature']);
  });

  test('a pane whose title holds what is typed stays above the options', () => {
    const found = answer('displays', {
      items: [],
      settings: [optionItem(NIGHT_SHIFT)],
    });
    assert.equal(found.sections[0].items[0]?.id, `setting:${DISPLAYS}`);
  });

  test('a pane whose alias is typed whole is never moved', () => {
    const { results, options } = settleSettingRows(
      'night shift',
      settingItems.filter(({ id }) => id === `setting:${DISPLAYS}`),
      [optionItem(NIGHT_SHIFT)],
      `setting:${DISPLAYS}`,
    );
    assert.deepEqual(titles(results), ['Displays']);
    assert.deepEqual(titles(options), ['Night Shift']);
  });

  test('lists five at most', () => {
    const many = Array.from({ length: 9 }, (_, at) =>
      optionItem(option(MENU_BAR, 'Menu Bar', `Show thing ${at}`)),
    );
    const found = answer('show', { items: [], settings: many });
    const section = found.sections.find(
      ({ heading }) => heading === 'System Settings',
    );
    assert.equal(section?.items.length, SETTING_RESULTS);
  });

  test('not with nothing typed, nor in a scope', () => {
    const rows = [optionItem(NIGHT_SHIFT)];
    for (const query of ['', 'a night', 'f night', 'o night']) {
      const found = answer(query, { items: [], settings: rows });
      assert.ok(
        found.sections.every(({ heading }) => heading !== 'System Settings'),
        query,
      );
    }
  });

  test('an option’s alias typed whole puts it first, and not twice', () => {
    const found = answer(
      'ns',
      { items: [], settings: [optionItem(NIGHT_SHIFT)] },
      { [NIGHT_SHIFT.id]: 'ns' },
    );
    assert.equal(found.sections[0].heading, 'Results');
    assert.equal(found.sections[0].items[0].id, NIGHT_SHIFT.id);
    assert.ok(
      found.sections.every(({ heading }) => heading !== 'System Settings'),
    );
    assert.equal(found.aliases[NIGHT_SHIFT.id], 'ns');
  });

  test('the main search keeps within its time with thousands of options', () => {
    const words = ['show', 'menu', 'bar', 'night', 'sound', 'tap', 'scroll'];
    const many = Array.from({ length: 5000 }, (_, at) =>
      option(
        `com.apple.p${at % 40}`,
        `Pane ${at % 40}`,
        `${words[at % 7]} ${at}`,
        {
          id: `setting:com.apple.p${at % 40}/k${at}`,
          strong: at % 2 === 0,
          keywords: ['more words', words[(at * 3) % 7]],
        },
      ),
    );
    const index = optionEntries(many);
    // The best of several tries, as the whole suite runs at once.
    let best = Infinity;
    for (let tries = 0; tries < 7; tries += 1) {
      const started = performance.now();
      for (const query of ['s', 'sh', 'show', 'menubar', 'zzqx']) {
        answer(query, {
          items: [],
          settings: findOptions(query, index, LEARNT),
        });
      }
      best = Math.min(best, (performance.now() - started) / 5);
    }
    assert.ok(best < 25, `${best.toFixed(1)} ms a search`);
  });
});

/** A clock that moves only as it is waited on. */
function fakeClock() {
  let now = 0;
  const waits: number[] = [];
  return {
    waits,
    clock: {
      now: () => now,
      wait: async (ms: number) => {
        waits.push(ms);
        now += ms;
      },
    },
  };
}

/** The launcher's deps, with what opening a setting uses: the options held,
 *  and System Settings running as `running` says. */
function fakeDeps(
  running: () => RunningApp[] = () => [],
  overrides: Partial<ActionDeps> = {},
) {
  const used: string[] = [];
  const quits: { pid: number }[] = [];
  const batches: Effect[][] = [];
  const fx = new Effects(async (list) => {
    batches.push([...list]);
    return true;
  });
  const held = new Map(OPTIONS.map((one) => [one.id, one]));
  const none = { has: () => false, lookup: () => null };
  const deps = {
    fx,
    catalog: {
      ids: new Set<string>(),
      names: new Map(),
      launches: () => new Map(),
    },
    store: {
      recordUse: (itemId: string) => used.push(itemId),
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
    quickRuns: { offers: () => false },
    system: { refused: () => false },
    timers: { has: () => false },
    clipboard: { has: () => false },
    snippets: { has: () => false },
    scripts: { has: () => false, admit: () => {}, titleOf: () => null },
    quicklinks: { get: () => undefined },
    bindings: { hotkeyMode: () => 'open' },
    settingOptions: { find: (id: string) => held.get(id) },
    appControl: new AppControl({
      native: () => ({ runningApps: running }),
      fx,
    }),
    quitApp: (pid: number) => {
      quits.push({ pid });
      return true;
    },
    ...overrides,
  } as unknown as ActionDeps;
  return { deps, used, quits, batches };
}

const SETTINGS_APP = (pid: number): RunningApp => ({
  pid,
  bundleId: 'com.apple.systempreferences',
  path: '/System/Applications/System Settings.app',
  hidden: false,
  front: false,
});

async function open(itemId: string, fake = fakeDeps()) {
  const acted = await fake.deps.fx.collect(() =>
    runItem({ itemId, action: 'open', query: 'night' }, fake.deps),
  );
  return {
    ...fake,
    result: acted.value,
    /** What was carried out during the call, then what came back. */
    all: [...fake.batches.flat(), ...acted.effects],
  };
}

const hide: Effect = { kind: 'hide' };

describe('the panes listed by hand', () => {
  test('firewall finds Network, where the Firewall is', () => {
    const found = rank('firewall', settingItems);
    assert.equal(found[0]?.id, 'setting:com.apple.Network-Settings.extension');
    assert.ok(found.every(({ title }) => title !== 'Privacy & Security'));
  });

  test('screen saver finds Wallpaper, where the screen saver is set', () => {
    const found = rank('screen saver', settingItems);
    assert.equal(
      found[0]?.id,
      'setting:com.apple.Wallpaper-Settings.extension',
    );
    assert.ok(found.every(({ title }) => title !== 'Screen Saver'));
  });
});

describe('opening an option', () => {
  test('opens its pane at its spot, and is learnt', async () => {
    const done = await open(NIGHT_SHIFT.id);
    assert.deepEqual(done.all, [
      hide,
      {
        kind: 'open',
        url: `x-apple.systempreferences:${DISPLAYS}?nightShiftSection`,
      },
    ]);
    assert.deepEqual(done.result, { kind: 'done', hide: true });
    assert.deepEqual(done.used, [NIGHT_SHIFT.id]);
    assert.deepEqual(done.quits, []);
  });

  test('opens the pane alone where the option has no spot', async () => {
    const done = await open(BACKGROUND.id);
    assert.deepEqual(done.all.at(-1), {
      kind: 'open',
      url: `x-apple.systempreferences:${MENU_BAR}`,
    });
  });

  test('one not held is refused, whatever its id says', async () => {
    for (const itemId of [
      `setting:${DISPLAYS}?evil`,
      `setting:${DISPLAYS}/x`,
      'setting:com.example.Evil?x',
    ]) {
      const fake = fakeDeps();
      await assert.rejects(
        fake.deps.fx.collect(() =>
          runItem({ itemId, action: 'open', query: '' }, fake.deps),
        ),
        /Unknown item/,
      );
      assert.deepEqual(fake.batches, []);
    }
    // Nor while none are held: before the first read, or without them.
    const empty = fakeDeps(undefined, { settingOptions: undefined });
    await assert.rejects(
      empty.deps.fx.collect(() =>
        runItem(
          { itemId: NIGHT_SHIFT.id, action: 'open', query: '' },
          empty.deps,
        ),
      ),
      /Unknown item/,
    );
  });

  test('System Settings, if it runs, is asked to quit first, and waited for', async () => {
    const { clock, waits } = fakeClock();
    let up = true;
    const fake = fakeDeps(
      () => (up ? [SETTINGS_APP(41), SETTINGS_APP(42)] : []),
      {
        clock,
      },
    );
    // It goes once both copies have been asked.
    const quitApp = fake.deps.quitApp;
    fake.deps.quitApp = (pid) => {
      if (pid === 42) {
        void Promise.resolve().then(() => {
          up = false;
        });
      }
      return quitApp?.(pid) ?? false;
    };
    const done = await open(NIGHT_SHIFT.id, fake);
    assert.deepEqual(done.quits, [{ pid: 41 }, { pid: 42 }]);
    // The panel went before the wait; the link opened after it.
    assert.deepEqual(done.batches, [
      [hide],
      [
        {
          kind: 'open',
          url: `x-apple.systempreferences:${DISPLAYS}?nightShiftSection`,
        },
      ],
    ]);
    assert.ok(waits.length >= 1);
  });

  test('one that won’t quit is waited for 2 s, never forced, then the link opens', async () => {
    const { clock, waits } = fakeClock();
    const fake = fakeDeps(() => [SETTINGS_APP(41)], { clock });
    const done = await open(NIGHT_SHIFT.id, fake);
    assert.deepEqual(done.quits, [{ pid: 41 }]);
    assert.equal(
      waits.reduce((sum, ms) => sum + ms, 0),
      2000,
    );
    assert.equal(done.all.at(-1)?.kind, 'open');
  });

  test('a pane listed by hand is opened the same way', async () => {
    const { clock } = fakeClock();
    const fake = fakeDeps(() => [SETTINGS_APP(7)], { clock });
    const done = await open('setting:com.apple.BluetoothSettings', fake);
    assert.deepEqual(done.quits, [{ pid: 7 }]);
    assert.deepEqual(done.all, [
      hide,
      {
        kind: 'open',
        url: 'x-apple.systempreferences:com.apple.BluetoothSettings',
      },
    ]);
  });

  test('without a way to quit apps, the link opens at once', async () => {
    const fake = fakeDeps(() => [SETTINGS_APP(41)], { quitApp: undefined });
    const done = await open(NIGHT_SHIFT.id, fake);
    assert.deepEqual(done.quits, []);
    assert.equal(done.all.at(-1)?.kind, 'open');
  });

  test('named for its hotkey, run by it, and by a link to it', async () => {
    const fake = fakeDeps();
    assert.equal(nameOfItem(NIGHT_SHIFT.id, fake.deps), 'Night Shift');
    assert.equal(nameOfItem(`setting:${DISPLAYS}?evil`, fake.deps), null);
    const acted = await fake.deps.fx.collect(() =>
      runHotkey(NIGHT_SHIFT.id, fake.deps),
    );
    assert.equal(
      [...fake.batches.flat(), ...acted.effects].at(-1)?.kind,
      'open',
    );
    assert.equal(
      deepLinkItem(
        `offlane://run/${encodeURIComponent(NIGHT_SHIFT.id)}`,
        fake.deps,
      ),
      NIGHT_SHIFT.id,
    );
    assert.equal(
      deepLinkItem(
        `offlane://run/${encodeURIComponent(`setting:${DISPLAYS}?evil`)}`,
        fake.deps,
      ),
      null,
    );
  });
});

describe('an option’s id from a face', () => {
  test('passes only as one main holds', () => {
    const held = new Set([NIGHT_SHIFT.id]);
    assert.deepEqual(checkItemId(NIGHT_SHIFT.id, new Set(), held), {
      kind: 'setting',
      itemId: NIGHT_SHIFT.id,
    });
    assert.equal(
      checkItemId(`setting:${DISPLAYS}?evil`, new Set(), held),
      null,
    );
    assert.equal(checkItemId(NIGHT_SHIFT.id, new Set()), null);
  });
});

describe('the cache’s panes', () => {
  test('only those with a pane’s shape are kept', () => {
    const index = parseIndex({
      reader: SETTINGS_READER_VERSION,
      build: '26A434',
      language: 'en-GB',
      skipped: 0,
      options: [],
      panes: [
        {
          id: DISPLAYS,
          name: 'Displays',
          bundle: '/System/Library/X/Displays.appex',
          mtime: 5,
        },
        { id: 'bad id!', name: 'X', bundle: '/x.appex', mtime: 1 },
        { id: DISPLAYS, name: 'X', bundle: 'relative.appex', mtime: 1 },
        { id: DISPLAYS, name: 'X', bundle: '/a/../b.appex', mtime: 1 },
        { id: DISPLAYS, name: 'X', bundle: '/a/b.app', mtime: 1 },
        { id: DISPLAYS, name: 'X', bundle: '/a/b.appex', mtime: -1 },
        { id: DISPLAYS, bundle: '/a/b.appex', mtime: 1 },
        { id: DISPLAYS, name: ' ', bundle: '/a/b.appex', mtime: 1 },
        { id: DISPLAYS, name: 'Two\nlines', bundle: '/a/b.appex', mtime: 1 },
        'junk',
      ],
    });
    assert.deepEqual(index?.panes, [
      {
        id: DISPLAYS,
        name: 'Displays',
        bundle: '/System/Library/X/Displays.appex',
        mtime: 5,
      },
    ]);
    const old = parseIndex({
      reader: SETTINGS_READER_VERSION,
      build: '26A434',
      language: 'en-GB',
      skipped: 0,
      options: [],
    });
    assert.deepEqual(old?.panes, []);
  });
});
