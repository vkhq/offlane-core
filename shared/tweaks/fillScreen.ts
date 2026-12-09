// SPDX-License-Identifier: GPL-3.0-or-later
// Fill Screen on the Green Button's rules. A plain click on a window's
// green button, where it would take the window into full screen, is kept
// from the app by the input monitor, which looks under the pointer itself;
// the window then fills the part of its display free of the menu bar and
// the Dock, as Window Layouts' Fill Screen does, and a second click puts it
// back where it was. With ⌥ (or any other modifier) held, the click goes
// through, and macOS does what it always does.
//
// No imports beyond the window sums, so the core, the app's pages and the
// tests all load it.
import type { ButtonRule } from '../input/rules';
import {
  clampTo,
  type Display,
  type Gaps,
  layoutFrame,
  type LayoutWindow,
  NO_GAPS,
  type Rect,
  sameFrame,
} from '../windows/layout';
import { type RestoreStack, restoreTarget } from '../windows/restore';

/** The id of its one rule. */
export const GREEN_BUTTON_RULE_ID = 'green';

/** How far the pointer may move between press and release for it still
 *  to be a click on the button: half the button's width, as beyond that
 *  macOS would take the click back too. */
export const CLICK_SLOP = 7;

/** The one rule: a plain left click on a green button that would go full
 *  screen never reaches the app. No modifier is named, and modifiers must
 *  match exactly, so ⌥-click and every other one go through. */
export function greenButtonRule(): ButtonRule {
  return {
    id: GREEN_BUTTON_RULE_ID,
    button: 0,
    drop: true,
    target: 'full-screen-button',
  };
}

export interface Point {
  x: number;
  y: number;
}

/** Whether a press and its release make a click on the button: let go of
 *  where it was pressed, give or take CLICK_SLOP. A press dragged away is
 *  taken back, as macOS takes back a click on any button. */
export function clickedThrough(down: Point, up: Point): boolean {
  const dx = up.x - down.x;
  const dy = up.y - down.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return false;
  return Math.hypot(dx, dy) <= CLICK_SLOP;
}

/** What a caught click does to its window. */
export type GreenButtonStep =
  /** Fills the visible part of `display`. */
  | { do: 'fill'; frame: Rect; display: Display }
  /** Puts it back where it was before it was filled. */
  | { do: 'restore'; frame: Rect; display: Display }
  /** It can't be filled: the button is pressed, as the click would have. */
  | { do: 'press' }
  /** It fills already, and there is nowhere to put it back to. */
  | { do: 'nothing' };

/**
 * What a click on a window's green button does: fill its display's visible
 * part, or, where it fills it already and was filled from somewhere
 * Window Layouts remembers, go back there, as the button toggles. A window
 * in full screen, or with no display to fill, is given the click.
 */
export function greenButtonStep(
  window: LayoutWindow,
  displays: readonly Display[],
  stack: RestoreStack,
  gaps: Gaps = NO_GAPS,
): GreenButtonStep {
  if (window.fullScreen) return { do: 'press' };
  const fill = layoutFrame('fill', window, displays, 0, gaps);
  if ('cant' in fill) return { do: 'press' };
  if (!sameFrame(fill.frame, window.frame)) {
    return { do: 'fill', frame: fill.frame, display: fill.display };
  }
  const back = restoreTarget(stack, window.pid, window.frame);
  if (!back) return { do: 'nothing' };
  // The displays may have changed since: it goes back within this one.
  return {
    do: 'restore',
    frame: clampTo(back, fill.display.visible),
    display: fill.display,
  };
}

/** Where the button is once its window has moved from `from` to `to`: at
 *  the same place on the window, so the window is found by it again. */
export function carriedPoint(at: Point, from: Rect, to: Rect): Point {
  return { x: to.x + (at.x - from.x), y: to.y + (at.y - from.y) };
}
