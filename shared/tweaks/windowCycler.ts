// SPDX-License-Identifier: GPL-3.0-or-later
// Window Cycler's rules. Hold ⌥ and press Tab: an overlay shows every open
// window, the one used before this one selected. Each Tab moves on, ⇧ goes
// back, and letting go of ⌥ brings the selected window to the front. ⌥`
// does the same with the front app's own windows. A quick ⌥Tab, let go of
// before the overlay has shown, goes straight back to the window used
// before, without it showing at all. ⌥Esc, while it shows, closes it and
// switches to nothing.
//
// What happens as the keys go down, as ⌥ is let go of and as the windows
// are read is one pure step (cycleStep), so the tweak only carries out what
// it says.
//
// No imports beyond types, so the core, the app's pages and the tests all
// load it.
import type { SwallowRule } from '../input/rules';
import type { OverlayView, OverlayWindow } from '../launcher/overlay';

/** Virtual key codes, which are the same whatever the keyboard layout. */
export const TAB_KEY = 48;
/** The key left of 1 on most keyboards: ` on a US one. */
export const GRAVE_KEY = 50;
export const ESCAPE_KEY = 53;

/** The id of its overlay. */
export const CYCLER_OVERLAY_ID = 'window-cycler';

/** How long ⌥ is held after the first Tab before the overlay shows: a
 *  quicker switch never shows it, so the screen doesn't flash. */
export const SHOW_AFTER_MS = 150;

/** How often whether ⌥ is still held is read while the cycler is open. The
 *  tap says nothing of a modifier let go of, and a read is cheap. */
export const RELEASE_POLL_MS = 25;

/** The most windows the overlay shows, as it takes no more rows: the ones
 *  used least lately are left out. */
export const MAX_CYCLER_WINDOWS = 50;

/** How long the overlay stays at most, should the core never take it
 *  away: it is shown again with every Tab. */
export const CYCLER_OVERLAY_MS = 60_000;

/** The ids of its rules. */
export const CYCLER_RULES = {
  next: 'next',
  back: 'back',
  appNext: 'app-next',
  appBack: 'app-back',
  cancel: 'cancel',
} as const;

/** Which windows are cycled through: every one, or the front app's. */
export type CyclerScope = 'all' | 'app';

/** What one of its keys means. */
export type CyclerKey =
  | { type: 'press'; scope: CyclerScope; back: boolean }
  | { type: 'cancel' };

export interface CyclerOptions {
  /** Whether ⌥` cycles the front app's windows. Off, ⌥` types as it
   *  always has, which on some layouts starts an accented letter. */
  appKey: boolean;
}

/** Its settings, from what Tweaks keeps: ⌥` is on unless turned off. */
export function readCyclerOptions(values: unknown): CyclerOptions {
  const appKey =
    typeof values === 'object' && values !== null
      ? (values as Record<string, unknown>).appKey
      : undefined;
  return { appKey: appKey !== false };
}

/**
 * The keys it keeps from the apps: ⌥Tab and ⌥⇧Tab always, ⌥` and ⌥⇧` if
 * that is on, and ⌥Esc only while it is open, so that ⌥Esc means what it
 * always has the rest of the time. Each only with exactly those modifiers.
 */
export function cyclerRules(
  options: CyclerOptions,
  open: boolean,
): SwallowRule[] {
  const rules: SwallowRule[] = [
    { id: CYCLER_RULES.next, key: TAB_KEY, mods: ['opt'] },
    { id: CYCLER_RULES.back, key: TAB_KEY, mods: ['opt', 'shift'] },
  ];
  if (options.appKey) {
    rules.push(
      { id: CYCLER_RULES.appNext, key: GRAVE_KEY, mods: ['opt'] },
      { id: CYCLER_RULES.appBack, key: GRAVE_KEY, mods: ['opt', 'shift'] },
    );
  }
  if (open)
    rules.push({ id: CYCLER_RULES.cancel, key: ESCAPE_KEY, mods: ['opt'] });
  return rules;
}

