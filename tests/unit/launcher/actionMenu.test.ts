// SPDX-License-Identifier: GPL-3.0-or-later
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  foldActions,
  MENU_START,
  menuKey,
  type MenuState,
  OPEN_WITH,
} from '../../../shared/launcher/actionMenu';
import { describeActions } from '../../../shared/launcher/commands';
import type { ActionDescriptor } from '../../../shared/launcher/types';
import { filterActions } from '../../../src/launcher/ordered';

const TOOLS = [
  { id: 'trim-video', name: 'Trim Video' },
  { id: 'compress-video', name: 'Compress Video' },
  { id: 'video-to-gif', name: 'Video to GIF' },
];

/** A file's actions, as the service lists them: in one list. */
const fileActions = (tools = TOOLS) =>
  describeActions({ kind: 'file', itemId: 'file:/a.mov' }, tools);

const titles = (actions: readonly ActionDescriptor[]) =>
  actions.map(({ title }) => title);

describe('the ⌘K menu’s sub-menu', () => {
  test('several tools fold into Open With, where the first of them was', () => {
    const flat = fileActions();
    const folded = foldActions(flat);
    const first = flat.findIndex(({ id }) => id === 'open-in-tool');
    assert.equal(folded.length, flat.length - TOOLS.length + 1);
    assert.equal(folded[first].title, OPEN_WITH);
    assert.equal(folded[first].group, 'tools');
    assert.deepEqual(
      folded[first].submenu?.map(({ id, title, toolId }) => [
        id,
        title,
        toolId,
      ]),
      TOOLS.map(({ id, name }) => ['open-in-tool', `Open in ${name}`, id]),
    );
    // Everything else is where it was, in the order it had.
    assert.deepEqual(
      titles(folded.filter((action) => !action.submenu)),
      titles(flat.filter(({ id }) => id !== 'open-in-tool')),
    );
  });

  test('is one level deep: nothing inside one holds another', () => {
    const [parent] = foldActions(fileActions()).filter(
      (action) => action.submenu,
    );
    for (const inside of parent.submenu ?? []) {
      assert.equal('submenu' in inside, false);
    }
    // Folded again, nothing changes: there is one row left to fold.
    const once = foldActions(fileActions());
    assert.deepEqual(foldActions(once), once);
  });

  test('one tool alone, or none, stays as it was', () => {
    const one = fileActions(TOOLS.slice(0, 1));
    assert.deepEqual(foldActions(one), one);
    const none = describeActions({
      kind: 'command',
      itemId: 'command:history',
      id: 'command:history',
    });
    assert.deepEqual(foldActions(none), none);
  });
});

