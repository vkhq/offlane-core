// SPDX-License-Identifier: GPL-3.0-or-later
// What can be done to an app beyond opening it: hidden, quit, quit by
// force, or quit and opened again while it runs, and what its hotkey does
// when pressed. Only the rules are here: which actions an app has as it is
// now, and what a press means. No Electron, Node or React imports, so every
// face and the unit tests load it.
import { cameWithMac } from './leftovers';
import type { ActionId } from './types';

/** An app that is running, as macOS lists it. */
export interface RunningApp {
  pid: number;
  /** Its bundle id; empty for the rare app with none. */
  bundleId: string;
  /** Its .app bundle; empty where macOS doesn't say. */
  path: string;
  /** Hidden, as ⌘H hides it. */
  hidden: boolean;
  /** The app in front. */
  front: boolean;
}

/** How an installed app is now. */
export type AppRunState =
  | { running: false }
  | {
      running: true;
      /** Every copy of it that runs: there may be several. */
      pids: number[];
      /** Whether all of them are hidden. */
      hidden: boolean;
      /** Whether one of them is the app in front. */
      front: boolean;
    };

/** An installed app, as far as these rules need it. */
export interface AppIdentity {
  /** Its bundle id, or its path where it has none (as the app list has it). */
  bundleId: string;
  path: string;
}

/**
 * How an app is now, given everything that runs. It is found by its bundle
 * id, and one with none by where it is. Checked, as the list comes from
 * outside: an entry that isn't one is passed over.
 */
export function runStateOf(app: AppIdentity, running: unknown): AppRunState {
  const mine = (Array.isArray(running) ? running : []).filter(
    (one): one is RunningApp =>
      isRunningApp(one) &&
      (one.bundleId ? one.bundleId === app.bundleId : one.path === app.path),
  );
  if (mine.length === 0) return { running: false };
  return {
    running: true,
    pids: mine.map(({ pid }) => pid),
    hidden: mine.every(({ hidden }) => hidden),
    front: mine.some(({ front }) => front),
  };
}

export function isRunningApp(value: unknown): value is RunningApp {
  if (!value || typeof value !== 'object') return false;
  const one = value as Record<string, unknown>;
  return (
    Number.isSafeInteger(one.pid) &&
    (one.pid as number) > 0 &&
    typeof one.bundleId === 'string' &&
    typeof one.path === 'string' &&
    typeof one.hidden === 'boolean' &&
    typeof one.front === 'boolean'
  );
}

/** The actions only an app that runs has. */
export const RUNNING_APP_ACTIONS = [
  'hide-app',
  'quit-app',
  'restart-app',
  'force-quit-app',
] as const satisfies readonly ActionId[];

export type RunningAppAction = (typeof RUNNING_APP_ACTIONS)[number];

export const isRunningAppAction = (id: string): id is RunningAppAction =>
  (RUNNING_APP_ACTIONS as readonly string[]).includes(id);

/** Finder: the Mac is hard to use without it, so it is never quit for
 *  good, only quit and opened again. */
export const FINDER_BUNDLE_ID = 'com.apple.finder';

/**
 * Whether an app has an action as it is now. One that isn't running has
 * none of those for a running app; one that is hidden already can't be
 * hidden; Finder is never quit, by force or otherwise; and Offlane's own
 * app (`own`) is left alone, as quitting it would quit what is asking.
 * Removing it is never offered for one that came with macOS, nor for
 * Offlane's own; App Remover looks closer as it is asked for. Every other
 * action is the app's whatever it is doing.
 */
export function appOffers(
  id: ActionId,
  app: AppIdentity,
  state: AppRunState,
  own = '',
): boolean {
  if (id === 'remove-app') {
    return !cameWithMac(app) && !(own !== '' && app.bundleId === own);
  }
  if (!isRunningAppAction(id)) return true;
  if (!state.running || (own !== '' && app.bundleId === own)) return false;
  if (id === 'hide-app') return !state.hidden;
  if (app.bundleId === FINDER_BUNDLE_ID) return id === 'restart-app';
  return true;
}

/** The actions an app has as it is now, of `all`, in their order. */
export const appActions = (
  all: readonly ActionId[],
  app: AppIdentity,
  state: AppRunState,
  own = '',
): ActionId[] => all.filter((id) => appOffers(id, app, state, own));

/** What an app's hotkey does: opens it (bringing it to the front if it
 *  runs), shows it or hides it if it is in front, or only hides it. */
export const HOTKEY_MODES = ['open', 'toggle', 'hide'] as const;

export type HotkeyMode = (typeof HOTKEY_MODES)[number];

export const isHotkeyMode = (value: unknown): value is HotkeyMode =>
  (HOTKEY_MODES as readonly unknown[]).includes(value);

/** Each, as the form that sets a hotkey names it. */
export const HOTKEY_MODE_TITLES: Record<HotkeyMode, string> = {
  open: 'Open',
  toggle: 'Show or Hide',
  hide: 'Hide',
};

/** Whether an item's hotkey can do anything but run it: only an app's. */
export const hasHotkeyMode = (itemId: string) => itemId.startsWith('app:');

/**
 * What a press of an app's hotkey does now. Open always opens. Toggle
 * hides the app if it is in front and showing, and otherwise opens it,
 * which starts it, shows it if hidden and brings it forward. Hide hides it
 * if it runs and shows, and otherwise does nothing: it never starts an app
 * to hide it.
 */
export function hotkeyDoes(
  mode: HotkeyMode,
  state: AppRunState,
): 'open' | 'hide' | 'nothing' {
  const showing = state.running && !state.hidden;
  if (mode === 'open') return 'open';
  if (mode === 'toggle') return showing && state.front ? 'hide' : 'open';
  return showing ? 'hide' : 'nothing';
}