/** What a rule's id means as its key goes down; null for any other. */
export function cyclerKeyOf(ruleId: string): CyclerKey | null {
  switch (ruleId) {
    case CYCLER_RULES.next:
      return { type: 'press', scope: 'all', back: false };
    case CYCLER_RULES.back:
      return { type: 'press', scope: 'all', back: true };
    case CYCLER_RULES.appNext:
      return { type: 'press', scope: 'app', back: false };
    case CYCLER_RULES.appBack:
      return { type: 'press', scope: 'app', back: true };
    case CYCLER_RULES.cancel:
      return { type: 'cancel' };
    default:
      return null;
  }
}

/** A window as the cycler knows it: the numbers the system gives it and
 *  its app, and the order they come in. */
export interface CycledWindow {
  id: number;
  pid: number;
}

/**
 * The windows cycled through, from every window by last use (the one in
 * front first): all of them, or only those of the app in front. Where
 * macOS doesn't say which app is in front, the front window's app is. No
 * more than the overlay shows.
 */
export function cyclerWindows<T extends CycledWindow>(
  byUse: readonly T[],
  scope: CyclerScope,
  frontPid: number | null,
): T[] {
  if (scope === 'all') return byUse.slice(0, MAX_CYCLER_WINDOWS);
  const pid = frontPid ?? byUse[0]?.pid;
  if (pid === undefined) return [];
  return byUse
    .filter((window) => window.pid === pid)
    .slice(0, MAX_CYCLER_WINDOWS);
}

/** A window in the overlay, as the tweak gives it. */
export interface CyclerItem extends CycledWindow {
  title: string;
  detail: string;
  /** The key of its picture or its app's icon, if it has one. */
  image?: string;
}

/** A window's row id in the overlay. */
export const cyclerItemId = (id: number): string => `window-${id}`;

/** The window a row id names, or null for one that isn't. */
export function cyclerItemOf(itemId: unknown): number | null {
  if (typeof itemId !== 'string') return null;
  const found = /^window-([0-9]{1,9})$/.exec(itemId);
  return found ? Number(found[1]) : null;
}

/** The overlay, with the window at `selected` selected. It takes clicks,
 *  so a window can be picked with the pointer too, but never the keys. */
export function cyclerView(
  windows: readonly CyclerItem[],
  selected: number,
  pictures: boolean,
): OverlayView {
  const items: OverlayWindow[] = windows.map((window) => ({
    id: cyclerItemId(window.id),
    title: window.title,
    ...(window.detail && { detail: window.detail }),
    ...(window.image && { image: window.image }),
  }));
  return {
    type: 'overlay',
    id: CYCLER_OVERLAY_ID,
    place: { at: 'centre' },
    content: {
      kind: 'windows',
      items,
      selectedId: items[selected]?.id ?? items[0].id,
      pictures,
    },
    clickThrough: false,
    ms: CYCLER_OVERLAY_MS,
  };
}

/** Where `steps` moves to from the window in front, among `count`: one on
 *  is the window used before, one back the one used least lately. */
export const stepTo = (steps: number, count: number): number =>
  count > 0 ? ((steps % count) + count) % count : 0;

export type CycleState =
  | { phase: 'idle' }
  /** A key went down and the windows are being read: `steps` Tabs on
   *  (less those back) so far, and whether ⌥ has been let go of already.
   *  `ask` is which read is waited for: an older one's answer is late. */
  | {
      phase: 'listing';
      scope: CyclerScope;
      steps: number;
      released: boolean;
      ask: number;
    }
  /** The windows are read and one is selected; `shown` once the overlay
   *  is. */
  | {
      phase: 'open';
      scope: CyclerScope;
      windows: CyclerItem[];
      pictures: boolean;
      selected: number;
      shown: boolean;
    };

export const CYCLE_IDLE: CycleState = { phase: 'idle' };

export type CycleEvent =
  /** One of its keys went down; `ask` numbers the read it may start. */
  | { type: 'press'; scope: CyclerScope; back: boolean; ask: number }
  /** The windows were read for the read numbered `ask`. */
  | {
      type: 'listed';
      ask: number;
      windows: CyclerItem[];
      pictures: boolean;
    }
  /** ⌥ was let go of. */
  | { type: 'released' }
  /** The moment before the overlay shows has passed. */
  | { type: 'show' }
  /** A window was clicked in the overlay. */
  | { type: 'pick'; id: number }
  /** ⌥Esc, Secure Input, or the tweak stops: it closes, and nothing is
   *  switched to. */
  | { type: 'cancel' };

