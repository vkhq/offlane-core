// SPDX-License-Identifier: GPL-3.0-or-later
// Window List: every open window, listed from what the native part reads,
// searched, and switched to, closed, minimised or moved. The native part is
// a fake: no window is ever read or touched, and the clock is the test's
// own.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkItemId,
  checkRunRequest,
  type CheckedRun,
  ITEM_ACTIONS,
} from '../../shared/launcher/commands';
import type {
  ActionId,
  LauncherItem,
  RunDone,
  RunResult,
} from '../../shared/launcher/types';
import type {
  GridSection,
  GridView,
  ListView,
  ViewPatch,
  ViewSection,
} from '../../shared/launcher/views';
import { readDisplays } from '../../shared/windows/layout';
import {
  displayName,
  frameOnDisplay,
  frontWindow,
  type ListedWindow,
  MIN_WINDOW_SIDE,
  orderWindows,
  otherDisplays,
  rankWindows,
  type RawWindow,
  readWindows,
  recentOrder,
  usedNow,
  WINDOW_ALLOW_ACCESSIBILITY_ID,
  WINDOW_ALLOW_SCREEN_ID,
  WINDOW_LIST_BUDGET_MS,
  windowIdOf,
  windowSections,
  windowShotKey,
  windowShotOf,
} from '../../shared/windows/windowList';
import { Permissions } from '../../src/launcher/permissions';
import {
  WindowList,
  type WindowListDeps,
} from '../../src/launcher/features/windowList';
import { Views } from '../../src/launcher/views';
import type { LauncherNative } from '../../src/native/launcher';

// ---- Fixture windows, as the native part lists them

const OWN = { bundleIds: ['app.offlane.desktop'], pids: [4242] };

const raw = (id: number, more: Partial<RawWindow> = {}): RawWindow => ({
  id,
  pid: 500,
  app: 'Safari',
  bundleId: 'com.apple.Safari',
  regular: true,
  layer: 0,
  x: 100,
  y: 100,
  width: 800,
  height: 600,
  alpha: 1,
  onScreen: true,
  title: `Page ${id}`,
  minimised: false,
  hidden: false,
  resizable: true,
  fullScreen: false,
  ...more,
});

/** A Mac's windows: two of Safari, one of Notes, one of Mail minimised and
 *  one of Terminal on another Space, with what is never listed among them. */
const DESK: RawWindow[] = [
  raw(11, { title: 'Docs — Window List' }),
  raw(12, {
    pid: 600,
    app: 'Notes',
    bundleId: 'com.apple.Notes',
    title: 'Shopping',
  }),
  // The menu bar, a menu, and the Dock are on other layers.
  raw(13, { layer: 24, app: 'Window Server', title: 'Menubar' }),
  raw(14, { layer: 101, title: 'A menu' }),
  // Offlane's own panel, by its bundle id and by the core's process.
  raw(15, { pid: 900, app: 'Offlane', bundleId: 'app.offlane.desktop' }),
  raw(16, { pid: 4242, app: 'Offlane', bundleId: '' }),
  // An app with no Dock icon; something tiny; something unseen.
  raw(17, { pid: 700, app: 'Helper', regular: false }),
  raw(18, { width: 20, height: 20 }),
  raw(19, { alpha: 0 }),
  raw(20, { title: 'News' }),
  raw(21, {
    pid: 800,
    app: 'Mail',
    bundleId: 'com.apple.mail',
    onScreen: false,
    minimised: true,
    title: 'Inbox',
  }),
  raw(22, {
    pid: 810,
    app: 'Terminal',
    bundleId: 'com.apple.Terminal',
    onScreen: false,
    title: 'build',
  }),
  // Kept off screen by its app, with no name: not a window that is open.
  raw(23, { onScreen: false, title: '' }),
];

const ids = (windows: readonly { id: number }[]) => windows.map(({ id }) => id);

// ---- Displays: a laptop's, and a larger one to its right

const SCREENS = [
  {
    id: 1,
    frame: { x: 0, y: 0, width: 1440, height: 900 },
    visible: { x: 0, y: 25, width: 1440, height: 875 },
  },
  {
    id: 2,
    frame: { x: 1440, y: 0, width: 1920, height: 1080 },
    visible: { x: 1440, y: 25, width: 1920, height: 1055 },
  },
];

