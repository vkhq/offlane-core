// SPDX-License-Identifier: GPL-3.0-or-later
// Window Cycler: hold ⌥ and press Tab to see every open window in an
// overlay, and let go of ⌥ to switch to the one selected; ⌥` does the same
// for the front app's own windows. What it decides is in
// shared/tweaks/windowCycler.ts; this gives the input monitor its rules,
// reads the windows from Window List (which alone keeps the order they were
// used in, and their pictures), reads whether ⌥ is still held, shows the
// overlay through the launcher's screen and brings the window picked
// forward.
//
// The tap keeps ⌥Tab from every app without running any JavaScript, and
// says only as it goes down; ⌥ being let go of is read from the native
// part, only while the cycler is open. Stopped, its rules go, the overlay
// goes, nothing is switched to, and ⌥Tab is the app's again.
import type { InputMatch } from '../../shared/input/rules';
import type { OverlayView } from '../../shared/launcher/overlay';
import { WINDOW_CYCLER } from '../../shared/tweaks/catalog';
import {
  CYCLE_IDLE,
  type CycleAction,
  type CycleEvent,
  type CycleState,
  cycleStep,
  CYCLER_OVERLAY_ID,
  type CyclerItem,
  cyclerItemOf,
  cyclerKeyOf,
  type CyclerOptions,
  cyclerRules,
  type CyclerScope,
  cyclerWindows,
  readCyclerOptions,
  RELEASE_POLL_MS,
} from '../../shared/tweaks/windowCycler';
import {
  type ListedWindow,
  windowName,
  windowWhere,
} from '../../shared/windows/windowList';
import type { WindowList } from '../launcher/features/windowList';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** The input monitor's name for its rules. */
export const WINDOW_CYCLER_OWNER = 'window-cycler';

export type WindowCyclerNative = Pick<
  LauncherNative,
  'heldModifiers' | 'frontmostApp'
>;

export interface WindowCyclerDeps {
  /** The core's native part; null where it didn't load. */
  native: () => WindowCyclerNative | null;
  /** Window List's windows, the order they were used in and their
   *  pictures. */
  windows: Pick<
    WindowList,
    'byUse' | 'bringForward' | 'cyclerImage' | 'cyclerClosed'
  >;
  /** Shows the overlay on the launcher's screen, calling `pressed` with
   *  the row clicked; whether it was asked for. */
  overlay: (
    view: OverlayView,
    pressed: (itemId: string | null) => void,
  ) => boolean;
  hideOverlay: (id: string) => void;
  /** A timer that doesn't keep the process running. */
  later?: (run: () => void, ms: number) => () => void;
  log?: (message: string) => void;
}

/** Window Cycler, with where it is, for the tests. */
export interface WindowCycler extends OwnTweak {
  state(): CycleState;
}

/** Window Cycler while it runs. */
interface Running {
  ctx: TweakContext;
  input: NonNullable<TweakContext['input']>;
  native: WindowCyclerNative & Required<Pick<LauncherNative, 'heldModifiers'>>;
  options: CyclerOptions;
  cycle: CycleState;
  /** The windows as last read, by the system's number, for the window
   *  picked to be brought forward. */
  read: Map<number, ListedWindow>;
  /** Numbers each read of the windows. */
  asks: number;
  /** Stops the wait before the overlay shows. */
  showing: (() => void) | null;
  /** Stops the reads of whether ⌥ is held. */
  polling: (() => void) | null;
}

function unrefTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

