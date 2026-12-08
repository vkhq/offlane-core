// SPDX-License-Identifier: GPL-3.0-or-later
// Dismiss All Notifications: the notifications on screen are closed one by
// one, by pressing each one's own close action in Notification Center
// through Accessibility. Which element is a notification, which action
// closes it, and whether the tree is laid out as expected are decided here,
// from the tree the native part read; it is checked on every macOS the
// person runs, and where it isn't as expected nothing is pressed. No
// Electron, Node or React imports, so every face and the unit tests load it.
import type { SwitchStatus } from './lastWindow';

/** The command that dismisses them. */
export const DISMISS_NOTIFICATIONS_COMMAND = {
  id: 'command:dismiss-notifications',
  title: 'Dismiss All Notifications',
  keywords: ['clear', 'close', 'banners', 'alerts', 'notification centre'],
} as const;

/** One element of Notification Center's tree, as the native part read it. */
export interface AxNode {
  role: string;
  subrole: string;
  description: string;
  /** Its actions' names, as macOS gives them: "AXPress", or for one of
   *  the app's own, "Name:Close\nTarget:0x0\nSelector:(null)". */
  actions: string[];
  children: AxNode[];
}

/** Its windows, each a tree. */
export interface AxTree {
  windows: AxNode[];
}

/** The most elements read, deepest first left out. */
const MAX_NODES = 1000;
const MAX_DEPTH = 16;
const MAX_TEXT = 1000;

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.length <= MAX_TEXT ? value : null;

/** The tree the native part read, checked: null for anything else. */
export function readAxTree(value: unknown): AxTree | null {
  if (!value || typeof value !== 'object') return null;
  const { windows } = value as Record<string, unknown>;
  if (!Array.isArray(windows)) return null;
  let count = 0;
  const node = (raw: unknown, depth: number): AxNode | null => {
    count += 1;
    if (count > MAX_NODES || depth > MAX_DEPTH) return null;
    if (!raw || typeof raw !== 'object') return null;
    const one = raw as Record<string, unknown>;
    const role = text(one.role);
    const subrole = text(one.subrole);
    const description = text(one.description);
    if (role === null || subrole === null || description === null) return null;
    if (!Array.isArray(one.actions) || !Array.isArray(one.children)) {
      return null;
    }
    const actions = one.actions.map(text);
    if (actions.some((name) => name === null)) return null;
    const children: AxNode[] = [];
    for (const child of one.children) {
      const checked = node(child, depth + 1);
      if (!checked) return null;
      children.push(checked);
    }
    return {
      role,
      subrole,
      description,
      actions: actions as string[],
      children,
    };
  };
  const checked: AxNode[] = [];
  for (const window of windows) {
    const one = node(window, 0);
    if (!one) return null;
    checked.push(one);
  }
  return { windows: checked };
}

/** An action's own name: "Close" for "Name:Close\nTarget:…", or the
 *  name as it is for one of macOS's ("AXPress"). */
export function actionName(raw: string): string {
  const named = /^Name:(.*?)(?:\nTarget:|$)/s.exec(raw);
  return (named ? named[1] : raw).trim();
}

/** Whether an element is a notification, or a stack of them: macOS 13
 *  and later give each a subrole of its own. */
const isNotification = (node: AxNode) =>
  node.role === 'AXGroup' && node.subrole.startsWith('AXNotificationCenter');

// The actions that close a notification, or every one of a stack, as
// macOS names them in English. Another language's names aren't known, and
// there nothing is pressed.
const CLEAR_ALL = new Set(['clear all']);
const CLOSE = new Set(['close']);

/** What to do next: press one action, nothing as there is nothing to
 *  dismiss, or nothing as the tree isn't laid out as expected. */
export type DismissStep =
  | { kind: 'press'; path: number[]; action: string }
  | { kind: 'none' }
  | { kind: 'unknown' };

/**
 * The next action to press. A stack's Clear All is pressed before any of
 * its notifications' Close; each window's first notification goes first.
 * A path is the window's place, then each child's place below it.
 */
export function nextDismissal(tree: AxTree): DismissStep {
  let seen = false;
  const find = (
    node: AxNode,
    path: number[],
  ): Extract<DismissStep, { kind: 'press' }> | null => {
    if (isNotification(node)) {
      seen = true;
      const named = (names: Set<string>) =>
        node.actions.find((raw) => names.has(actionName(raw).toLowerCase()));
      const action = named(CLEAR_ALL) ?? named(CLOSE);
      if (action) return { kind: 'press', path, action };
    }
    for (const [place, child] of node.children.entries()) {
      const found = find(child, [...path, place]);
      if (found) return found;
    }
    return null;
  };
  for (const [place, window] of tree.windows.entries()) {
    const found = find(window, [place]);
    if (found) return found;
  }
  // Notifications with nothing known to close them: a macOS laid out
  // otherwise, or named in another language.
  return seen ? { kind: 'unknown' } : { kind: 'none' };
}

/** The most actions pressed in one go, and the pause after each, in ms,
 *  for Notification Center to move the rest up. */
export const MAX_DISMISSALS = 60;
export const DISMISS_PAUSE_MS = 250;

/** What is said where macOS lays notifications out in a way not known. */
export const NOTIFICATIONS_UNKNOWN =
  'Notifications can’t be dismissed on this version of macOS, or in this language';

/** What is said where the native part can't read Notification Center. */
export const CANT_DISMISS = 'Notifications can’t be dismissed on this Mac';

/**
 * How it stands, for its row in Settings: only once it is turned on is
 * anything said. `unknown` is whether the last look at this macOS found
 * notifications laid out in a way not known: it is turned off with that.
 */
export function dismissStatus(
  on: boolean,
  trusted: boolean,
  canRead: boolean,
  unknown: boolean,
): SwitchStatus {
  if (!on) return { missing: [] };
  if (!canRead) return { missing: [], problem: CANT_DISMISS };
  return {
    missing: trusted ? [] : ['accessibility'],
    ...(unknown && { problem: NOTIFICATIONS_UNKNOWN }),
  };
}