describe('which windows are listed', () => {
  test('those a person can switch to, in the system’s order', () => {
    const windows = readWindows(DESK, OWN);
    assert.deepEqual(ids(windows), [11, 12, 20, 21, 22]);
    const mail = windows.find(({ id }) => id === 21);
    assert.equal(mail?.minimised, true);
    assert.equal(mail?.onScreen, false);
  });

  test('a hidden app’s window is listed, even with no name', () => {
    const windows = readWindows(
      [raw(30, { onScreen: false, hidden: true, title: '' })],
      OWN,
    );
    assert.deepEqual(ids(windows), [30]);
  });

  test('anything misshapen is left out, and each window once', () => {
    const windows = readWindows(
      [
        null,
        'window',
        raw(0),
        raw(-3),
        raw(1.5),
        { ...raw(31), pid: '500' },
        { ...raw(32), width: Number.NaN },
        raw(33),
        raw(33, { title: 'Again' }),
        raw(34, { width: MIN_WINDOW_SIDE - 1 }),
      ],
      OWN,
    );
    assert.deepEqual(ids(windows), [33]);
    assert.deepEqual(readWindows({ not: 'a list' }, OWN), []);
  });

  test('a title is made safe to show, and one without a name has its app’s', () => {
    const [one, two] = readWindows(
      [
        raw(40, { title: 'Line\none\u0000‮  two' }),
        raw(41, { title: 42 as unknown as string }),
      ],
      OWN,
    );
    assert.equal(one.title, 'Line one two');
    assert.equal(two.title, '');
    const rows = windowSections(
      [two],
      '',
      { trusted: true, screen: true },
      () => 'window:1',
      () => undefined,
    );
    assert.equal(rows[0].items[0].title, 'Safari');
  });
});

describe('the order of use', () => {
  test('the windows on screen now were used last, front to back', () => {
    assert.deepEqual(recentOrder([5, 6, 7], [7, 8]), [7, 8, 5, 6]);
    assert.deepEqual(recentOrder([], [3, 3, 4]), [3, 4]);
  });

  test('a window switched to from the list is first', () => {
    assert.deepEqual(usedNow([1, 2, 3], 3), [3, 1, 2]);
    assert.deepEqual(usedNow([1, 2], 9), [9, 1, 2]);
  });

  test('by last use, then the rest as the system lists them; the window in front second', () => {
    const windows = readWindows(DESK, OWN);
    const front = frontWindow(windows);
    assert.equal(front, 11);
    // Terminal (22) was used before Notes (12); Safari's are in front.
    const order = orderWindows(windows, [11, 22, 12], front);
    assert.deepEqual(ids(order), [22, 11, 12, 20, 21]);
    // Nothing in front: nothing is moved.
    assert.deepEqual(
      ids(orderWindows(windows, [], null)),
      [11, 12, 20, 21, 22],
    );
    // One window alone stays first.
    assert.deepEqual(ids(orderWindows(windows.slice(0, 1), [11], 11)), [11]);
  });
});

describe('finding a window', () => {
  const windows = readWindows(DESK, OWN);

  test('by its title, or its app’s name', () => {
    assert.deepEqual(ids(rankWindows(windows, 'shop')), [12]);
    assert.deepEqual(ids(rankWindows(windows, 'notes')), [12]);
    assert.deepEqual(ids(rankWindows(windows, 'mail')), [21]);
  });

  test('by the app’s name and a word of the title together', () => {
    assert.deepEqual(ids(rankWindows(windows, 'safari news')), [20]);
  });

  test('with nothing typed, every window as given', () => {
    assert.deepEqual(ids(rankWindows(windows, '  ')), ids(windows));
  });

  test('what isn’t there finds nothing', () => {
    assert.deepEqual(rankWindows(windows, 'zzqx'), []);
  });
});