export function windowCyclerTweak(deps: WindowCyclerDeps): WindowCycler {
  const later = deps.later ?? unrefTimer;
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[window-cycler] ${message}`);

  // Set while it runs; cleared as it stops.
  let running: Running | null = null;

  /** Gives the monitor its rules, with ⌥Esc while it is open; why it
   *  can't, if it can't. */
  const push = (state: Running, open: boolean): string | null => {
    const given = state.input.set(WINDOW_CYCLER_OWNER, {
      rules: { swallow: cyclerRules(state.options, open) },
      match: (match) => {
        if (running === state) matched(state, match);
      },
      // A password being typed: whatever was under way closes, and
      // nothing is switched to.
      secureInput: (on) => {
        if (on && running === state) step(state, { type: 'cancel' });
      },
    });
    return given.ok ? null : given.error;
  };

  const matched = (state: Running, match: InputMatch): void => {
    // Only a key going down means anything: its release is the tap's.
    if (match.kind !== 'down') return;
    const key = cyclerKeyOf(match.id);
    if (!key) return;
    if (key.type === 'cancel') {
      step(state, { type: 'cancel' });
      return;
    }
    state.asks += 1;
    step(state, { ...key, ask: state.asks });
  };

  const step = (state: Running, event: CycleEvent): void => {
    const next = cycleStep(state.cycle, event);
    state.cycle = next.state;
    for (const action of next.actions) act(state, action);
  };

  /** Whether ⌥ is held now; not held where it can't be read, so that the
   *  cycler never stays open by itself. */
  const optHeld = (state: Running): boolean => {
    try {
      const held = state.native.heldModifiers();
      return Array.isArray(held) && held.includes('opt');
    } catch (error) {
      log(`The keys held couldn’t be read: ${describe(error)}`);
      return false;
    }
  };

  const poll = (state: Running): void => {
    state.polling = later(() => {
      state.polling = null;
      if (running !== state || state.cycle.phase === 'idle') return;
      if (optHeld(state)) poll(state);
      else step(state, { type: 'released' });
    }, RELEASE_POLL_MS);
  };

  /** The app in front's process id, if the native part says. */
  const frontPid = (state: Running): number | null => {
    try {
      const pid = state.native.frontmostApp()?.pid;
      return Number.isSafeInteger(pid) && (pid as number) > 0
        ? (pid as number)
        : null;
    } catch {
      return null;
    }
  };

  /** Reads the windows, and steps with them once they come. */
  const list = (state: Running, scope: CyclerScope, ask: number): void => {
    const front = frontPid(state);
    deps.windows
      .byUse()
      .then(
        (windows) => windows ?? [],
        (error: unknown) => {
          log(`The windows couldn’t be read: ${describe(error)}`);
          return [];
        },
      )
      .then((windows) => {
        if (running !== state) return;
        const chosen = cyclerWindows(windows, scope, front);
        state.read = new Map(chosen.map((window) => [window.id, window]));
        let pictures = false;
        const items = chosen.map((window): CyclerItem => {
          const image = deps.windows.cyclerImage(window);
          if (image.picture) pictures = true;
          return {
            id: window.id,
            pid: window.pid,
            title: windowName(window),
            detail: windowWhere(window),
            ...(image.key && { image: image.key }),
          };
        });
        step(state, { type: 'listed', ask, windows: items, pictures });
      })
      .catch((error: unknown) =>
        log(`The windows couldn’t be shown: ${describe(error)}`),
      );
  };

  const show = (state: Running, view: OverlayView): void => {
    try {
      deps.overlay(view, (itemId) => {
        if (running !== state) return;
        const id = cyclerItemOf(itemId);
        if (id !== null) step(state, { type: 'pick', id });
      });
    } catch (error) {
      log(`The overlay couldn’t be shown: ${describe(error)}`);
    }
  };

  const hide = (): void => {
    try {
      deps.hideOverlay(CYCLER_OVERLAY_ID);
    } catch (error) {
      log(`The overlay couldn’t be hidden: ${describe(error)}`);
    }
  };

  const act = (state: Running, action: CycleAction): void => {
    switch (action.type) {
      case 'watch': {
        state.polling?.();
        poll(state);
        const problem = push(state, true);
        if (problem) state.ctx.failed(new Error(problem));
        return;
      }
      case 'list':
        list(state, action.scope, action.ask);
        return;
      case 'wait':
        state.showing?.();
        state.showing = later(() => {
          state.showing = null;
          if (running === state) step(state, { type: 'show' });
        }, action.ms);
        return;
      case 'show':
        show(state, action.view);
        return;
      case 'hide':
        hide();
        return;
      case 'focus': {
        const window = state.read.get(action.window.id);
        if (!window) return;
        deps.windows
          .bringForward(window)
          .then((raised) => {
            if (!raised) log('The window picked couldn’t be brought forward');
          })
          .catch((error: unknown) =>
            log(`The window couldn’t be brought forward: ${describe(error)}`),
          );
        return;
      }
      case 'end':
        end(state);
        if (running === state) {
          const problem = push(state, false);
          if (problem) state.ctx.failed(new Error(problem));
        }
        return;
    }
  };

  /** Stops the timers and forgets the pictures and windows read. */
  const end = (state: Running): void => {
    state.polling?.();
    state.polling = null;
    state.showing?.();
    state.showing = null;
    state.read = new Map();
    deps.windows.cyclerClosed();
  };

  return {
    spec: WINDOW_CYCLER,
    state: () => running?.cycle ?? CYCLE_IDLE,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch keys.');
      const native = deps.native();
      if (!native?.heldModifiers || !native.frontmostApp) {
        throw new Error('Window Cycler isn’t available on this Mac.');
      }
      const state: Running = {
        ctx,
        input: ctx.input,
        native: native as Running['native'],
        options: readCyclerOptions(ctx.options()),
        cycle: CYCLE_IDLE,
        read: new Map(),
        asks: 0,
        showing: null,
        polling: null,
      };
      running = state;
      const problem = push(state, false);
      if (problem) {
        running = null;
        throw new Error(problem);
      }
    },
    stop() {
      const state = running;
      running = null;
      if (!state) return;
      // Whatever was under way closes, its overlay goes, and nothing is
      // switched to.
      const next = cycleStep(state.cycle, { type: 'cancel' });
      state.cycle = CYCLE_IDLE;
      for (const action of next.actions) {
        if (action.type === 'hide') hide();
      }
      end(state);
      // Taken away whether or not they were given: nothing is left kept.
      state.input.remove(WINDOW_CYCLER_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
