// SPDX-License-Identifier: GPL-3.0-or-later
// What is counted of the launcher's use, for a person who shares anonymous
// usage data: that the panel showed, that a row was run, that one of its
// views or its list of actions opened. It is counted here, in the service
// both launchers go through, so neither has to report anything and the two
// can't report differently.
//
// Only names from the catalogue's lists leave this file. A row's id is
// given only when it is one of Offlane's own (a tool, a command, one of
// macOS's settings panes), which are the same on every Mac; an app, a
// file, a quicklink, a script, a snippet or a copy is the person's, so only
// its kind is said. Nothing typed is read here, and searching counts
// nothing. No Electron import: what records an event is passed in.
import { type CommandId, ITEM_ACTIONS } from '../../shared/launcher/commands';
import type { RunResult } from '../../shared/launcher/types';
import {
  ITEM_IDS,
  type ItemKind,
  type LAUNCHER_KINDS,
  type UsageEventName,
  type UsageParams,
} from '../../shared/usage/catalogue';

/** Which launcher's screen is attached: the one the app draws, or the
 *  native one. */
export type LauncherKind = (typeof LAUNCHER_KINDS)[number];

/** What a row is counted as: its kind, and its id where that names nothing
 *  of the person's. */
export type CountedItem = UsageParams<'launcher_item_run'>;

type View = UsageParams<'launcher_view_opened'>['view'];
type Via = UsageParams<'launcher_shown'>['via'];

/** The kind of a row whose id isn't one of Offlane's own, by how its id
 *  begins. The rest of such an id is never looked at. */
const KIND_BY_PREFIX: readonly (readonly [prefix: string, kind: ItemKind])[] = [
  ['tool:', 'tool'],
  ['command:', 'command'],
  ['setting:', 'setting'],
  ['app:', 'app'],
  ['quicklink:', 'quicklink'],
  ['script:', 'script'],
  ['file:', 'file'],
  // One of the folders everyone has, by name: a folder like any other.
  ['folder:', 'file'],
  // What Offlane made is a file like any other.
  ['output:', 'file'],
  ['clip:', 'clip'],
];

/**
 * What a row is counted as. Its id is given only if it is on the
 * catalogue's list, whole: anything else, however it begins, gives its kind
 * alone, so an app's path, a file's or a quicklink's name never goes.
 */
export function countedItem(itemId: unknown): CountedItem {
  if (typeof itemId !== 'string') return { item_kind: 'other' };
  const listed = ITEM_IDS.get(itemId);
  if (listed) return { item_kind: listed, item_id: itemId };
  const found = KIND_BY_PREFIX.find(([prefix]) => itemId.startsWith(prefix));
  return { item_kind: found?.[1] ?? 'other' };
}

/** Actions that change how a row is listed, and run nothing: they aren't
 *  counted as the row being run. */
const LISTING_ACTIONS: ReadonlySet<string> = new Set([
  'set-alias',
  'set-hotkey',
  'copy-deep-link',
  'pin',
  'unpin',
  'hide-item',
  'reset-ranking',
]);

/** Whether doing `action` to a row is running it. */
export const isRun = (action: unknown): boolean =>
  typeof action === 'string' && !LISTING_ACTIONS.has(action);

/** The commands that open one of the views that are counted, each with the
 *  view's name. A form (a new quicklink, a new timer) isn't one. */
const VIEW_BY_COMMAND: Partial<Record<CommandId, View>> = {
  'command:clipboard-history': 'clipboard-history',
  'command:search-snippets': 'snippets',
  'command:edit-quicklinks': 'quicklinks',
  'command:quicklink-library': 'quicklinks',
  'command:timers': 'timers',
  'command:calc-history': 'calc-history',
};

/**
 * The view that opened when `action` was done to a row, or null: only for
 * one of the commands above, run as ↵ runs it, that answered with a view.
 * Another action on the same row (its alias, its hotkey) opens a form,
 * which isn't the view.
 */
export function viewOpened(
  itemId: unknown,
  action: unknown,
  result: Pick<RunResult, 'kind'>,
): View | null {
  if (result.kind !== 'push' || typeof itemId !== 'string') return null;
  if (action !== ITEM_ACTIONS.command[0]) return null;
  if (!Object.hasOwn(VIEW_BY_COMMAND, itemId)) return null;
  return VIEW_BY_COMMAND[itemId as CommandId] ?? null;
}

/** Where files given to the launcher came from, as far as it matters to
 *  why the panel then showed. */
export type GivenVia = 'drop' | 'dock' | 'app';

/** How long after files were given a show is taken to be because of them. */
export const GIVEN_MS = 2_000;