describe('the rows', () => {
  const windows = readWindows(DESK, OWN);
  const idOf = (window: ListedWindow) => `window:${window.id}`;
  const icon = (window: ListedWindow) =>
    window.bundleId === 'com.apple.Safari' ? 'com.apple.Safari-1' : undefined;
  const items = (sections: ViewSection[]) => sections.flatMap((s) => s.items);

  test('a window’s row: its name, its app and where it is, with the app’s icon', () => {
    const rows = items(
      windowSections(windows, '', { trusted: true, screen: true }, idOf, icon),
    );
    assert.deepEqual(rows[0], {
      id: 'window:11',
      source: 'window',
      title: 'Docs — Window List',
      subtitle: 'Safari',
      keywords: ['Safari'],
      icon: { type: 'cached', key: 'com.apple.Safari-1' },
      actions: [
        'switch-to-window',
        'close-window',
        'minimise-window',
        'move-window-to-display',
        'lay-out-window',
      ],
    });
    const subtitle = (id: string) =>
      rows.find((row) => row.id === id)?.subtitle;
    assert.equal(subtitle('window:21'), 'Mail · Minimised');
    assert.equal(subtitle('window:22'), 'Terminal · On another Space');
    assert.equal(rows.find((row) => row.id === 'window:12')?.icon, undefined);
  });

  test('without Accessibility, the first row asks for it', () => {
    const rows = items(
      windowSections(windows, '', { trusted: false, screen: true }, idOf, icon),
    );
    assert.equal(rows[0].id, WINDOW_ALLOW_ACCESSIBILITY_ID);
    assert.deepEqual(rows[0].actions, ['allow-accessibility']);
  });

  test('without Screen Recording, the last row says what it adds, while nothing is typed', () => {
    const shape = { trusted: true, screen: false };
    const rows = items(windowSections(windows, '', shape, idOf, icon));
    assert.equal(rows.at(-1)?.id, WINDOW_ALLOW_SCREEN_ID);
    assert.deepEqual(rows.at(-1)?.actions, ['allow-screen-recording']);
    const found = items(windowSections(windows, 'notes', shape, idOf, icon));
    assert.deepEqual(
      found.map((row) => row.id),
      ['window:12'],
    );
  });

  test('a row is only one main handed out, with an action Window List has', () => {
    const tools = new Set<string>();
    const known = { has: (id: string) => id === 'window:3' };
    assert.equal(checkItemId('window:3', tools, { has: () => false }), null);
    assert.deepEqual(checkItemId('window:3', tools, known), {
      kind: 'window',
      itemId: 'window:3',
    });
    const run = (action: string) =>
      checkRunRequest({ itemId: 'window:3', action, query: '' }, tools, known);
    assert.ok(run('switch-to-window'));
    assert.ok(run('close-window'));
    assert.equal(run('trash'), null);
    assert.equal(run('set-hotkey'), null);
    assert.equal(run('press-menu-item'), null);
    assert.ok(ITEM_ACTIONS.window.includes('allow-screen-recording'));
  });

  test('a row id is a short word after the prefix, nothing else', () => {
    assert.equal(windowIdOf('window:12'), '12');
    assert.equal(windowIdOf(WINDOW_ALLOW_SCREEN_ID), 'allow-screen-recording');
    for (const bad of ['window:', 'window:../x', 'Window:1', 'window:1 ', 7]) {
      assert.equal(windowIdOf(bad), null);
    }
  });

  test('a thumbnail key names a window by its number', () => {
    assert.equal(windowShotOf(windowShotKey(77)), 77);
    for (const bad of [
      'window-shot:',
      'window-shot:-1',
      'window-shot:a',
      null,
    ]) {
      assert.equal(windowShotOf(bad), null);
    }
  });
});

describe('moving a window to another display', () => {
  const displays = readDisplays(SCREENS);
  const [window] = readWindows(
    [raw(50, { x: 0, y: 25, width: 720, height: 875 })],
    OWN,
  );

  test('the displays it can go to are the others, left to right', () => {
    assert.deepEqual(
      otherDisplays(window, displays).map(({ id }) => id),
      [2],
    );
    assert.deepEqual(otherDisplays(window, displays.slice(0, 1)), []);
  });

  test('it takes the same part of the other display', () => {
    assert.deepEqual(frameOnDisplay(window, displays, 2), {
      x: 1440,
      y: 25,
      width: 960,
      height: 1055,
    });
    assert.equal(frameOnDisplay(window, displays, 99), null);
  });

  test('a display is named by its place, its size and whether it is the main one', () => {
    assert.equal(
      displayName(displays[0], displays),
      'Display 1 (1440 × 900, Main)',
    );
    assert.equal(displayName(displays[1], displays), 'Display 2 (1920 × 1080)');
  });
});

// ---- The feature, on a fake native part

interface Harness {
  list: WindowList;
  views: Views;
  patches: ViewPatch[];
  calls: string[];
  told: { title: string; body: string }[];
  mac: {
    windows: unknown;
    trusted: boolean;
    screen: boolean;
    raised: unknown;
    controlled: boolean;
    moved: unknown;
    picture: Buffer | null;
    screens: unknown;
  };
  timeOut: () => void;
}

