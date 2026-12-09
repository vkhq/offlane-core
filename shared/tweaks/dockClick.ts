// SPDX-License-Identifier: GPL-3.0-or-later
// Dock Click Hides's rules. A plain click on the Dock icon of the app in
// front, while it has a window on screen, is kept from the Dock by the
// input monitor, which looks under the pointer itself; the app is then
// hidden, as ⌘H does. Clicks on every other icon go to the Dock as before,
// and so does a click on the front app's icon while it has no window to
// hide, so that the Dock opens one or brings one back. With ⌥ (or any
// other modifier) held, the click goes through, and macOS does what it
// always does.
//
// No imports beyond the input rules' types, so the core, the app's pages
// and the tests all load it.
import type { ButtonRule } from '../input/rules';

/** The id of its one rule. */
export const DOCK_ICON_RULE_ID = 'dock';

/** How far the pointer may move between press and release for it still to
 *  be a click. Further, the person meant to drag the icon, which the Dock
 *  would have begun to move; nothing is hidden then. */
export const DOCK_CLICK_SLOP = 6;

/** How long, in milliseconds, a press may be held for it still to be a
 *  click. Held longer, the person meant to open the icon's menu, as a
 *  hold does in the Dock; nothing is hidden then. */
export const DOCK_CLICK_HOLD_MS = 600;

/** The one rule: a plain left click on the front app's Dock icon, while it
 *  has a window on screen, never reaches the Dock. No modifier is named,
 *  and modifiers must match exactly, so ⌥-click and every other one go
 *  through. */
export function dockIconRule(): ButtonRule {
  return {
    id: DOCK_ICON_RULE_ID,
    button: 0,
    drop: true,
    target: 'front-app-dock-icon',
  };
}

/** A kept press or its release: where, when (in milliseconds, on the tap's
 *  clock) and which app was in front then, by its bundle id. */
export interface DockPress {
  x: number;
  y: number;
  at: number;
  app: string;
}

/** The app in front as the release is handled. */
export interface FrontNow {
  pid: number;
  bundleId: string;
}

/** What a caught click comes to. */
export type DockClickStep =
  /** The app in front is hidden. */
  | { do: 'hide'; pid: number }
  /** Nothing: the press was dragged away, or held for the icon's menu, or
   *  another app is in front now, or which app is can't be told. */
  | { do: 'nothing'; why: 'moved' | 'held' | 'changed' | 'unknown' };

/** Bundle ids are the same whatever their case, as macOS compares them. */
function sameApp(a: string, b: string): boolean {
  return a !== '' && a.toLowerCase() === b.toLowerCase();
}

/**
 * What a press on the front app's Dock icon, kept from the Dock, and its
 * release come to: the app is hidden when they make a click, and the app
 * that was in front as it was pressed is in front still. Only that app is
 * ever hidden: the tap kept the press for its icon alone.
 */
export function dockClickStep(
  down: DockPress,
  up: DockPress,
  front: FrontNow | null,
): DockClickStep {
  const moved = Math.hypot(up.x - down.x, up.y - down.y);
  if (!Number.isFinite(moved) || moved > DOCK_CLICK_SLOP) {
    return { do: 'nothing', why: 'moved' };
  }
  const held = up.at - down.at;
  if (!Number.isFinite(held) || held > DOCK_CLICK_HOLD_MS) {
    return { do: 'nothing', why: 'held' };
  }
  if (
    !front ||
    !Number.isInteger(front.pid) ||
    front.pid <= 0 ||
    typeof front.bundleId !== 'string'
  ) {
    return { do: 'nothing', why: 'unknown' };
  }
  if (!sameApp(down.app, front.bundleId) || !sameApp(up.app, down.app)) {
    return { do: 'nothing', why: 'changed' };
  }
  return { do: 'hide', pid: front.pid };
}
