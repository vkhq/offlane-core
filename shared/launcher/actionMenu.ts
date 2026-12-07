// SPDX-License-Identifier: GPL-3.0-or-later
// The ⌘K menu's sub-menus: which actions are folded into one, and what the
// keys do while the menu is open. A sub-menu is one level deep. Typing in
// the menu filters every action as one list, so sub-menus are there only
// while nothing is typed, and → and ← are free to open and close them. No
// Electron, Node or React imports: every face moves through the menu by
// these rules.
import type { ActionDescriptor, SubAction } from './types';

/** What the sub-menu of tools a file opens in is called. */
export const OPEN_WITH = 'Open With';

/** The fewest tools worth a sub-menu: one alone stays where it was. */
const MIN_FOLDED = 2;

/**
 * The actions as a face that draws sub-menus lists them: the tools
 * something can be opened in, when there are several, folded into Open
 * With, where the first of them was. Everything else stays as given. The
 * row that holds a sub-menu is never run itself.
 */
export function foldActions(
  actions: readonly ActionDescriptor[],
): ActionDescriptor[] {
  const tools = actions.filter(({ id }) => id === 'open-in-tool');
  if (tools.length < MIN_FOLDED) return [...actions];
  const first = actions.indexOf(tools[0]);
  const parent: ActionDescriptor = {
    id: 'open-in-tool',
    title: OPEN_WITH,
    group: tools[0].group,
    keywords: ['tool', 'open in'],
    submenu: tools.map(({ submenu: _none, ...tool }): SubAction => tool),
  };
  return actions.flatMap((action, place) =>
    place === first ? [parent] : action.id === 'open-in-tool' ? [] : [action],
  );
}

/** Where the selection is in the open menu. */
export interface MenuState {
  /** The row selected in the menu itself. */
  selected: number;
  /** Whether that row's sub-menu is open. */
  open: boolean;
  /** The row selected in the sub-menu, while it is open. */
  sub: number;
}

/** The menu as it opens: its first row, no sub-menu. */
export const MENU_START: MenuState = { selected: 0, open: false, sub: 0 };

/** The keys the menu takes, by the names a key press has. */
export type MenuKey =
  | 'ArrowUp'
  | 'ArrowDown'
  | 'ArrowRight'
  | 'ArrowLeft'
  | 'Enter'
  | 'Escape';

/** What a key did. */
export interface MenuStep {
  state: MenuState;
  /** The key was the menu's. One that wasn't (→ on a row with no sub-menu)
   *  is left to the field typed in. */
  handled: boolean;
  /** The action to run now. */
  run?: SubAction;
  /** The menu is to close. */
  close?: boolean;
}

const clamp = (at: number, length: number) =>
  Math.max(0, Math.min(at, length - 1));

/**
 * What a key does in the open menu. ↓ and ↑ move, stopping at the ends, in
 * the sub-menu while one is open. → opens the selected row's sub-menu, and
 * ↵ does too; ← closes it, as Esc does, back to the row it came from. ↵
 * anywhere else runs what is selected, and Esc with no sub-menu open closes
 * the menu. A state that points past the rows (they changed underneath)
 * is brought back inside them first.
 */
export function menuKey(
  state: MenuState,
  key: MenuKey,
  actions: readonly ActionDescriptor[],
): MenuStep {
  if (actions.length === 0) {
    return { state: MENU_START, handled: key === 'Escape', close: true };
  }
  const selected = clamp(state.selected, actions.length);
  const row = actions[selected];
  const inside = row.submenu ?? [];
  const open = state.open && inside.length > 0;
  const at: MenuState = {
    selected,
    open,
    sub: open ? clamp(state.sub, inside.length) : 0,
  };
  const closed: MenuState = { selected, open: false, sub: 0 };
  switch (key) {
    case 'ArrowDown':
    case 'ArrowUp': {
      const by = key === 'ArrowDown' ? 1 : -1;
      return {
        handled: true,
        state: open
          ? { ...at, sub: clamp(at.sub + by, inside.length) }
          : { ...closed, selected: clamp(selected + by, actions.length) },
      };
    }
    case 'ArrowRight':
      return !open && inside.length > 0
        ? { handled: true, state: { selected, open: true, sub: 0 } }
        : { handled: false, state: at };
    case 'ArrowLeft':
      return open
        ? { handled: true, state: closed }
        : { handled: false, state: at };
    case 'Enter':
      if (open) return { handled: true, state: at, run: inside[at.sub] };
      if (inside.length > 0) {
        return { handled: true, state: { selected, open: true, sub: 0 } };
      }
      return { handled: true, state: at, run: row };
    case 'Escape':
      return open
        ? { handled: true, state: closed }
        : { handled: true, state: at, close: true };
  }
}