/**
 * Why the panel showed, as far as the service can tell. A screen doesn't
 * say why it shows its panel, so only two reasons are known: files were
 * given a moment ago from the Dock, or from the main window. Any other
 * show is counted as the hotkey's, which is how the panel is nearly always
 * opened.
 */
export function shownVia(
  given: { via: GivenVia; at: number } | null,
  now: number,
): Via {
  if (given && now >= given.at && now - given.at <= GIVEN_MS) {
    if (given.via === 'dock') return 'dock';
    if (given.via === 'app') return 'window';
  }
  return 'hotkey';
}

/** What counting needs: somewhere to record an event, the time in view to
 *  keep, and which launcher's screen is attached now. */
export type LauncherUsageDeps = {
  /** Records an event. It is dropped there unless the person shares usage
   *  data, and if the catalogue doesn't list it as given. */
  record: <N extends UsageEventName>(
    name: N,
    params: UsageParams<N>,
    from: { face: LauncherKind },
  ) => unknown;
  /** The panel was shown or hidden: time in view counts while it shows. */
  panel: (shown: boolean) => void;
  /** Which launcher's screen is attached, or null with none: nothing is
   *  counted then, as nothing was on screen. */
  face: () => LauncherKind | null;
  now?: () => number;
};

/** The launcher's use, as the service says it happened. */
export type LauncherUsage = {
  /** The panel showed. */
  shown(): void;
  /** The panel hid, or went with its screen or with the launcher. */
  hidden(): void;
  /** Files were given to the launcher to hold. */
  given(via: GivenVia): void;
  /** A row was run from the panel, and this is what came of it. */
  ran(request: unknown, result: RunResult): void;
  /** An item's hotkey was pressed, and this came of it. */
  pressed(itemId: string, result: RunResult): void;
  /** A row's actions were listed, for ⌘K. */
  actions(request: unknown): void;
};

const field = (request: unknown, name: string): unknown =>
  typeof request === 'object' && request !== null
    ? (request as Record<string, unknown>)[name]
    : undefined;

/**
 * Counts the launcher's use. Without `deps` nothing is counted. Nothing
 * here throws or is waited for: counting never gets in the launcher's way.
 */
export function createLauncherUsage(
  deps: LauncherUsageDeps | null | undefined,
): LauncherUsage {
  const now = deps?.now ?? Date.now;
  let showing = false;
  let lastGiven: { via: GivenVia; at: number } | null = null;
  // The row whose actions were last counted as opened. They are listed
  // again as their filter is typed, which must count nothing more.
  let actionsOf: string | null = null;

  const count = <N extends UsageEventName>(name: N, params: UsageParams<N>) => {
    if (!deps) return;
    try {
      const face = deps.face();
      if (face === null) return;
      Promise.resolve(deps.record(name, params, { face })).catch(() => {});
    } catch {
      // Never the launcher's trouble.
    }
  };

  const panel = (shown: boolean) => {
    try {
      deps?.panel(shown);
    } catch {
      // Never the launcher's trouble.
    }
  };

  return {
    shown() {
      actionsOf = null;
      // Said twice for one show, it is still one show.
      if (showing || !deps) return;
      let attached = false;
      try {
        attached = deps.face() !== null;
      } catch {
        // No screen that can be asked is no screen.
      }
      if (!attached) return;
      showing = true;
      count('launcher_shown', { via: shownVia(lastGiven, now()) });
      lastGiven = null;
      panel(true);
    },

    hidden() {
      actionsOf = null;
      lastGiven = null;
      if (!showing) return;
      showing = false;
      panel(false);
    },

    given(via) {
      lastGiven = { via, at: now() };
    },

    ran(request, result) {
      actionsOf = null;
      // Only asked to press again: nothing was run yet.
      if (result.kind === 'done' && result.confirm) return;
      const itemId = field(request, 'itemId');
      const action = field(request, 'action');
      if (isRun(action)) count('launcher_item_run', countedItem(itemId));
      const view = viewOpened(itemId, action, result);
      if (view) count('launcher_view_opened', { view });
    },

    pressed(itemId, result) {
      // With no panel there is no row; a view it opens is still a view.
      const view = viewOpened(itemId, ITEM_ACTIONS.command[0], result);
      if (view) count('launcher_view_opened', { view });
    },

    actions(request) {
      const itemId = field(request, 'itemId');
      if (typeof itemId !== 'string' || itemId === actionsOf) return;
      actionsOf = itemId;
      count('launcher_actions_opened', {
        item_kind: countedItem(itemId).item_kind,
      });
    },
  };
}
