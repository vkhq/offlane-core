// SPDX-License-Identifier: GPL-3.0-or-later
// Hold to Quit's rules. ⌘Q is kept from the app in front; held for a moment
// it quits that app, while a HUD fills to show how long is left, and let go
// of sooner it does nothing. Apps the person leaves alone, and Finder,
// where ⌘Q means nothing to lose, get ⌘Q as they always have.
//
// What happens as the key goes down, comes up and is held is one pure step
// (holdStep), so the tweak only carries out what it says.
//
// No imports beyond types, so the core, the app's pages and the tests all
// load it.
import type { SwallowRule } from '../input/rules';
import type { OverlayView } from '../launcher/overlay';

/** How long ⌘Q is held before the app quits. */
export const HOLD_TO_QUIT_MS = 800;

/** How often the HUD is drawn again while the key is held. */
export const HOLD_TICK_MS = 50;

/** Q's virtual key code, which is the same whatever the keyboard layout. */
export const QUIT_KEY = 12;

/** The id of its one rule and of its HUD. */
export const QUIT_RULE_ID = 'quit';
export const HOLD_HUD_ID = 'hold-to-quit';

/** How long the HUD stays once there is nothing more to wait for, and how
 *  long at most while the key is held, should it never be told to go. */
const SAID_MS = 900;
const HOLDING_MS = 2000;

/** Apps that always get ⌘Q: Finder has nothing to quit. */
export const ALWAYS_LEFT_ALONE: readonly string[] = ['com.apple.finder'];

/** The most apps the person may leave alone, with those always left alone
 *  as well within the input monitor's limit, and the longest name. */
export const LEFT_ALONE_LIMITS = { count: 60, length: 255, rule: 64 } as const;

/** The apps the person leaves alone, from the setting: names or bundle ids,
 *  with commas between. Blanks and repeats are left out. */
export function readLeftAlone(value: unknown): string[] {
  if (typeof value !== 'string') return [];
  const apps: string[] = [];
  for (const part of value.split(',')) {
    const app = part.trim();
    if (!app || app.length > LEFT_ALONE_LIMITS.length) continue;
    if (apps.some((one) => one.toLowerCase() === app.toLowerCase())) continue;
    apps.push(app);
    if (apps.length === LEFT_ALONE_LIMITS.count) break;
  }
  return apps;
}

/** An app as Hold to Quit knows it: by bundle id and the name it shows. */
export interface KnownApp {
  bundleId: string;
  name: string;
}

/** Whether ⌘Q goes straight to an app: one always left alone, or one the
 *  person named, by its bundle id or its name. */
export function isLeftAlone(app: KnownApp, named: readonly string[]): boolean {
  const bundleId = app.bundleId.toLowerCase();
  const name = app.name.toLowerCase();
  if (
    bundleId &&
    ALWAYS_LEFT_ALONE.some((one) => one.toLowerCase() === bundleId)
  ) {
    return true;
  }
  return named.some((one) => {
    const wanted = one.toLowerCase();
    return (
      (bundleId !== '' && wanted === bundleId) ||
      (name !== '' && wanted === name)
    );
  });
}

/**
 * The bundle ids ⌘Q goes straight to: those always left alone, each named
 * as a bundle id, and those of the known apps named by name. The tap knows
 * apps only by bundle id, so a name is of use only once its app is known.
 * No more than the input monitor takes.
 */
export function leftAloneIds(
  named: readonly string[],
  known: readonly KnownApp[],
): string[] {
  const ids: string[] = [];
  const add = (id: string) => {
    if (!id || id.length > LEFT_ALONE_LIMITS.length) return;
    if (ids.length === LEFT_ALONE_LIMITS.rule) return;
    if (ids.some((one) => one.toLowerCase() === id.toLowerCase())) return;
    ids.push(id);
  };
  for (const id of ALWAYS_LEFT_ALONE) add(id);
  // A bundle id has a dot and no space; a name may have either, so one
  // named either way is taken as an id too, which matches nothing if not.
  for (const one of named) if (one.includes('.') && !/\s/.test(one)) add(one);
  for (const app of known) if (isLeftAlone(app, named)) add(app.bundleId);
  return ids;
}

/** The one rule: ⌘Q kept from every app but those left alone. Only ⌘Q
 *  itself: ⌘⇧Q and the rest go through as they always have. */
export function quitRule(leftAlone: readonly string[]): SwallowRule {
  return {
    id: QUIT_RULE_ID,
    key: QUIT_KEY,
    mods: ['cmd'],
    ...(leftAlone.length > 0 && { apps: { except: [...leftAlone] } }),
  };
}

/** How far through the hold it is, from 0 to 100: 100 only once the whole
 *  moment has passed. */
export function holdProgress(since: number, now: number): number {
  const part = (now - since) / HOLD_TO_QUIT_MS;
  if (!Number.isFinite(part) || part <= 0) return 0;
  return Math.min(100, Math.floor(part * 100));
}

/** The app ⌘Q was pressed in, as it was then. */
export interface QuitTarget {
  pid: number;
  bundleId: string;
  name: string;
}