function harness(more: Partial<WindowListDeps> = {}): Harness {
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const calls: string[] = [];
  const told: Harness['told'] = [];
  const waits: (() => void)[] = [];
  const mac: Harness['mac'] = {
    windows: DESK,
    trusted: true,
    screen: false,
    raised: 'window',
    controlled: true,
    moved: { x: 1440, y: 25, width: 960, height: 1055 },
    picture: Buffer.from('png'),
    screens: SCREENS,
  };
  const native: Pick<
    LauncherNative,
    | 'windowList'
    | 'raiseWindow'
    | 'controlWindow'
    | 'setFrameOfWindow'
    | 'windowImage'
    | 'screens'
  > = {
    windowList: async (budget) => {
      calls.push(`list ${budget}`);
      return typeof mac.windows === 'function'
        ? (mac.windows as () => Promise<unknown>)()
        : mac.windows;
    },
    raiseWindow: async (pid, id) => {
      calls.push(`raise ${pid} ${id}`);
      return mac.raised;
    },
    controlWindow: async (pid, id, what) => {
      calls.push(`${what} ${pid} ${id}`);
      return mac.controlled;
    },
    setFrameOfWindow: async (pid, id, frame) => {
      calls.push(`move ${pid} ${id} ${JSON.stringify(frame)}`);
      return mac.moved;
    },
    windowImage: async (id, px) => {
      calls.push(`picture ${id} ${px}`);
      return mac.picture;
    },
    screens: () =>
      mac.screens as ReturnType<NonNullable<LauncherNative['screens']>>,
  };
  const list = new WindowList({
    native: () => native,
    views,
    trusted: () => mac.trusted,
    askAccessibility: async () => {
      calls.push('ask accessibility');
    },
    screenRecording: () => mac.screen,
    askScreenRecording: async () => {
      calls.push('ask screen recording');
    },
    hidePanel: async () => {
      calls.push('hide');
    },
    tell: (title, body) => told.push({ title, body }),
    strictness: () => 'default',
    iconOf: (bundleId) =>
      bundleId === 'com.apple.Safari' ? 'com.apple.Safari-1' : undefined,
    appIcons: async (keys) => {
      calls.push(`icons ${keys.join(',')}`);
      return Object.fromEntries(
        keys.map((key) => [key, 'data:image/png;base64,aWNvbg==']),
      );
    },
    own: OWN,
    wait: () => new Promise((resolve) => waits.push(resolve)),
    ...more,
  });
  return {
    list,
    views,
    patches,
    calls,
    told,
    mac,
    timeOut: () => {
      for (const wake of waits.splice(0)) wake();
    },
  };
}

type Pushed = Extract<RunResult, { kind: 'push' }>;

const pushed = (result: RunResult): Pushed => {
  assert.equal(result.kind, 'push');
  return result as Pushed;
};

const listRows = (result: RunResult): LauncherItem[] =>
  (pushed(result).view as ListView).sections.flatMap(({ items }) => items);

const cellsOf = (sections: GridSection[]) => sections.flatMap((s) => s.cells);

/** The rows of the last patch of a list: it must be one. */
const patchedRows = (h: Harness): LauncherItem[] => {
  const patch = h.patches.at(-1);
  assert.ok(patch?.op === 'set-items');
  return patch.payload.flatMap(({ items }) => items);
};

const toast = (result: RunResult) => (result as RunDone).toast;

/** A run request for a row, as checked before it reaches the feature. */
const ask = (
  itemId: string,
  action: ActionId,
): Extract<CheckedRun, { kind: 'window' }> => ({
  kind: 'window',
  itemId,
  action,
  query: '',
});

/** The row id of a window by its title, in a list pushed. */
const rowOf = (rows: LauncherItem[], title: string): string => {
  const row = rows.find((one) => one.title === title);
  assert.ok(row, `no row for ${title}`);
  return row.id;
};

