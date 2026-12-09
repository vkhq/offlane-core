// SPDX-License-Identifier: GPL-3.0-or-later
// Fill Screen on the Green Button, as a tweak: while it runs, a plain click
// on a window's green button, where it would take the window into full
// screen, is kept from the app, and the window fills its display's visible
// part instead, or goes back where it was on a second click. ⌥-click, and
// any other click with a modifier, goes through as macOS has it.
//
// The input monitor's tap looks under the pointer itself, through
// Accessibility, as the button goes down, so no JavaScript runs for other
// clicks; it says only when it kept a press, and where. What then happens
// to the window is Window Layouts', which remembers where windows were.
// Stopped, its rule goes, and the green button is as macOS has it again.
import type { InputMatch } from '../../shared/input/rules';
import { FILL_SCREEN_GREEN_BUTTON } from '../../shared/tweaks/catalog';
import {
  clickedThrough,
  GREEN_BUTTON_RULE_ID,
  greenButtonRule,
  type Point,
} from '../../shared/tweaks/fillScreen';
import type {
  GreenButtonDone,
  WindowLayouts,
} from '../launcher/features/windowLayouts';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const FILL_SCREEN_OWNER = 'fill-screen';

export interface FillScreenDeps {
  /** Window Layouts, which fills and puts back windows; null while the
   *  launcher has none. */
  windows: () => Pick<WindowLayouts, 'canFillAt' | 'greenButton'> | null;
  log?: (message: string) => void;
}

/** The tweak, with what the last caught click came to, for the tests. */
export interface FillScreen extends OwnTweak {
  last(): GreenButtonDone | null;
}

export function fillScreenTweak(deps: FillScreenDeps): FillScreen {
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[fill-screen] ${message}`);

  let input: TweakContext['input'] = null;
  // Where the kept press went down, until it comes up.
  let pressed: Point | null = null;
  let last: GreenButtonDone | null = null;

  const matched = (match: InputMatch): void => {
    if (match.id !== GREEN_BUTTON_RULE_ID || !match.point) return;
    if (match.kind === 'down') {
      pressed = match.point;
      return;
    }
    if (match.kind !== 'up') return;
    const down = pressed;
    pressed = null;
    // Let go of away from the button: taken back, as macOS would.
    if (!down || !clickedThrough(down, match.point)) return;
    const windows = deps.windows();
    if (!windows) return;
    try {
      last = windows.greenButton(down);
    } catch (error) {
      log(
        `The window couldn’t be filled: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    spec: FILL_SCREEN_GREEN_BUTTON,
    last: () => last,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch the mouse.');
      if (!deps.windows()?.canFillAt()) {
        throw new Error('This Mac can’t move windows.');
      }
      pressed = null;
      const given = ctx.input.set(FILL_SCREEN_OWNER, {
        rules: { buttons: [greenButtonRule()] },
        match: (match) => {
          if (input) matched(match);
        },
      });
      if (!given.ok) throw new Error(given.error);
      input = ctx.input;
    },
    stop() {
      const was = input;
      input = null;
      pressed = null;
      was?.remove(FILL_SCREEN_OWNER);
    },
  };
}
