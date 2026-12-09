// SPDX-License-Identifier: GPL-3.0-or-later
// Hold to Quit: ⌘Q is kept from the app in front, and quits it only once it
// is held for a moment, while a HUD fills. What it decides is in
// shared/tweaks/holdToQuit.ts; this gives the input monitor its one rule,
// reads the app in front, shows the HUD through the launcher's screen and
// asks macOS to quit the app, as ⌘Q would.
//
// The tap keeps ⌘Q from every app but those left alone without running any
// JavaScript, and says only as it goes down and comes up; the hold is timed
// here. Stopped, its rule goes, the HUD goes, and a hold under way quits
// nothing, so ⌘Q is as macOS has it again.
import type { InputMatch } from '../../shared/input/rules';
import type { OverlayView } from '../../shared/launcher/overlay';
import { HOLD_TO_QUIT } from '../../shared/tweaks/catalog';
import {
  HOLD_HUD_ID,
  HOLD_IDLE,
  type HoldAction,
  type HoldEvent,
  type HoldState,
  holdStep,
  isLeftAlone,
  type KnownApp,
  LEFT_ALONE_LIMITS,
  leftAloneIds,
  notQuitHud,
  quitRule,
  quittingHud,
  type QuitTarget,
  readLeftAlone,
} from '../../shared/tweaks/holdToQuit';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** The input monitor's name for its rule. */
export const HOLD_TO_QUIT_OWNER = 'hold-to-quit';

export type HoldToQuitNative = Pick<LauncherNative, 'frontmostApp' | 'quitApp'>;

export interface HoldToQuitDeps {
  /** The core's native part; null where it didn't load. */
  native: () => HoldToQuitNative | null;
  /** The apps installed, so that one left alone by name is known by its
   *  bundle id; empty while the launcher hasn't listed them. */
  apps: () => readonly KnownApp[];
  /** Shows the HUD on the launcher's screen; whether it was asked for. */
  overlay: (view: OverlayView) => boolean;
  hideOverlay: (id: string) => void;
  now?: () => number;
  /** A timer that doesn't keep the process running. */
  later?: (run: () => void, ms: number) => () => void;
  log?: (message: string) => void;
}

/** Hold to Quit, with where it is in a hold, for the tests. */
export interface HoldToQuit extends OwnTweak {
  state(): HoldState;
}

/** Hold to Quit while it runs. */
interface Running {
  ctx: TweakContext;
  input: NonNullable<TweakContext['input']>;
  native: Required<HoldToQuitNative>;
  /** The apps the person leaves alone, as they named them. */
  named: string[];
  /** The bundle ids the rule passes ⌘Q straight to. */
  leftAlone: string[];
  hold: HoldState;
  /** Stops the wait for the next look at the hold. */
  cancel: (() => void) | null;
}

function unrefTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

/** The app in front, if the native part says which in a shape it can. */
function targetOf(value: unknown): QuitTarget | null {
  if (!value || typeof value !== 'object') return null;
  const { pid, bundleId, name } = value as Record<string, unknown>;
  if (!Number.isSafeInteger(pid) || (pid as number) <= 0) return null;
  if (typeof bundleId !== 'string' || typeof name !== 'string') return null;
  return {
    pid: pid as number,
    bundleId,
    // The HUD says something even for an app without a name.
    name: name.trim() || 'This App',
  };
}

