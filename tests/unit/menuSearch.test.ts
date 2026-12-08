// SPDX-License-Identifier: GPL-3.0-or-later
// Menu Search: the menu commands of the app in front, read through the
// native part and searched by their path. The native part is a fake: no
// other app is ever read or pressed, and the clock is the test's own.
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  checkItemId,
  checkRunRequest,
  type CheckedRun,
  ITEM_ACTIONS,
} from '../../shared/launcher/commands';
import {
  MAX_MENU_COMMANDS,
  MAX_MENU_DEPTH,
  MENU_AGAIN_ID,
  MENU_ALLOW_ID,
  MENU_BUDGET_MS,
  MENU_UNAVAILABLE,
  menuCacheKey,
  menuIdOf,
  menuPathText,
  menuSections,
  rankMenus,
  type RawMenuItem,
  readMenus,
  shortcutText,
} from '../../shared/launcher/menus';
import type { RunDone, RunResult } from '../../shared/launcher/types';
import type { ViewPatch, ViewSection } from '../../shared/launcher/views';
import {
  MENU_CACHE_SIZE,
  MenuSearch,
  type MenuSearchDeps,
} from '../../src/launcher/features/menuSearch';
import { Views } from '../../src/launcher/views';

// ---- A fixture app's menus, as the native part reads them

const item = (title: string, more: Partial<RawMenuItem> = {}): RawMenuItem => ({
  title,
  enabled: true,
  modifiers: 0,
  ...more,
});

const TEXT_EDITOR = {
  menus: [
    item('File', {
      children: [
        item('New', { key: 'N' }),
        item('Open…', { key: 'O' }),
        item('Open Recent', {
          children: [item('notes.txt'), item('Clear Menu')],
        }),
        item('Close', { key: 'W' }),
        item('Save As…', { key: 'S', modifiers: 1 }),
      ],
    }),
    item('Edit', {
      children: [
        item('Undo', { key: 'Z', enabled: false }),
        item('Copy', { key: 'C' }),
        item('Paste and Match Style', { key: 'V', modifiers: 3 }),
      ],
    }),
    item('Format', {
      children: [
        item('Font', {
          children: [
            item('Bold', { key: 'B' }),
            item('Italic', { key: 'I' }),
            item('Show Fonts', { key: 'T' }),
          ],
        }),
        item('Make Plain Text', { key: 'T', modifiers: 1 }),
      ],
    }),
    item('View', {
      children: [
        item('Show Toolbar', { checked: true, key: 'T', modifiers: 2 }),
      ],
    }),
    // A menu with nothing in it does nothing.
    item('Window'),
  ],
  cut: false,
};

const paths = (list: { path: string[] }[]) =>
  list.map((one) => menuPathText(one.path));
const rows = (sections: ViewSection[]) =>
  sections.flatMap(({ items }) => items);

