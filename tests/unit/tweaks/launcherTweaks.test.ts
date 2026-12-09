// SPDX-License-Identifier: GPL-3.0-or-later
// The switches from before Tweaks, as tweaks: each reads and changes the
// launcher's own setting, through the launcher's own check of a change, so
// the launcher stays their one owner. The launcher's settings are a real
// store; what changing one runs is the launcher's, tested with it.
import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';

import type { DisplayPlace } from '../../../shared/launcher/displays';
import type { LauncherSettings } from '../../../shared/launcher/types';
import {
  HOLD_TO_QUIT,
  COMBO_KEY,
  CHARACTER_NAMES,
  CLICK_CHATTER_FILTER,
  DOCK_CLICK_HIDES,
  EDGE_SNAP,
  FILL_SCREEN_GREEN_BUTTON,
  FINDER_KEYS,
  KEY_CHATTER_FILTER,
  PLAY_KEY_GUARD,
  SPLIT_SCROLL,
  SCROLL_SHAPING,
  BUTTON_MAPPER,
  TWEAK_SPECS,
  WINDOW_CYCLER,
  TYPED_EXPANSIONS,
} from '../../../shared/tweaks/catalog';
import { checkPatch } from '../../../src/launcher';
import { LauncherStore } from '../../../src/launcher/store';
import { type FeatureTweak, Tweaks } from '../../../src/tweaks';
import { launcherTweaks } from '../../../src/tweaks/launcher';

const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'launcher-tweaks-')));
after(() => rmSync(root, { recursive: true, force: true }));
let files = 0;

/** The tweaks the launcher keeps: all but those the core runs itself
 *  and those Tweaks itself keeps, as Typed Expansions. */
const CORE_RUNS = [
  PLAY_KEY_GUARD,
  SPLIT_SCROLL,
  SCROLL_SHAPING,
  BUTTON_MAPPER,
  HOLD_TO_QUIT,
  COMBO_KEY,
  KEY_CHATTER_FILTER,
  CLICK_CHATTER_FILTER,
  WINDOW_CYCLER,
  CHARACTER_NAMES,
  FILL_SCREEN_GREEN_BUTTON,
  FINDER_KEYS,
  DOCK_CLICK_HIDES,
  EDGE_SNAP,
];
const LAUNCHER_SPECS = TWEAK_SPECS.filter(
  (one) => !CORE_RUNS.includes(one) && one.id !== TYPED_EXPANSIONS.id,
);

const place = (id: number, x: number): DisplayPlace => ({
  id: `0000000${id}-0000-0000-0000-000000000000`,
  x,
  y: 0,
  width: 100,
  height: 100,
});

function setUp() {
  const store = new LauncherStore(path.join(root, `${(files += 1)}.json`));
  const patches: unknown[] = [];
  /** What the launcher refuses next, as it would a Mac that can't. */
  let refuse: string | null = null;
  /** How many displays there are to save. */
  let connected = 2;
  const settings = {
    get: () => store.getSettings(),
    set: async (raw: unknown) => {
      if (refuse) throw new Error(refuse);
      const patch = checkPatch(raw);
      patches.push(raw);
      const { clipboardHistory, ...rest } = patch;
      if (clipboardHistory) {
        store.setSettings({
          clipboardHistory: {
            ...store.getSettings().clipboardHistory,
            ...clipboardHistory,
          },
        });
      }
      store.setSettings(rest as Partial<LauncherSettings>);
      return {} as never;
    },
  };
  const displays = {
    save: () => {
      if (connected < 2) {
        return {
          kind: 'done',
          hide: false,
          toast: 'Only one display is connected',
        } as const;
      }
      store.saveDisplays([place(1, 0), place(2, 100)]);
      return {
        kind: 'done',
        hide: false,
        toast: 'Display arrangement saved',
      } as const;
    },
    forget: () => {
      store.saveDisplays([]);
      return {
        kind: 'done',
        hide: false,
        toast: 'Display arrangement forgotten',
      } as const;
    },
  };
  const modules = launcherTweaks({
    settings: settings as never,
    store,
    displays: displays as never,
  });
  const byId = (id: string): FeatureTweak => {
    const found = modules.find((one) => one.spec.id === id);
    assert.ok(found, id);
    return found;
  };
  return {
    store,
    patches,
    modules,
    byId,
    refuse: (why: string | null) => {
      refuse = why;
    },
    connect: (count: number) => {
      connected = count;
    },
  };
}