export type HoldState =
  | { phase: 'idle' }
  /** ⌘Q is held, in `target`, since `since`. */
  | { phase: 'holding'; target: QuitTarget; since: number }
  /** The hold is over, quitting or not: nothing more until it is let go. */
  | { phase: 'done' };

export const HOLD_IDLE: HoldState = { phase: 'idle' };

export type HoldEvent =
  /** ⌘Q went down. `front` is the app in front, null if macOS doesn't
   *  say; `leftAlone` whether it is one ⌘Q goes straight to, which the
   *  rule didn't know of yet. */
  | {
      type: 'down';
      at: number;
      front: QuitTarget | null;
      leftAlone: boolean;
    }
  /** ⌘Q came up. */
  | { type: 'up' }
  /** Time passed while it is held; `front` is the app in front now. */
  | { type: 'tick'; at: number; front: QuitTarget | null }
  /** Secure Input began, or the tweak stops: whatever was under way ends,
   *  and nothing quits. */
  | { type: 'cancel' };

export type HoldAction =
  | { type: 'show'; view: OverlayView }
  | { type: 'hide' }
  | { type: 'quit'; target: QuitTarget }
  /** Look again after this long. */
  | { type: 'wait'; ms: number }
  /** The rule should be given again, now knowing this app is left alone. */
  | { type: 'leave-alone'; bundleId: string };

export interface HoldStep {
  state: HoldState;
  actions: HoldAction[];
}

const hud = (
  title: string,
  options: {
    detail?: string;
    tone?: 'plain' | 'done' | 'warning';
    progress?: number;
    ms: number;
  },
): OverlayView => ({
  type: 'overlay',
  id: HOLD_HUD_ID,
  place: { at: 'centre' },
  content: {
    kind: 'hud',
    title,
    ...(options.detail !== undefined && { detail: options.detail }),
    ...(options.tone !== undefined && { tone: options.tone }),
    ...(options.progress !== undefined && { progress: options.progress }),
  },
  // It is only shown: the pointer goes on to what is under it.
  clickThrough: true,
  ms: options.ms,
});

/** The HUD while ⌘Q is held: it fills as the moment passes. */
export function holdingHud(name: string, progress: number): OverlayView {
  return hud(`Hold ⌘Q to Quit ${name}`, { progress, ms: HOLDING_MS });
}

/** The HUD once the app is asked to quit. */
export function quittingHud(name: string): OverlayView {
  return hud(`Quitting ${name}`, { tone: 'done', progress: 100, ms: SAID_MS });
}

/** The HUD when macOS didn't take the request. */
export function notQuitHud(name: string): OverlayView {
  return hud(`${name} Didn’t Quit`, { tone: 'warning', ms: SAID_MS });
}

/** The HUD when ⌘Q was kept from an app left alone that the rule didn't
 *  know of yet: from now on it goes straight there. */
export function againHud(name: string): OverlayView {
  return hud('Press ⌘Q Again', {
    detail: `Hold to Quit leaves ${name} alone from now on.`,
    ms: SAID_MS,
  });
}

/** One step of Hold to Quit: what it does as ⌘Q goes down, comes up, or is
 *  held a little longer. */
export function holdStep(state: HoldState, event: HoldEvent): HoldStep {
  switch (event.type) {
    case 'down': {
      // A press while one is under way means its release never came: this
      // one starts again from nothing, never carrying the old one on.
      const { front } = event;
      if (!front) return { state: { phase: 'done' }, actions: [] };
      if (event.leftAlone) {
        return {
          state: { phase: 'done' },
          actions: [
            { type: 'leave-alone', bundleId: front.bundleId },
            { type: 'show', view: againHud(front.name) },
          ],
        };
      }
      return {
        state: { phase: 'holding', target: front, since: event.at },
        actions: [
          { type: 'show', view: holdingHud(front.name, 0) },
          { type: 'wait', ms: HOLD_TICK_MS },
        ],
      };
    }
    case 'up':
    case 'cancel':
      // Let go of early, nothing quits; the HUD goes at once.
      if (state.phase === 'holding') {
        return { state: HOLD_IDLE, actions: [{ type: 'hide' }] };
      }
      return { state: HOLD_IDLE, actions: [] };
    case 'tick': {
      if (state.phase !== 'holding') return { state, actions: [] };
      const { target } = state;
      // Another app came to the front: the one ⌘Q was pressed in isn't the
      // one that would quit, so nothing does.
      if (!event.front || event.front.pid !== target.pid) {
        return { state: { phase: 'done' }, actions: [{ type: 'hide' }] };
      }
      const progress = holdProgress(state.since, event.at);
      if (progress < 100) {
        const left = state.since + HOLD_TO_QUIT_MS - event.at;
        return {
          state,
          actions: [
            { type: 'show', view: holdingHud(target.name, progress) },
            { type: 'wait', ms: Math.max(1, Math.min(HOLD_TICK_MS, left)) },
          ],
        };
      }
      return { state: { phase: 'done' }, actions: [{ type: 'quit', target }] };
    }
  }
}