export function holdToQuitTweak(deps: HoldToQuitDeps): HoldToQuit {
  const now = deps.now ?? Date.now;
  const later = deps.later ?? unrefTimer;
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[hold-to-quit] ${message}`);

  // Set while it runs; cleared as it stops.
  let running: Running | null = null;

  /** Gives the monitor the rule as the apps left alone now are; why it
   *  can't, if it can't. */
  const push = (state: Running): string | null => {
    const given = state.input.set(HOLD_TO_QUIT_OWNER, {
      rules: { swallow: [quitRule(state.leftAlone)] },
      match: (match) => {
        if (running === state) matched(state, match);
      },
      // A password being typed: a hold under way ends, and nothing quits.
      secureInput: (on) => {
        if (on && running === state) step(state, { type: 'cancel' });
      },
    });
    return given.ok ? null : given.error;
  };

  const front = (state: Running): QuitTarget | null => {
    try {
      return targetOf(state.native.frontmostApp());
    } catch (error) {
      log(`The app in front couldn’t be read: ${describe(error)}`);
      return null;
    }
  };

  const matched = (state: Running, match: InputMatch): void => {
    if (match.kind === 'up') {
      step(state, { type: 'up' });
      return;
    }
    if (match.kind !== 'down') return;
    const app = front(state);
    step(state, {
      type: 'down',
      at: now(),
      front: app,
      // The tap knows apps by bundle id: one without can't be left alone.
      leftAlone:
        app !== null && app.bundleId !== '' && isLeftAlone(app, state.named),
    });
  };

  const step = (state: Running, event: HoldEvent): void => {
    state.cancel?.();
    state.cancel = null;
    const next = holdStep(state.hold, event);
    state.hold = next.state;
    for (const action of next.actions) act(state, action);
  };

  const show = (view: OverlayView): void => {
    try {
      deps.overlay(view);
    } catch (error) {
      log(`The HUD couldn’t be shown: ${describe(error)}`);
    }
  };

  const act = (state: Running, action: HoldAction): void => {
    switch (action.type) {
      case 'show':
        show(action.view);
        return;
      case 'hide':
        try {
          deps.hideOverlay(HOLD_HUD_ID);
        } catch (error) {
          log(`The HUD couldn’t be hidden: ${describe(error)}`);
        }
        return;
      case 'wait':
        state.cancel = later(() => {
          if (running !== state) return;
          step(state, { type: 'tick', at: now(), front: front(state) });
        }, action.ms);
        return;
      case 'quit': {
        const { target } = action;
        let asked = false;
        try {
          // As ⌘Q would: the app may ask about what isn't saved first.
          asked = state.native.quitApp(target.pid, false) === true;
        } catch (error) {
          log(`The app couldn’t be asked to quit: ${describe(error)}`);
        }
        show(asked ? quittingHud(target.name) : notQuitHud(target.name));
        return;
      }
      case 'leave-alone': {
        // Named, but not known by its bundle id when the rule was given:
        // from now on ⌘Q goes straight to it.
        const ids = leftAloneIds(state.named, deps.apps());
        if (
          !ids.includes(action.bundleId) &&
          ids.length < LEFT_ALONE_LIMITS.rule
        ) {
          ids.push(action.bundleId);
        }
        state.leftAlone = ids;
        const problem = push(state);
        if (problem) state.ctx.failed(new Error(problem));
        return;
      }
    }
  };

  return {
    spec: HOLD_TO_QUIT,
    state: () => running?.hold ?? HOLD_IDLE,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch keys.');
      const native = deps.native();
      if (!native?.frontmostApp || !native.quitApp) {
        throw new Error('This Mac can’t quit apps.');
      }
      const named = readLeftAlone(ctx.options().apps);
      const state: Running = {
        ctx,
        input: ctx.input,
        native: native as Required<HoldToQuitNative>,
        named,
        leftAlone: leftAloneIds(named, deps.apps()),
        hold: HOLD_IDLE,
        cancel: null,
      };
      running = state;
      const problem = push(state);
      if (problem) {
        running = null;
        throw new Error(problem);
      }
    },
    stop() {
      const state = running;
      running = null;
      if (!state) return;
      // A hold under way quits nothing, and its HUD goes.
      state.cancel?.();
      state.cancel = null;
      const next = holdStep(state.hold, { type: 'cancel' });
      for (const action of next.actions) {
        if (action.type === 'hide') act(state, action);
      }
      // Taken away whether or not it was given: nothing is left kept.
      state.input.remove(HOLD_TO_QUIT_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