describe('the launcher’s switches as tweaks', () => {
  test('are every tweak the core doesn’t run itself, each once, all off to start', () => {
    const { modules } = setUp();
    assert.deepEqual(
      modules.map((one) => one.spec.id),
      LAUNCHER_SPECS.map((one) => one.id),
    );
    for (const one of modules)
      assert.equal(one.kept.read().on, false, one.spec.id);
  });

  test('each turns its own setting on and off', async () => {
    const { byId, store } = setUp();
    const cases: [string, () => boolean][] = [
      ['tidy-links', () => store.getSettings().clipboardHistory.tidyLinks],
      ['bluetooth-asleep', () => store.getSettings().bluetoothOffAsleep],
      [
        'close-last-window-quits',
        () => store.getSettings().closeLastWindowQuits,
      ],
      ['disk-image-installer', () => store.getSettings().installFromDiskImages],
    ];
    for (const [id, read] of cases) {
      const tweak = byId(id);
      await tweak.kept.write(true, {});
      assert.equal(read(), true, id);
      assert.equal(tweak.kept.read().on, true, id);
      await tweak.kept.write(false, {});
      assert.equal(read(), false, id);
      assert.equal(tweak.kept.read().on, false, id);
    }
  });

  test('a change the launcher refuses is refused, with nothing changed', async () => {
    const { byId, store, refuse } = setUp();
    refuse('This Mac can’t switch Bluetooth');
    await assert.rejects(
      async () => byId('bluetooth-asleep').kept.write(true, {}),
      /can’t switch/,
    );
    assert.equal(store.getSettings().bluetoothOffAsleep, false);
  });

  test('emptying the clipboard is on while there is a time or emptying on lock', async () => {
    const { byId, store } = setUp();
    const expiry = byId('clipboard-expiry');
    await expiry.kept.write(true, { after: '15', onLock: false });
    assert.equal(store.getSettings().clipboardHistory.clearAfterMinutes, 15);
    assert.deepEqual(expiry.kept.read(), {
      on: true,
      options: { after: '15', onLock: false },
    });
    await expiry.kept.write(true, { after: '0', onLock: true });
    assert.deepEqual(expiry.kept.read(), {
      on: true,
      options: { after: '0', onLock: true },
    });
    // Neither would be on with nothing to do: refused.
    await assert.rejects(
      async () => expiry.kept.write(true, { after: '0', onLock: false }),
      /Choose when/,
    );
    await assert.rejects(async () =>
      expiry.kept.write(true, { after: '7', onLock: false }),
    );
    // Off is both back to never; the rest of clipboard history is untouched.
    const before = store.getSettings().clipboardHistory;
    await expiry.kept.write(false, { after: '15', onLock: true });
    const now = store.getSettings().clipboardHistory;
    assert.deepEqual([now.clearAfterMinutes, now.clearOnLock], [0, false]);
    assert.deepEqual(
      { ...now, clearAfterMinutes: 0, clearOnLock: false },
      {
        ...before,
        clearAfterMinutes: 0,
        clearOnLock: false,
      },
    );
    assert.deepEqual(expiry.kept.read(), { on: false, options: {} });
  });

  test('the display keeper is on while an arrangement is saved', async () => {
    const { byId, store, connect } = setUp();
    const keeper = byId('display-layout-keeper');
    connect(1);
    await assert.rejects(
      async () => keeper.kept.write(true, {}),
      /Only one display/,
    );
    assert.equal(keeper.kept.read().on, false);
    connect(2);
    await keeper.kept.write(true, {});
    assert.equal(keeper.kept.read().on, true);
    // On already, the arrangement saved stays as it was.
    const saved = store.displays();
    store.saveDisplays([place(1, 0), place(2, -100)]);
    await keeper.kept.write(true, {});
    assert.notDeepEqual(store.displays(), saved);
    // Off, nothing is kept.
    await keeper.kept.write(false, {});
    assert.deepEqual(store.displays(), []);
    assert.equal(keeper.kept.read().on, false);
  });

  test('through Tweaks, settings are checked before the launcher sees them', async () => {
    const { modules, patches } = setUp();
    const tweaks = new Tweaks({
      file: path.join(root, `tweaks-${(files += 1)}.json`),
      need: () => 'granted',
      macos: () => '15.0',
      log: () => {},
    });
    for (const one of modules) tweaks.add(one);
    await tweaks.start();
    await assert.rejects(
      tweaks.set({ id: 'clipboard-expiry', on: true, options: { after: '2' } }),
    );
    assert.deepEqual(patches, []);
    const row = await tweaks.set({
      id: 'clipboard-expiry',
      on: true,
      options: { after: '60' },
    });
    assert.deepEqual(
      [row.on, row.values],
      [true, { after: '60', onLock: false }],
    );
    const list = await tweaks.list();
    assert.equal(list.length, LAUNCHER_SPECS.length);
  });
});