describe('reading an app’s menus', () => {
  test('every command with the path to it, in the menus’ order', () => {
    const { commands, cut } = readMenus(TEXT_EDITOR);
    assert.equal(cut, false);
    assert.deepEqual(paths(commands), [
      'File › New',
      'File › Open…',
      'File › Open Recent › notes.txt',
      'File › Open Recent › Clear Menu',
      'File › Close',
      'File › Save As…',
      'Edit › Undo',
      'Edit › Copy',
      'Edit › Paste and Match Style',
      'Format › Font › Bold',
      'Format › Font › Italic',
      'Format › Font › Show Fonts',
      'Format › Make Plain Text',
      'View › Show Toolbar',
    ]);
  });

  test('a command keeps its shortcut, whether it can be used, and its tick', () => {
    const { commands } = readMenus(TEXT_EDITOR);
    const find = (path: string) =>
      commands.find((one) => menuPathText(one.path) === path);
    assert.deepEqual(find('Format › Font › Bold'), {
      path: ['Format', 'Font', 'Bold'],
      shortcut: '⌘B',
      enabled: true,
      checked: false,
    });
    assert.equal(find('Edit › Undo')?.enabled, false);
    assert.equal(find('View › Show Toolbar')?.checked, true);
    assert.equal(find('File › Open Recent › notes.txt')?.shortcut, undefined);
  });

  test('separators, nameless items and what isn’t a menu are left out', () => {
    const { commands } = readMenus({
      menus: [
        item('File', {
          children: [
            item(''),
            { title: 42 },
            null,
            'Quit',
            item('   '),
            item('Print…', { key: 'P' }),
          ],
        }),
        'Edit',
        { children: [item('Orphan')] },
      ],
    });
    assert.deepEqual(paths(commands), ['File › Print…']);
    assert.deepEqual(readMenus(null), { commands: [], cut: false });
    assert.deepEqual(readMenus({ menus: 'File' }), {
      commands: [],
      cut: false,
    });
  });

  test('names another app wrote are made safe to show', () => {
    const { commands } = readMenus({
      menus: [
        item('Fi\u0000le', {
          children: [item(`Save\n‮All ${'x'.repeat(500)}`)],
        }),
      ],
    });
    assert.equal(commands.length, 1);
    const [menu, name] = commands[0].path;
    assert.equal(menu, 'Fi le');
    assert.ok(name.startsWith('Save All '));
    assert.equal(name.length, 200);
    assert.doesNotMatch(name, /\p{C}/u);
  });

  test('a read whose time budget ran out says so, keeping what it read', () => {
    // The native part reads a level at a time, so what it left out is the
    // deepest: the menus themselves are there, their submenus empty.
    const { commands, cut } = readMenus({
      menus: [
        item('File', {
          children: [item('New', { key: 'N' }), item('Open Recent')],
        }),
      ],
      cut: true,
    });
    assert.equal(cut, true);
    assert.deepEqual(paths(commands), ['File › New', 'File › Open Recent']);
  });

  test('menus deeper than are listed are cut, and the rest kept', () => {
    let deep: RawMenuItem = item('Deepest', { key: 'D' });
    for (let level = MAX_MENU_DEPTH + 2; level > 1; level -= 1) {
      deep = item(`Level ${level}`, { children: [deep] });
    }
    const { commands, cut } = readMenus({
      menus: [item('File', { children: [item('New'), deep] })],
    });
    assert.equal(cut, true);
    assert.deepEqual(paths(commands), ['File › New']);
    // One level less is listed whole.
    let fits: RawMenuItem = item('Deepest');
    for (let level = MAX_MENU_DEPTH - 1; level > 1; level -= 1) {
      fits = item(`Level ${level}`, { children: [fits] });
    }
    const whole = readMenus({ menus: [item('File', { children: [fits] })] });
    assert.equal(whole.cut, false);
    assert.equal(whole.commands[0].path.length, MAX_MENU_DEPTH);
  });

  test('more commands than are listed are cut', () => {
    const many = Array.from({ length: MAX_MENU_COMMANDS + 10 }, (_, n) =>
      item(`Bookmark ${n}`),
    );
    const { commands, cut } = readMenus({
      menus: [item('Bookmarks', { children: many })],
    });
    assert.equal(commands.length, MAX_MENU_COMMANDS);
    assert.equal(cut, true);
  });
});