export type CycleAction =
  /** Read the windows, for the read numbered `ask`. */
  | { type: 'list'; scope: CyclerScope; ask: number }
  /** It has opened: watch for ⌥ being let go of, and keep ⌥Esc. */
  | { type: 'watch' }
  /** Look again after this long, then step with `show`. */
  | { type: 'wait'; ms: number }
  | { type: 'show'; view: OverlayView }
  | { type: 'hide' }
  | { type: 'focus'; window: CyclerItem }
  /** It has closed: stop watching ⌥, let ⌥Esc go and forget the
   *  pictures. */
  | { type: 'end' };

export interface CycleStep {
  state: CycleState;
  actions: CycleAction[];
}

const unchanged = (state: CycleState): CycleStep => ({ state, actions: [] });

/** Closes, from any state but idle: the overlay goes if it shows. */
function close(state: CycleState, focus?: CyclerItem): CycleStep {
  const actions: CycleAction[] = [];
  if (state.phase === 'open' && state.shown) actions.push({ type: 'hide' });
  if (focus) actions.push({ type: 'focus', window: focus });
  actions.push({ type: 'end' });
  return { state: CYCLE_IDLE, actions };
}

/** One step of Window Cycler: what it does as its keys go down, as ⌥ is let
 *  go of, and as the windows come in. */
export function cycleStep(state: CycleState, event: CycleEvent): CycleStep {
  const way = (back: boolean) => (back ? -1 : 1);
  switch (event.type) {
    case 'press': {
      if (state.phase === 'idle') {
        return {
          state: {
            phase: 'listing',
            scope: event.scope,
            steps: way(event.back),
            released: false,
            ask: event.ask,
          },
          actions: [
            { type: 'watch' },
            { type: 'list', scope: event.scope, ask: event.ask },
          ],
        };
      }
      if (state.scope !== event.scope) {
        // From every window to the front app's, or back: read again for
        // the other, starting from the window in front.
        const actions: CycleAction[] = [];
        if (state.phase === 'open' && state.shown)
          actions.push({ type: 'hide' });
        actions.push({ type: 'list', scope: event.scope, ask: event.ask });
        return {
          state: {
            phase: 'listing',
            scope: event.scope,
            steps: way(event.back),
            released: false,
            ask: event.ask,
          },
          actions,
        };
      }
      if (state.phase === 'listing') {
        // Pressed again before the windows came: counted, and moved to
        // once they do.
        return unchanged({ ...state, steps: state.steps + way(event.back) });
      }
      const selected = stepTo(
        state.selected + way(event.back),
        state.windows.length,
      );
      const next = { ...state, selected };
      return {
        state: next,
        actions: state.shown
          ? [
              {
                type: 'show',
                view: cyclerView(next.windows, selected, next.pictures),
              },
            ]
          : [],
      };
    }
    case 'listed': {
      if (state.phase !== 'listing' || state.ask !== event.ask) {
        return unchanged(state);
      }
      const { windows } = event;
      // No window to switch to: it closes, having shown nothing.
      if (windows.length === 0) return close(state);
      const selected = stepTo(state.steps, windows.length);
      // ⌥ was let go of already: straight to the window, never shown.
      if (state.released) return close(state, windows[selected]);
      return {
        state: {
          phase: 'open',
          scope: state.scope,
          windows,
          pictures: event.pictures,
          selected,
          shown: false,
        },
        actions: [{ type: 'wait', ms: SHOW_AFTER_MS }],
      };
    }
    case 'released':
      if (state.phase === 'listing') {
        return unchanged({ ...state, released: true });
      }
      if (state.phase === 'open') {
        return close(state, state.windows[state.selected]);
      }
      return unchanged(state);
    case 'show':
      if (state.phase !== 'open' || state.shown) return unchanged(state);
      return {
        state: { ...state, shown: true },
        actions: [
          {
            type: 'show',
            view: cyclerView(state.windows, state.selected, state.pictures),
          },
        ],
      };
    case 'pick': {
      if (state.phase !== 'open') return unchanged(state);
      const window = state.windows.find((one) => one.id === event.id);
      return window ? close(state, window) : unchanged(state);
    }
    case 'cancel':
      return state.phase === 'idle' ? unchanged(state) : close(state);
  }
}