describe('Window List', () => {
  test('lists the windows, the one before the one in front first', async () => {
    const h = harness();
    const result = await h.list.open();
    assert.deepEqual(h.calls, [`list ${WINDOW_LIST_BUDGET_MS}`]);
    const view = pushed(result).view as ListView;
    assert.equal(view.type, 'list');
    assert.equal(view.search, 'main');
    const rows = listRows(result);
    assert.deepEqual(
      rows.map((row) => row.title),
      [
        'Shopping',
        'Docs — Window List',
        'News',
        'Inbox',
        'build',
        'Show Pictures of Windows',
      ],
    );
    // Every row it handed out is known, and nothing else.
    for (const row of rows) assert.equal(h.list.has(row.id), true);
    assert.equal(h.list.has('window:999'), false);
  });

  test('searched by main as what is typed changes', async () => {
    const h = harness();
    const { viewId } = pushed(await h.list.open());
    const found = await h.views.search(viewId, 'inbox');
    assert.deepEqual(
      found.flatMap(({ items }) => items).map((row) => row.title),
      ['Inbox'],
    );
  });

  test('a grid of pictures, with Accessibility and Screen Recording both allowed', async () => {
    const h = harness();
    h.mac.screen = true;
    const view = pushed(await h.list.open()).view as GridView;
    assert.equal(view.type, 'grid');
    const cells = cellsOf(view.sections);
    assert.equal(cells.length, 5);
    assert.deepEqual(cells[0].icon, { type: 'cached', key: windowShotKey(12) });
    assert.equal(cells[0].title, 'Shopping — Notes');
    assert.deepEqual(
      view.keys.map(({ action }) => action),
      ['switch-to-window'],
    );
  });

  test('without Accessibility, a list whose first row asks for it, and no grid', async () => {
    const h = harness();
    h.mac.trusted = false;
    h.mac.screen = true;
    const result = await h.list.open();
    const rows = listRows(result);
    assert.equal(rows[0].id, WINDOW_ALLOW_ACCESSIBILITY_ID);
    const done = await h.list.run(ask(rows[0].id, 'allow-accessibility'));
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.ok(h.calls.includes('ask accessibility'));
  });

  test('nothing is done to a window without Accessibility', async () => {
    const h = harness();
    const rows = listRows(await h.list.open());
    h.mac.trusted = false;
    for (const action of [
      'switch-to-window',
      'close-window',
      'minimise-window',
      'move-window-to-display',
      'lay-out-window',
    ] as const) {
      const done = await h.list.run(ask(rowOf(rows, 'News'), action));
      assert.match(toast(done) ?? '', /Accessibility/);
    }
    assert.deepEqual(h.calls, [`list ${WINDOW_LIST_BUDGET_MS}`]);
  });

  test('the row about Screen Recording asks for it, and only when picked', async () => {
    const h = harness();
    const rows = listRows(await h.list.open());
    assert.ok(!h.calls.includes('ask screen recording'));
    const row = rows.at(-1);
    assert.equal(row?.id, WINDOW_ALLOW_SCREEN_ID);
    await h.list.run(ask(WINDOW_ALLOW_SCREEN_ID, 'allow-screen-recording'));
    assert.ok(h.calls.includes('ask screen recording'));
  });

  test('↵ switches to a window once the panel has hidden, and it is first next time', async () => {
    const h = harness();
    const rows = listRows(await h.list.open());
    const done = await h.list.run(
      ask(rowOf(rows, 'build'), 'switch-to-window'),
    );
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.deepEqual(h.calls.slice(1), ['hide', 'raise 810 22']);
    h.list.clear();
    // Its Space is shown now, with it alone in front: it is second, after
    // the window the person was in before it.
    h.mac.windows = [
      raw(22, {
        pid: 810,
        app: 'Terminal',
        bundleId: 'com.apple.Terminal',
        title: 'build',
      }),
      // The others are on the Space the person left.
      ...DESK.filter(({ id }) => id !== 22).map((one) => ({
        ...one,
        onScreen: false,
      })),
    ];
    const again = listRows(await h.list.open());
    assert.deepEqual(
      again.slice(0, 2).map((row) => row.title),
      ['Docs — Window List', 'build'],
    );
  });

  test('a window on another Space keeps its place in the order of use', async () => {
    const h = harness();
    // Terminal's window is used, then the person goes to another Space
    // where only Notes' window shows.
    h.mac.windows = [
      raw(22, { title: 'build' }),
      raw(12, { pid: 600, title: 'Shopping', onScreen: false }),
    ];
    await h.list.open();
    h.list.clear();
    h.mac.windows = [
      raw(12, { pid: 600, title: 'Shopping' }),
      raw(22, { title: 'build', onScreen: false }),
      raw(30, { title: 'Never Seen', onScreen: false }),
    ];
    const rows = listRows(await h.list.open());
    assert.deepEqual(
      rows.slice(0, 3).map((row) => row.title),
      ['build', 'Shopping', 'Never Seen'],
    );
  });

  test('a window that can’t be switched to is said so, once the panel has hidden', async () => {
    const h = harness();
    h.mac.raised = null;
    const rows = listRows(await h.list.open());
    await h.list.run(ask(rowOf(rows, 'News'), 'switch-to-window'));
    assert.equal(h.told.length, 1);
    assert.equal(h.told[0].title, 'Couldn’t Switch to Window');
    assert.doesNotMatch(h.told[0].body, /\//);
  });

  test('closing a window takes its row away, and the list stays', async () => {
    const h = harness();
    const result = await h.list.open();
    const rows = listRows(result);
    const done = await h.list.run(ask(rowOf(rows, 'News'), 'close-window'));
    assert.deepEqual(done, { kind: 'done', hide: false });
    assert.ok(h.calls.includes('close 500 20'));
    const titles = patchedRows(h).map((row) => row.title);
    assert.ok(!titles.includes('News'));
  });

  test('a window that wouldn’t close is said so in the panel', async () => {
    const h = harness();
    h.mac.controlled = false;
    const rows = listRows(await h.list.open());
    const done = await h.list.run(ask(rowOf(rows, 'News'), 'close-window'));
    assert.equal(toast(done), 'That window couldn’t be closed');
    assert.equal(h.patches.length, 0);
  });

  test('minimising: its row says so, and one minimised already is refused', async () => {
    const h = harness();
    const rows = listRows(await h.list.open());
    await h.list.run(ask(rowOf(rows, 'Shopping'), 'minimise-window'));
    assert.ok(h.calls.includes('minimise 600 12'));
    const after = patchedRows(h);
    assert.equal(
      after.find((row) => row.title === 'Shopping')?.subtitle,
      'Notes · Minimised',
    );
    const done = await h.list.run(ask(rowOf(rows, 'Inbox'), 'minimise-window'));
    assert.equal(toast(done), 'That window is minimised already');
    assert.ok(!h.calls.includes('minimise 800 21'));
  });

  test('moving to a display: the others are listed, and the window takes its place there', async () => {
    const h = harness();
    h.mac.windows = [
      raw(60, { x: 0, y: 25, width: 720, height: 875, title: 'Left' }),
    ];
    const rows = listRows(await h.list.open());
    const displays = listRows(
      await h.list.run(ask(rowOf(rows, 'Left'), 'move-window-to-display')),
    );
    assert.deepEqual(
      displays.map((row) => [row.title, row.actions]),
      [['Display 2 (1920 × 1080)', ['move-window-here']]],
    );
    // A display's row does only that.
    await assert.rejects(h.list.run(ask(displays[0].id, 'switch-to-window')));
    const done = await h.list.run(ask(displays[0].id, 'move-window-here'));
    assert.deepEqual(done, { kind: 'done', hide: true });
    assert.deepEqual(h.calls.slice(1), [
      'hide',
      'move 500 60 {"x":1440,"y":25,"width":960,"height":1055}',
      'raise 500 60',
    ]);
  });

  test('with one display, or in full screen, nothing is offered to move to', async () => {
    const h = harness();
    h.mac.screens = SCREENS.slice(0, 1);
    h.mac.windows = [
      raw(61, { title: 'One' }),
      raw(62, { title: 'Full', fullScreen: true }),
    ];
    const rows = listRows(await h.list.open());
    const one = await h.list.run(
      ask(rowOf(rows, 'One'), 'move-window-to-display'),
    );
    assert.equal(toast(one), 'There is only one display');
    const full = await h.list.run(ask(rowOf(rows, 'Full'), 'lay-out-window'));
    assert.equal(toast(full), 'A window in full screen can’t be moved');
  });

  test('a layout command is used on the window picked, not the one in front', async () => {
    const h = harness();
    h.mac.windows = [raw(63, { title: 'Draft' })];
    h.mac.moved = { x: 0, y: 25, width: 720, height: 875 };
    const rows = listRows(await h.list.open());
    const layouts = listRows(
      await h.list.run(ask(rowOf(rows, 'Draft'), 'lay-out-window')),
    );
    assert.equal(layouts.length, 40);
    await h.list.run(ask(rowOf(layouts, 'Left Half'), 'use-window-layout'));
    assert.deepEqual(h.calls.slice(1), [
      'hide',
      'move 500 63 {"x":0,"y":25,"width":720,"height":875}',
      'raise 500 63',
    ]);
  });

  test('a window that couldn’t be moved is said so, and isn’t raised', async () => {
    const h = harness();
    h.mac.windows = [raw(64, { title: 'Stuck' })];
    h.mac.moved = null;
    const rows = listRows(await h.list.open());
    const layouts = listRows(
      await h.list.run(ask(rowOf(rows, 'Stuck'), 'lay-out-window')),
    );
    await h.list.run(ask(rowOf(layouts, 'Fill Screen'), 'use-window-layout'));
    assert.equal(h.told[0]?.title, 'Couldn’t Move Window');
    assert.ok(!h.calls.some((call) => call.startsWith('raise')));
  });

  test('the actions a row offers, ↵ first, and no other', async () => {
    const h = harness();
    const rows = listRows(await h.list.open());
    const id = rowOf(rows, 'News');
    const actions = h.list.actions({ kind: 'window', itemId: id });
    assert.deepEqual(
      actions.map(({ id: action, shortcut }) => [action, shortcut ?? '']),
      [
        ['switch-to-window', '↵'],
        ['close-window', ''],
        ['minimise-window', ''],
        ['move-window-to-display', ''],
        ['lay-out-window', ''],
      ],
    );
    await assert.rejects(h.list.run(ask(id, 'move-window-here')));
    await assert.rejects(h.list.run(ask(id, 'allow-screen-recording')));
    await assert.rejects(h.list.run(ask('window:999', 'switch-to-window')));
  });

  test('nothing handed out is known once the panel has hidden', async () => {
    const h = harness();
    const rows = listRows(await h.list.open());
    h.list.clear();
    for (const row of rows) assert.equal(h.list.has(row.id), false);
    await assert.rejects(h.list.run(ask(rows[0].id, 'switch-to-window')));
  });

  test('what can’t be listed is said in the panel', async () => {
    const none = harness({ native: () => null });
    assert.equal(
      toast(await none.list.open()),
      'Window List isn’t available on this Mac',
    );
    const hidden = harness({ hidden: true });
    assert.equal(
      toast(await hidden.list.open()),
      'Window List isn’t available on this Mac',
    );
    assert.deepEqual(hidden.calls, []);
    const empty = harness();
    empty.mac.windows = [];
    assert.equal(toast(await empty.list.open()), 'No windows are open');
    const failed = harness();
    failed.mac.windows = () => Promise.reject(new Error('no'));
    assert.equal(
      toast(await failed.list.open()),
      'The windows couldn’t be listed',
    );
  });

  test('a list that takes too long is given up on', async () => {
    const h = harness();
    h.mac.windows = () => new Promise(() => {});
    const opening = h.list.open();
    await new Promise((resolve) => setImmediate(resolve));
    h.timeOut();
    assert.equal(toast(await opening), 'The windows took too long to list');
  });
});

describe('pictures of windows', () => {
  test('one for each cell handed out, as a data: URL', async () => {
    const h = harness();
    h.mac.screen = true;
    await h.list.open();
    const key = windowShotKey(12);
    const made = await h.list.thumbnailsFor([key, windowShotKey(999), 'x', 3]);
    assert.deepEqual(Object.keys(made), [key]);
    assert.match(made[key], /^data:image\/png;base64,/);
    assert.ok(h.calls.includes('picture 12 320'));
    // Kept while the panel shows: not taken twice.
    await h.list.thumbnailsFor([key]);
    assert.equal(h.calls.filter((call) => call === 'picture 12 320').length, 1);
  });

  test('the app’s icon where no picture can be made', async () => {
    const h = harness();
    h.mac.screen = true;
    h.mac.picture = null;
    await h.list.open();
    const made = await h.list.thumbnailsFor([
      windowShotKey(11),
      windowShotKey(12),
    ]);
    // Safari's icon is known; Notes' isn't, so its cell has none.
    assert.deepEqual(Object.keys(made), [windowShotKey(11)]);
    assert.ok(h.calls.includes('icons com.apple.Safari-1'));
  });

  test('none without Screen Recording, and none kept once the panel has hidden', async () => {
    const h = harness();
    h.mac.screen = true;
    await h.list.open();
    h.mac.screen = false;
    assert.deepEqual(await h.list.thumbnailsFor([windowShotKey(12)]), {});
    assert.ok(!h.calls.some((call) => call.startsWith('picture')));
    h.mac.screen = true;
    h.list.clear();
    assert.deepEqual(await h.list.thumbnailsFor([windowShotKey(12)]), {});
  });

  test('its keys are told apart from an app’s icon keys', () => {
    assert.equal(WindowList.owns(windowShotKey(4)), true);
    assert.equal(WindowList.owns('com.apple.Safari-1'), false);
  });
});

describe('the Screen Recording permission', () => {
  const permissions = (
    native: Partial<LauncherNative> | null,
    opened: string[] = [],
  ) =>
    new Permissions({
      native: () =>
        native && ({ automation: () => 'unknown', ...native } as never),
      trusted: () => true,
      askFinder: async () => {},
      openUrl: async (url) => {
        opened.push(url);
      },
    });

  test('listed as macOS has it, never asking', () => {
    let asked = 0;
    const state = (native: Partial<LauncherNative> | null) =>
      permissions(native)
        .list()
        .find(({ name }) => name === 'screen-recording')?.state;
    const askScreenRecording = () => {
      asked += 1;
      return true;
    };
    assert.equal(
      state({ screenRecordingAccess: () => true, askScreenRecording }),
      'granted',
    );
    assert.equal(
      state({ screenRecordingAccess: () => false, askScreenRecording }),
      'denied',
    );
    assert.equal(state(null), 'unknown');
    assert.equal(asked, 0);
  });

  test('asked for; where macOS doesn’t allow it, System Settings is shown', async () => {
    const opened: string[] = [];
    let allowed = false;
    const rows = permissions(
      {
        screenRecordingAccess: () => allowed,
        askScreenRecording: () => allowed,
      },
      opened,
    );
    await rows.request('screen-recording');
    assert.equal(opened.length, 1);
    assert.match(opened[0], /Privacy_ScreenCapture$/);
    allowed = true;
    await rows.request('screen-recording');
    assert.equal(opened.length, 1);
    assert.equal(rows.granted('screen-recording'), true);
  });
});

describe('for Window Cycler', () => {
  test('the windows come by last use, the one in front first', async () => {
    const h = harness();
    const first = await h.list.byUse();
    // On screen front to back, then the rest in the system's order.
    assert.deepEqual(ids(first ?? []), [11, 12, 20, 21, 22]);
  });

  test('a window brought forward keeps its place once it is off screen again', async () => {
    const h = harness();
    await h.list.byUse();
    const terminal = (await h.list.byUse())?.find(({ id }) => id === 22);
    assert.ok(terminal);
    assert.equal(await h.list.bringForward(terminal), true);
    assert.ok(h.calls.includes('raise 810 22'));
    // It went back to its Space: still ahead of Mail, used less lately,
    // though the system lists Mail first.
    assert.deepEqual(ids((await h.list.byUse()) ?? []), [11, 12, 20, 22, 21]);
    // Window List's own list keeps the same order: it is one order.
    const opened = await h.list.open();
    const titles = listRows(opened).map(({ title }) => title);
    assert.ok(titles.indexOf('build') < titles.indexOf('Inbox'));
    h.list.clear();
  });

  test('a window that can’t be brought forward isn’t counted as used', async () => {
    const h = harness();
    h.mac.raised = null;
    const windows = (await h.list.byUse()) ?? [];
    const terminal = windows.find(({ id }) => id === 22);
    assert.ok(terminal);
    assert.equal(await h.list.bringForward(terminal), false);
    assert.deepEqual(ids((await h.list.byUse()) ?? []), [11, 12, 20, 21, 22]);
  });

  test('nothing is read where the windows can’t be', async () => {
    assert.equal(await harness({ hidden: true }).list.byUse(), null);
    const h = harness();
    h.mac.windows = () => Promise.reject(new Error('no'));
    assert.equal(await h.list.byUse(), null);
    h.mac.windows = 'not a list';
    assert.equal(await h.list.byUse(), null);
  });

  test('with Screen Recording, its pictures are made only until it closes', async () => {
    const h = harness();
    h.mac.screen = true;
    const [safari] = (await h.list.byUse()) ?? [];
    const image = h.list.cyclerImage(safari);
    assert.equal(image.picture, true);
    assert.equal(image.key, 'window-cycler:11');
    assert.equal(WindowList.owns(image.key), true);
    // The panel hiding doesn't take the cycler's pictures away.
    h.list.clear();
    const made = await h.list.thumbnailsFor([image.key, 'window-cycler:99']);
    assert.deepEqual(Object.keys(made), [image.key]);
    assert.match(made[image.key], /^data:image\/png;base64,/);
    h.list.cyclerClosed();
    assert.deepEqual(await h.list.thumbnailsFor([image.key]), {});
  });

  test('without Screen Recording, it shows the app’s icon, and no picture is made', async () => {
    const h = harness();
    const windows = (await h.list.byUse()) ?? [];
    const safari = windows.find(({ id }) => id === 11);
    const notes = windows.find(({ id }) => id === 12);
    assert.ok(safari && notes);
    assert.deepEqual(h.list.cyclerImage(safari), {
      key: 'com.apple.Safari-1',
      picture: false,
    });
    // An app the launcher doesn't know has nothing to show.
    assert.deepEqual(h.list.cyclerImage(notes), { picture: false });
    assert.deepEqual(await h.list.thumbnailsFor(['window-cycler:11']), {});
    assert.ok(!h.calls.some((call) => call.startsWith('picture')));
  });
});