describe('a menu item’s shortcut', () => {
  test('its modifiers in the order a Mac’s menus show them', () => {
    assert.equal(shortcutText('B', 0), '⌘B');
    assert.equal(shortcutText('s', 1), '⇧⌘S');
    assert.equal(shortcutText('V', 3), '⌥⇧⌘V');
    assert.equal(shortcutText('F', 4), '⌃⌘F');
    assert.equal(shortcutText('Q', 7), '⌃⌥⇧⌘Q');
    // Without ⌘: a key alone, or with ⌃.
    assert.equal(shortcutText('', 8), 'F1');
    assert.equal(shortcutText('A', 12), '⌃A');
  });

  test('keys that aren’t printed, as their symbols', () => {
    assert.equal(shortcutText('\r', 0), '⌘↩');
    assert.equal(shortcutText('\u007f', 0), '⌘⌫');
    assert.equal(shortcutText('', 0), '⌘⌦');
    assert.equal(shortcutText('', 2), '⌥⌘↑');
    assert.equal(shortcutText('', 0), '⌘→');
    assert.equal(shortcutText(' ', 4), '⌃⌘Space');
    assert.equal(shortcutText('\u001b', 8), '⎋');
    assert.equal(shortcutText('', 8), 'F12');
  });

  test('a key given only as a picture of it', () => {
    assert.equal(shortcutText('', 0, 0x17), '⌘⌫');
    assert.equal(shortcutText(undefined, 8, 0x6f), 'F1');
    assert.equal(shortcutText(undefined, 8, 0x7a), 'F12');
    assert.equal(shortcutText(undefined, 8, 0x87), 'F13');
    assert.equal(shortcutText(undefined, 8, 0x92), 'F19');
    assert.equal(shortcutText(undefined, 0, 0x6a), '⌘↓');
  });

  test('none where there is no key, or one that can’t be shown', () => {
    assert.equal(shortcutText(undefined, 0), undefined);
    assert.equal(shortcutText('', 0), undefined);
    assert.equal(shortcutText('\u0007', 0), undefined);
    assert.equal(shortcutText('', 0), undefined);
    assert.equal(shortcutText('ABC', 0), undefined);
    assert.equal(shortcutText(12, 0), undefined);
    // An unknown picture falls back to the key, if any.
    assert.equal(shortcutText('K', 0, 0x5000), '⌘K');
    // Modifiers that aren’t a number are none.
    assert.equal(shortcutText('K', 'shift'), '⌘K');
  });
});

describe('finding a menu command', () => {
  const { commands } = readMenus(TEXT_EDITOR);

  test('by its name first, then by the menus it is in', () => {
    assert.deepEqual(paths(rankMenus(commands, 'bold')), [
      'Format › Font › Bold',
    ]);
    // "Font" is the name of none, but the menu three are in.
    assert.deepEqual(paths(rankMenus(commands, 'font')), [
      'Format › Font › Show Fonts',
      'Format › Font › Bold',
      'Format › Font › Italic',
    ]);
  });

  test('by the path as it is written', () => {
    assert.deepEqual(paths(rankMenus(commands, 'format font it')), [
      'Format › Font › Italic',
    ]);
  });

  test('one that can be used before one that can’t, alike otherwise', () => {
    const twins = readMenus({
      menus: [
        item('Edit', {
          children: [
            item('Paste', { enabled: false }),
            item('More', { children: [item('Paste')] }),
          ],
        }),
      ],
    }).commands;
    assert.deepEqual(paths(rankMenus(twins, 'paste')), [
      'Edit › More › Paste',
      'Edit › Paste',
    ]);
  });

  test('everything, in order, with nothing typed; nothing for no match', () => {
    assert.deepEqual(rankMenus(commands, '  '), commands);
    assert.deepEqual(rankMenus(commands, 'zzzz'), []);
  });

  test('strictly, only what starts a word', () => {
    assert.ok(rankMenus(commands, 'itlc').length > 0);
    assert.deepEqual(rankMenus(commands, 'itlc', 'strict'), []);
  });
});