describe('the keys in the open menu', () => {
  const actions = foldActions(fileActions());
  const parent = actions.findIndex((action) => action.submenu);
  const onParent: MenuState = { selected: parent, open: false, sub: 0 };
  const opened: MenuState = { selected: parent, open: true, sub: 0 };

  test('↓ and ↑ move, and stop at the ends', () => {
    const down = menuKey(MENU_START, 'ArrowDown', actions);
    assert.deepEqual(down.state, { selected: 1, open: false, sub: 0 });
    assert.equal(menuKey(MENU_START, 'ArrowUp', actions).state.selected, 0);
    const last = { ...MENU_START, selected: actions.length - 1 };
    assert.equal(
      menuKey(last, 'ArrowDown', actions).state.selected,
      actions.length - 1,
    );
  });

  test('→ opens the selected row’s sub-menu, at its first row', () => {
    const step = menuKey(onParent, 'ArrowRight', actions);
    assert.deepEqual(step, { handled: true, state: opened });
  });

  test('← closes it, back on the row it came from', () => {
    const inside = menuKey(opened, 'ArrowDown', actions).state;
    assert.deepEqual(inside, { selected: parent, open: true, sub: 1 });
    const step = menuKey(inside, 'ArrowLeft', actions);
    assert.deepEqual(step, { handled: true, state: onParent });
  });

  test('→ on a row with none, and ← with none open, are left to the field', () => {
    for (const key of ['ArrowRight', 'ArrowLeft'] as const) {
      const step = menuKey(MENU_START, key, actions);
      assert.equal(step.handled, false, key);
      assert.deepEqual(step.state, MENU_START, key);
    }
    // → again inside an open one goes no deeper.
    const deeper = menuKey(opened, 'ArrowRight', actions);
    assert.equal(deeper.handled, false);
    assert.deepEqual(deeper.state, opened);
  });

  test('↓ and ↑ inside one stay inside it', () => {
    const count = actions[parent].submenu?.length ?? 0;
    let state = opened;
    for (let n = 0; n < count + 2; n += 1) {
      state = menuKey(state, 'ArrowDown', actions).state;
    }
    assert.deepEqual(state, { selected: parent, open: true, sub: count - 1 });
    assert.equal(menuKey(opened, 'ArrowUp', actions).state.sub, 0);
  });

  test('↵ opens a sub-menu, runs what is selected inside it, or runs a row', () => {
    const open = menuKey(onParent, 'Enter', actions);
    assert.deepEqual(open, { handled: true, state: opened });
    const inside = menuKey({ ...opened, sub: 2 }, 'Enter', actions);
    assert.equal(inside.run?.toolId, 'video-to-gif');
    const row = menuKey(MENU_START, 'Enter', actions);
    assert.equal(row.run?.id, 'open');
    // The row that holds a sub-menu is never the one run.
    assert.equal(open.run, undefined);
  });

  test('Esc closes the sub-menu first, then the menu', () => {
    const first = menuKey(opened, 'Escape', actions);
    assert.deepEqual(first, { handled: true, state: onParent });
    const second = menuKey(first.state, 'Escape', actions);
    assert.equal(second.close, true);
  });

  test('a state past the rows, or open on a row with none, is brought back', () => {
    const past = menuKey({ selected: 99, open: true, sub: 99 }, 'ArrowUp', [
      actions[0],
      actions[1],
    ]);
    assert.deepEqual(past.state, { selected: 0, open: false, sub: 0 });
    const stale = menuKey(
      { selected: 0, open: true, sub: 3 },
      'Enter',
      actions,
    );
    assert.equal(stale.run?.id, 'open');
    assert.equal(menuKey(MENU_START, 'Enter', []).close, true);
  });
});

describe('typing in the open menu', () => {
  const actions = fileActions();

  test('filters every action as one list, those in a sub-menu too', () => {
    assert.deepEqual(titles(filterActions(actions, 'gif')), [
      'Open in Video to GIF',
    ]);
  });

  test('best first: a name that starts with it before one that holds it', () => {
    const found = titles(filterActions(actions, 'open'));
    assert.equal(found[0], 'Open');
    assert.deepEqual(
      found.slice(1),
      TOOLS.map(({ name }) => `Open in ${name}`),
    );
  });

  test('equal ones as the menu has them, and what can’t be undone last', () => {
    assert.deepEqual(titles(filterActions(actions, 'copy')), [
      'Copy File',
      'Copy Path',
      'Copy Name',
    ]);
    // "Move to Trash" matches "t" at a word's start, yet stays last.
    const found = titles(filterActions(actions, 't'));
    assert.equal(found.at(-1), 'Move to Trash');
    assert.ok(found.length > 1);
  });

  test('by its other words, and the new actions by theirs', () => {
    assert.deepEqual(titles(filterActions(actions, 'bin')), ['Move to Trash']);
    const command = describeActions({
      kind: 'command',
      itemId: 'command:history',
      id: 'command:history',
    });
    assert.deepEqual(titles(filterActions(command, 'link')), [
      'Copy Deep Link',
    ]);
    assert.deepEqual(titles(filterActions(command, 'disable')), [
      'Disable Command',
    ]);
    assert.deepEqual(titles(filterActions(command, 'turn off')), [
      'Disable Command',
    ]);
  });
});
