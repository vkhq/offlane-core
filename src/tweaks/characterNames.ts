// SPDX-License-Identifier: GPL-3.0-or-later
// Characters by name while typing, as a tweak: the input monitor follows a
// word typed after `:` in any app, and once it opens the list
// (shared/launcher/characters/typing.ts decides when), the characters it
// finds show in an overlay near the caret. While the list shows, ↑ ↓ ↵
// Tab and Esc are kept from that app and move, pick or close; a click
// away from it closes it. A character picked is put in place of what was
// typed as a typed expansion is, by the launcher's screen, and remembered
// by Character Finder as used.
//
// Character Finder keeps the characters and what is remembered of them;
// this keeps only the list showing now. Stopped, its rules go from the
// monitor and the list goes, so nothing typed is followed for it any more.
import type { InputMatch } from '../../shared/input/rules';
import {
  caretRectOf,
  inFrame,
  NAMES_OVERLAY_ID,
  NAMES_SHOWN,
  namesEffect,
  type NamesEvent,
  namesInputOf,
  namesOverlay,
  namesPlace,
  namesResized,
  namesRowOf,
  namesRules,
  type NamesState,
  namesStep,
  readNameSettings,
} from '../../shared/launcher/characters/typing';
import type { CharacterMatch } from '../../shared/launcher/characters/search';
import type { Effect } from '../../shared/launcher/effects';
import type { OverlayPlace, OverlayView } from '../../shared/launcher/overlay';
import { CHARACTER_NAMES } from '../../shared/tweaks/catalog';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const NAMES_OWNER = 'character-names';

/** What it needs of Character Finder and the launcher's screen. */
export interface CharacterNamesUse {
  find(name: string, limit: number): CharacterMatch[];
  used(character: string): void;
  pasteReady(): boolean;
  secureInput(): boolean;
  carryOut(effect: Extract<Effect, { kind: 'expand' }>): Promise<boolean>;
}

export interface CharacterNamesDeps {
  names: CharacterNamesUse;
  /** The core's native part, for where the caret and the pointer are;
   *  null where it didn't load. */
  native: () => Pick<LauncherNative, 'caretBounds' | 'pointerLocation'> | null;
  /** Shows the list on the launcher's screen; whether it was asked for. */
  overlay: (
    view: OverlayView,
    onPress: (itemId: string | null) => void,
  ) => boolean;
  hideOverlay: (id: string) => void;
  log?: (message: string) => void;
}

/** The tweak, with the list as it shows, for the tests. */
export interface CharacterNames extends OwnTweak {
  state(): NamesState;
  /** Waits for the characters picked so far to be put in place. */
  settled(): Promise<void>;
}

interface Running {
  ctx: TweakContext;
  input: NonNullable<TweakContext['input']>;
  list: NamesState;
  /** Where the list shows, fixed as it opens so it doesn't follow the
   *  caret along the word. */
  place: OverlayPlace | null;
  /** The app the monitor keeps the list's keys from; null while it
   *  doesn't. */
  keysIn: string | null;
}