describe('Menu Search’s rows', () => {
  const list = readMenus(TEXT_EDITOR);
  const idOf = (command: { path: string[] }) =>
    `menu:${command.path
      .join('-')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')}`;

  test('with nothing typed, a section for each menu of the menu bar', () => {
    const sections = menuSections(list, '', idOf);
    assert.deepEqual(
      sections.map(({ title }) => title),
      ['File', 'Edit', 'Format', 'View'],
    );
    const bold = rows(sections).find((row) => row.title === 'Bold');
    assert.deepEqual(bold, {
      id: idOf({ path: ['Format', 'Font', 'Bold'] }),
      source: 'menu',
      title: 'Bold',
      subtitle: 'Format › Font · ⌘B',
      keywords: ['Format', 'Font'],
      actions: ['press-menu-item'],
    });
  });

  test('a command the app has turned off is dimmed; a ticked one says so', () => {
    const all = rows(menuSections(list, '', idOf));
    const undo = all.find((row) => row.title === 'Undo');
    assert.equal(undo?.dimmed, MENU_UNAVAILABLE);
    assert.equal(all.find((row) => row.title === 'Copy')?.dimmed, undefined);
    assert.equal(
      all.find((row) => row.id.endsWith('show-toolbar'))?.title,
      'Show Toolbar ✓',
    );
    // One with no shortcut shows only where it is.
    assert.equal(
      all.find((row) => row.title === 'notes.txt')?.subtitle,
      'File › Open Recent',
    );
  });

  test('with something typed, one section, best first', () => {
    const sections = menuSections(list, 'paste', idOf);
    assert.equal(sections.length, 1);
    assert.equal(sections[0].title, undefined);
    assert.deepEqual(
      rows(sections).map((row) => row.title),
      ['Paste and Match Style'],
    );
  });

  test('a list that was cut ends with the row that reads it again', () => {
    const cut = menuSections({ ...list, cut: true }, 'bold', idOf);
    assert.deepEqual(
      rows(cut).map((row) => row.id),
      [idOf({ path: ['Format', 'Font', 'Bold'] }), MENU_AGAIN_ID],
    );
    assert.deepEqual(rows(cut).at(-1)?.actions, ['read-menus-again']);
  });

  test('an id names a row of Menu Search, and only that', () => {
    assert.equal(menuIdOf('menu:12'), '12');
    assert.equal(menuIdOf(MENU_ALLOW_ID), 'allow-accessibility');
    for (const bad of ['menu:', 'menu:../x', 'menus:1', 'menu:A', 1, null]) {
      assert.equal(menuIdOf(bad), null);
    }
  });

  test('a row is only one main handed out, with an action it has', () => {
    const tools = new Set<string>();
    const none = { has: () => false };
    const known = { has: (id: string) => id === 'menu:3' };
    assert.equal(checkItemId('menu:3', tools, none), null);
    assert.deepEqual(checkItemId('menu:3', tools, known), {
      kind: 'menu',
      itemId: 'menu:3',
    });
    const run = (action: string) =>
      checkRunRequest({ itemId: 'menu:3', action, query: '' }, tools, known);
    assert.ok(run('press-menu-item'));
    assert.equal(run('trash'), null);
    assert.equal(run('set-hotkey'), null);
    assert.deepEqual(ITEM_ACTIONS.menu, [
      'press-menu-item',
      'allow-accessibility',
      'read-menus-again',
    ]);
  });

  test('what an app’s menus are kept by: the app, and its window', () => {
    assert.notEqual(menuCacheKey(10, 'Notes'), menuCacheKey(10, 'Draft'));
    assert.notEqual(menuCacheKey(10, 'Notes'), menuCacheKey(11, 'Notes'));
    assert.equal(menuCacheKey(10, null), menuCacheKey(10, ''));
  });
});

// ---- The feature, on a fake native part

const SAFARI = { pid: 501, bundleId: 'com.apple.Safari', name: 'Safari' };
const NOTES = { pid: 777, bundleId: 'com.apple.Notes', name: 'Notes' };

interface Harness {
  search: MenuSearch;
  views: Views;
  patches: ViewPatch[];
  reads: { pid: number; budget: number }[];
  presses: { pid: number; path: string[] }[];
  told: { title: string; body: string }[];
  calls: string[];
  /** Ends the waits the feature is in: its read is then too slow. */
  timeOut: () => void;
  native: {
    front: typeof SAFARI | null;
    title: string | null;
    trusted: boolean;
    /** What a read answers: menus, null, a failure, or never. */
    answer: () => Promise<unknown>;
    press: boolean;
  };
}

function harness(more: Partial<MenuSearchDeps> = {}): Harness {
  const patches: ViewPatch[] = [];
  const views = new Views((patch) => patches.push(patch));
  const reads: Harness['reads'] = [];
  const presses: Harness['presses'] = [];
  const told: Harness['told'] = [];
  const calls: string[] = [];
  const waits: (() => void)[] = [];
  const native: Harness['native'] = {
    front: SAFARI,
    title: 'Apple',
    trusted: true,
    answer: async () => TEXT_EDITOR,
    press: true,
  };
  const search = new MenuSearch({
    native: () => ({
      frontmostApp: () => native.front,
      windowTitle: () => native.title,
      menuItems: (pid, budget) => {
        reads.push({ pid, budget });
        return native.answer();
      },
      pressMenuItem: async (pid, path) => {
        calls.push('press');
        presses.push({ pid, path });
        return native.press;
      },
    }),
    views,
    trusted: () => native.trusted,
    askAccessibility: async () => {
      calls.push('ask');
    },
    hidePanel: async () => {
      calls.push('hide');
    },
    tell: (title, body) => told.push({ title, body }),
    strictness: () => 'default',
    wait: () => new Promise((resolve) => waits.push(resolve)),
    ...more,
  });
  return {
    search,
    views,
    patches,
    reads,
    presses,
    told,
    calls,
    timeOut: () => {
      for (const wake of waits.splice(0)) wake();
    },
    native,
  };
}

