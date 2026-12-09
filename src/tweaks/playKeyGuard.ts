// SPDX-License-Identifier: GPL-3.0-or-later
// Play Key Guard: the play key is kept from macOS while nothing plays and no
// media app runs, so that pressing it doesn't open Music. What it decides is
// in shared/tweaks/playKey.ts; this reads macOS, and gives the input
// monitor its rule only while the key is to be kept, so the tap drops it
// there without running any JavaScript as it is pressed.
//
// It decides again each time the native part says sound started or stopped,
// the output changed, or an app started or ended, and once sound that
// stopped lately stops counting. Stopped, it takes its rule away and stops
// watching, leaving the key as macOS has it.
import { isRunningApp } from '../../shared/launcher/appActions';
import { readSoundPlayers } from '../../shared/launcher/idleCloser';
import { PLAY_KEY_GUARD } from '../../shared/tweaks/catalog';
import {
  decidePlayKey,
  type PlayKeyDecision,
  readMediaApps,
} from '../../shared/tweaks/playKey';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** The input monitor's name for the guard's rules. */
export const PLAY_KEY_OWNER = 'play-key-guard';

/** The one rule: the play key, kept from macOS. */
const SWALLOW_PLAY = { id: 'play', media: 'play' } as const;

export type PlayKeyNative = Pick<
  LauncherNative,
  'soundPlayers' | 'runningApps' | 'watchPlayback'
>;

export interface PlayKeyGuardDeps {
  /** The core's native part; null where it didn't load. */
  native: () => PlayKeyNative | null;
  now?: () => number;
  /** A timer that doesn't keep the process running. */
  later?: (run: () => void, ms: number) => () => void;
  log?: (message: string) => void;
}

/** What the guard decided last, for the tests. */
export interface PlayKeyGuard extends OwnTweak {
  decision(): PlayKeyDecision | null;
}

function unrefTimer(run: () => void, ms: number): () => void {
  const timer = setTimeout(run, ms);
  timer.unref();
  return () => clearTimeout(timer);
}

export function playKeyGuardTweak(deps: PlayKeyGuardDeps): PlayKeyGuard {
  const now = deps.now ?? Date.now;
  const later = deps.later ?? unrefTimer;
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[play-key-guard] ${message}`);

  // Set while it runs; cleared as it stops.
  let running: {
    ctx: TweakContext;
    input: NonNullable<TweakContext['input']>;
    native: Required<PlayKeyNative>;
    added: string[];
    lastPlayed: number | null;
    swallowing: boolean;
    cancel: (() => void) | null;
  } | null = null;
  let last: PlayKeyDecision | null = null;

  const look = (): void => {
    const state = running;
    if (!state) return;
    state.cancel?.();
    state.cancel = null;
    try {
      const at = now();
      const players = readSoundPlayers(state.native.soundPlayers());
      const listed: unknown = state.native.runningApps();
      const apps = Array.isArray(listed) ? listed.filter(isRunningApp) : null;
      const playing = players === null ? null : players.length > 0;
      if (playing) state.lastPlayed = at;
      const decision = decidePlayKey({
        playing,
        lastPlayed: state.lastPlayed,
        apps,
        added: state.added,
        now: at,
      });
      last = decision;
      if (decision.swallow !== state.swallowing) {
        if (decision.swallow) {
          const given = state.input.set(PLAY_KEY_OWNER, {
            rules: { swallow: [SWALLOW_PLAY] },
            // Each press kept from macOS needs nothing more done.
            match: () => {},
          });
          if (!given.ok) {
            state.ctx.failed(new Error(given.error));
            return;
          }
        } else {
          state.input.remove(PLAY_KEY_OWNER);
        }
        state.swallowing = decision.swallow;
      }
      if (decision.lookAgainAt !== undefined) {
        state.cancel = later(look, Math.max(0, decision.lookAgainAt - at));
      }
    } catch (error) {
      state.ctx.failed(error);
    }
  };

  return {
    spec: PLAY_KEY_GUARD,
    decision: () => last,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch keys.');
      const native = deps.native();
      if (
        !native?.soundPlayers ||
        !native.runningApps ||
        !native.watchPlayback
      ) {
        throw new Error('This Mac can’t tell what is playing.');
      }
      running = {
        ctx,
        input: ctx.input,
        native: native as Required<PlayKeyNative>,
        added: readMediaApps(ctx.options().apps),
        lastPlayed: null,
        swallowing: false,
        cancel: null,
      };
      // Each change comes as a call of its own, after this one returns.
      if (!native.watchPlayback(() => look())) {
        running = null;
        throw new Error('This Mac can’t tell what is playing.');
      }
      look();
    },
    stop() {
      const state = running;
      running = null;
      last = null;
      if (!state) return;
      state.cancel?.();
      try {
        state.native.watchPlayback(null);
      } catch (error) {
        log(`Playback couldn’t stop being watched: ${String(error)}`);
      }
      // Taken away whether or not it was given: nothing is left kept.
      state.input.remove(PLAY_KEY_OWNER);
    },
  };
}