export function characterNamesTweak(deps: CharacterNamesDeps): CharacterNames {
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[character-names] ${message}`);
  let running: Running | null = null;
  /** Each character is put in place after the one before. */
  let queue: Promise<unknown> = Promise.resolve();

  /** Gives the monitor its rules as the list now is; why it can't, if it
   *  can't. */
  const push = (state: Running): string | null => {
    const settings = readNameSettings(state.ctx.options());
    const keysIn = state.list?.app ?? null;
    const given = state.input.set(NAMES_OWNER, {
      rules: namesRules(settings, keysIn),
      match: (match) => {
        if (running === state) matched(state, match);
      },
      // A password being typed: the list goes, and nothing is put in place.
      secureInput: (on) => {
        if (on && running === state) step(state, { type: 'cancel' });
      },
    });
    if (given.ok) state.keysIn = keysIn;
    return given.ok ? null : given.error;
  };

  const matched = (state: Running, match: InputMatch) => {
    const input = namesInputOf(match);
    if (input) step(state, input);
  };

  const find = (name: string): CharacterMatch[] => {
    try {
      return deps.names.find(name, NAMES_SHOWN);
    } catch (error) {
      log(`Finding failed: ${describe(error)}`);
      return [];
    }
  };

  /** Where a new list goes: under the caret, else by the pointer. */
  const placeFor = (rows: number): OverlayPlace => {
    const native = deps.native();
    let caret = null;
    let pointer = null;
    try {
      caret = caretRectOf(native?.caretBounds?.());
    } catch (error) {
      log(`The caret couldn’t be found: ${describe(error)}`);
    }
    if (!caret) {
      try {
        const at = native?.pointerLocation?.() as
          | { x?: unknown; y?: unknown }
          | null
          | undefined;
        if (Number.isFinite(at?.x) && Number.isFinite(at?.y)) {
          pointer = { x: at!.x as number, y: at!.y as number };
        }
      } catch (error) {
        log(`The pointer couldn’t be found: ${describe(error)}`);
      }
    }
    return namesPlace(rows, caret, pointer);
  };

  const step = (state: Running, event: NamesEvent) => {
    const was = state.list;
    const next = namesStep(state.list, event, find, (point) =>
      state.place ? inFrame(state.place, point) : false,
    );
    state.list = next.state;
    for (const action of next.actions) {
      switch (action.type) {
        case 'show': {
          const opening = !was || was.app !== action.open.app;
          const rows = action.open.found.length;
          if (opening || !state.place) state.place = placeFor(rows);
          else state.place = namesResized(state.place, rows);
          const shown = deps.overlay(
            namesOverlay(action.open, state.place),
            (itemId) => {
              const index = namesRowOf(itemId);
              if (running === state && index !== null) {
                step(state, { type: 'press', index });
              }
            },
          );
          // No screen to show it on: it isn't open, and no keys are kept.
          if (!shown) {
            state.list = null;
            state.place = null;
          }
          break;
        }
        case 'hide':
          state.place = null;
          deps.hideOverlay(NAMES_OVERLAY_ID);
          break;
        case 'pick':
          pick(state, action.word, action.character);
          break;
      }
    }
    // The keys are kept from the app only while the list shows in it.
    if ((state.list?.app ?? null) !== state.keysIn) {
      const failed = push(state);
      if (failed) {
        log(`Its keys couldn’t be taken: ${failed}`);
        if (state.list) {
          state.list = null;
          state.place = null;
          deps.hideOverlay(NAMES_OVERLAY_ID);
          push(state);
        }
      }
    }
  };

  const pick = (
    state: Running,
    word: Parameters<typeof namesEffect>[0],
    character: string,
  ) => {
    const next = queue.then(async () => {
      if (running !== state) return;
      const { names } = deps;
      if (names.secureInput() || !names.pasteReady()) {
        log('A character couldn’t be put in place: keys can’t be pressed now');
        return;
      }
      if (await names.carryOut(namesEffect(word, character))) {
        names.used(character);
      } else {
        log('A character couldn’t be put in place');
      }
    });
    queue = next.catch((error: unknown) =>
      log(`Putting a character in place failed: ${describe(error)}`),
    );
  };

  return {
    spec: CHARACTER_NAMES,
    state: () => running?.list ?? null,
    settled: () => queue.then(() => undefined),
    start(ctx) {
      running = null;
      const input = ctx.input;
      if (!input) throw new Error('There is no input monitor');
      const state: Running = {
        ctx,
        input,
        list: null,
        place: null,
        keysIn: null,
      };
      const problem = push(state);
      if (problem) throw new Error(problem);
      running = state;
    },
    stop() {
      const was = running;
      running = null;
      if (!was) return;
      if (was.list) deps.hideOverlay(NAMES_OVERLAY_ID);
      was.list = null;
      was.input.remove(NAMES_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