const pushed = (result: RunResult) => {
  assert.equal(result.kind, 'push');
  if (result.kind !== 'push' || result.view.type !== 'list') {
    throw new Error('Not a list');
  }
  return { viewId: result.viewId, view: result.view };
};
const done = (result: RunResult): RunDone => {
  assert.equal(result.kind, 'done');
  return result as RunDone;
};
const press = (itemId: string, action = 'press-menu-item') =>
  ({ kind: 'menu', itemId, action, query: '' }) as Extract<
    CheckedRun,
    { kind: 'menu' }
  >;
const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('Menu Search in the launcher', () => {
  test('lists the commands of the app in front, read within the budget', async () => {
    const h = harness();
    const { view } = pushed(await h.search.open());
    assert.equal(view.title, 'Safari Menu Items');
    assert.equal(view.search, 'main');
    assert.deepEqual(h.reads, [{ pid: SAFARI.pid, budget: MENU_BUDGET_MS }]);
    assert.ok(rows(view.sections).some((row) => row.title === 'Bold'));
  });

  test('is searched by main, by path', async () => {
    const h = harness();
    const { viewId } = pushed(await h.search.open());
    const found = await h.views.search(viewId, 'font bo');
    assert.deepEqual(
      rows(found).map((row) => row.title),
      ['Bold'],
    );
  });

  test('↵ uses the command in its app once the panel has hidden', async () => {
    const h = harness();
    const { view } = pushed(await h.search.open());
    const bold = rows(view.sections).find((row) => row.title === 'Bold');
    assert.ok(bold && h.search.has(bold.id));
    const result = done(await h.search.run(press(bold.id)));
    assert.equal(result.hide, true);
    assert.deepEqual(h.calls, ['hide', 'press']);
    assert.deepEqual(h.presses, [
      { pid: SAFARI.pid, path: ['Format', 'Font', 'Bold'] },
    ]);
    assert.deepEqual(h.told, []);
  });

  test('a command no longer there is said once the panel has gone', async () => {
    const h = harness();
    h.native.press = false;
    const { view } = pushed(await h.search.open());
    const bold = rows(view.sections).find((row) => row.title === 'Bold');
    assert.ok(bold);
    assert.equal(done(await h.search.run(press(bold.id))).hide, true);
    assert.equal(h.told.length, 1);
    assert.equal(h.told[0].title, 'Couldn’t Use Menu Item');
    assert.match(h.told[0].body, /Format › Font › Bold/);
  });

  test('a command the app has turned off is refused, and nothing pressed', async () => {
    const h = harness();
    const { view } = pushed(await h.search.open());
    const undo = rows(view.sections).find((row) => row.title === 'Undo');
    assert.ok(undo);
    const result = done(await h.search.run(press(undo.id)));
    assert.equal(result.hide, false);
    assert.match(result.toast ?? '', /turned off/);
    assert.deepEqual(h.calls, []);
  });

  test('without Accessibility, nothing is read: one row asks for it', async () => {
    const h = harness();
    h.native.trusted = false;
    const { view } = pushed(await h.search.open());
    assert.deepEqual(
      rows(view.sections).map((row) => [row.id, row.actions]),
      [[MENU_ALLOW_ID, ['allow-accessibility']]],
    );
    assert.deepEqual(h.reads, []);
    assert.ok(h.search.has(MENU_ALLOW_ID));
    const result = done(
      await h.search.run(press(MENU_ALLOW_ID, 'allow-accessibility')),
    );
    assert.equal(result.hide, true);
    assert.deepEqual(h.calls, ['ask']);
  });

  test('Accessibility taken away after a list was shown: nothing is pressed', async () => {
    const h = harness();
    const { view } = pushed(await h.search.open());
    const bold = rows(view.sections).find((row) => row.title === 'Bold');
    assert.ok(bold);
    h.native.trusted = false;
    const result = done(await h.search.run(press(bold.id)));
    assert.equal(result.hide, false);
    assert.match(result.toast ?? '', /Accessibility/);
    assert.deepEqual(h.calls, []);
  });

  test('each row does only its own one thing', async () => {
    const h = harness();
    const { view } = pushed(await h.search.open());
    const bold = rows(view.sections).find((row) => row.title === 'Bold');
    assert.ok(bold);
    await assert.rejects(h.search.run(press(bold.id, 'allow-accessibility')));
    await assert.rejects(h.search.run(press(MENU_ALLOW_ID)));
    await assert.rejects(h.search.run(press('menu:99999')));
    assert.deepEqual(h.calls, []);
    // The ⌘K panel lists that one thing, on ↵.
    assert.deepEqual(h.search.actions({ kind: 'menu', itemId: bold.id }), [
      {
        id: 'press-menu-item',
        title: 'Use Menu Item',
        group: 'main',
        keywords: ['click', 'choose', 'press', 'run'],
        shortcut: '↵',
      },
    ]);
    assert.deepEqual(
      h.search
        .actions({ kind: 'menu', itemId: MENU_ALLOW_ID })
        .map(({ id }) => id),
      ['allow-accessibility'],
    );
  });

  test('the row asking for Accessibility is only there while it is shown', () => {
    const h = harness();
    assert.equal(h.search.has(MENU_ALLOW_ID), false);
    assert.equal(h.search.has(MENU_AGAIN_ID), false);
  });

  test('no app in front, or no native part, is said plainly', async () => {
    const h = harness();
    h.native.front = null;
    assert.equal(done(await h.search.open()).toast, 'No app is in front');
    const without = harness({ native: () => null });
    assert.match(
      done(await without.search.open()).toast ?? '',
      /isn’t available/,
    );
    const hidden = harness({ hidden: true });
    assert.match(
      done(await hidden.search.open()).toast ?? '',
      /isn’t available/,
    );
    assert.deepEqual(hidden.reads, []);
  });

  test('an app with no menus, or one whose read fails, is said', async () => {
    const h = harness();
    h.native.answer = async () => null;
    assert.equal(
      done(await h.search.open()).toast,
      'Safari has no menus to search',
    );
    h.native.answer = async () => {
      throw new Error('AX failed');
    };
    assert.equal(
      done(await h.search.open()).toast,
      'The menus of Safari couldn’t be read',
    );
  });

  test('a read that doesn’t answer in time is given up, and kept when it comes', async () => {
    const h = harness();
    let answer: (raw: unknown) => void = () => {};
    h.native.answer = () => new Promise((resolve) => (answer = resolve));
    const opening = h.search.open();
    await settle();
    h.timeOut();
    assert.match(done(await opening).toast ?? '', /took too long/);
    // It comes late, and the next time shows it at once.
    answer(TEXT_EDITOR);
    await settle();
    h.native.answer = () => new Promise(() => {});
    const { view } = pushed(await h.search.open());
    assert.ok(rows(view.sections).some((row) => row.title === 'Bold'));
  });
});

describe('what Menu Search keeps', () => {
  test('nothing is read as the launcher opens until it is first used', async () => {
    const h = harness();
    h.search.shown();
    h.search.shown();
    assert.deepEqual(h.reads, []);
    await h.search.open();
    h.search.clear();
    h.search.shown();
    assert.equal(h.reads.length, 2);
  });

  test('once used, nothing is read on opening without Accessibility', async () => {
    const h = harness();
    await h.search.open();
    h.native.trusted = false;
    h.search.shown();
    assert.equal(h.reads.length, 1);
  });

  test('kept by app and window: a list kept shows at once, then is replaced', async () => {
    const h = harness();
    await h.search.open();
    h.search.clear();
    // The app has added a command since.
    let answer: (raw: unknown) => void = () => {};
    h.native.answer = () => new Promise((resolve) => (answer = resolve));
    const { viewId, view } = pushed(await h.search.open());
    assert.ok(!rows(view.sections).some((row) => row.title === 'Strike'));
    assert.equal(h.reads.length, 2);
    answer({
      menus: [
        item('Format', {
          children: [item('Font', { children: [item('Strike')] })],
        }),
      ],
    });
    await settle();
    const patch = h.patches.at(-1);
    assert.equal(patch?.viewId, viewId);
    assert.equal(patch?.op, 'set-items');
    if (patch?.op !== 'set-items') return;
    assert.deepEqual(
      rows(patch.payload).map((row) => row.title),
      ['Strike'],
    );
    // And it is searched as it now is.
    assert.deepEqual(
      rows(await h.views.search(viewId, 'str')).map((row) => row.title),
      ['Strike'],
    );
  });

  test('another window of the same app is read afresh', async () => {
    const h = harness();
    await h.search.open();
    h.native.title = 'Downloads';
    let reached = false;
    h.native.answer = async () => {
      reached = true;
      return TEXT_EDITOR;
    };
    pushed(await h.search.open());
    assert.ok(reached);
  });

  test('a read under way is joined, never asked twice', async () => {
    const h = harness();
    let answer: (raw: unknown) => void = () => {};
    h.native.answer = () => new Promise((resolve) => (answer = resolve));
    await (async () => {
      const first = h.search.open();
      const second = h.search.open();
      await settle();
      answer(TEXT_EDITOR);
      pushed(await first);
      pushed(await second);
    })();
    assert.equal(h.reads.length, 1);
  });

  test('a command keeps its row id when its list is read again', async () => {
    const h = harness();
    const first = pushed(await h.search.open());
    const second = pushed(await h.search.open());
    const idOf = (sections: ViewSection[]) =>
      rows(sections).find((row) => row.title === 'Bold')?.id;
    assert.equal(idOf(first.view.sections), idOf(second.view.sections));
  });

  test('the rows handed out go as the panel hides; what was read stays', async () => {
    const h = harness();
    const { view } = pushed(await h.search.open());
    const bold = rows(view.sections).find((row) => row.title === 'Bold');
    assert.ok(bold && h.search.has(bold.id));
    h.search.clear();
    assert.equal(h.search.has(bold.id), false);
    h.native.answer = () => new Promise(() => {});
    pushed(await h.search.open());
  });

  test('the apps kept are those used most lately, no more', async () => {
    const h = harness();
    for (let n = 0; n <= MENU_CACHE_SIZE; n += 1) {
      h.native.front = { ...NOTES, pid: 1000 + n };
      await h.search.open();
    }
    // The first is no longer kept: its read is waited for again.
    h.native.front = { ...NOTES, pid: 1000 };
    h.native.answer = () => new Promise(() => {});
    const opening = h.search.open();
    await settle();
    h.timeOut();
    assert.match(done(await opening).toast ?? '', /took too long/);
    // The last is.
    h.native.front = { ...NOTES, pid: 1000 + MENU_CACHE_SIZE };
    pushed(await h.search.open());
  });

  test('Read the Menus Again reads an open list again', async () => {
    const h = harness();
    h.native.answer = async () => ({ ...TEXT_EDITOR, cut: true });
    const { view } = pushed(await h.search.open());
    assert.equal(rows(view.sections).at(-1)?.id, MENU_AGAIN_ID);
    assert.ok(h.search.has(MENU_AGAIN_ID));
    h.native.answer = async () => TEXT_EDITOR;
    const result = done(
      await h.search.run(press(MENU_AGAIN_ID, 'read-menus-again')),
    );
    assert.equal(result.hide, false);
    await settle();
    assert.equal(h.reads.length, 2);
    const patch = h.patches.at(-1);
    assert.equal(patch?.op, 'set-items');
    if (patch?.op !== 'set-items') return;
    assert.ok(!rows(patch.payload).some((row) => row.id === MENU_AGAIN_ID));
  });
});
