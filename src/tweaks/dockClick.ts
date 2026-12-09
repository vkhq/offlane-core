// SPDX-License-Identifier: GPL-3.0-or-later
// Dock Click Hides, as a tweak: while it runs, a plain click on the Dock
// icon of the app in front, while it has a window on screen, is kept from
// the Dock, and the app is hidden instead, as ⌘H does. ⌥-click, and any
// other click with a modifier, goes through as macOS has it, as does every
// click on another icon.
//
// The input monitor's tap looks under the pointer itself, through
// Accessibility, as the button goes down, so no JavaScript runs for other
// clicks; it says only when it kept a press, and where. What the press and
// its release come to is decided in shared/tweaks/dockClick.ts. Stopped,
// its rule goes, and the Dock is as macOS has it again.
import type { InputMatch } from '../../shared/input/rules';
import { DOCK_CLICK_HIDES } from '../../shared/tweaks/catalog';
import {
  DOCK_ICON_RULE_ID,
  dockClickStep,
  type DockClickStep,
  dockIconRule,
  type DockPress,
  type FrontNow,
} from '../../shared/tweaks/dockClick';
import type { LauncherNative } from '../native/launcher';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const DOCK_CLICK_OWNER = 'dock-click';

export type DockClickNative = Pick<LauncherNative, 'frontmostApp' | 'hideApp'>;

export interface DockClickDeps {
  /** The core's native part; null where it didn't load. */
  native: () => DockClickNative | null;
  log?: (message: string) => void;
}

/** What a caught click came to: the app hidden, nothing to do, or macOS
 *  didn't take the request to hide it. */
export type DockClickDone = DockClickStep['do'] | 'refused';

/** The tweak, with what the last caught click came to, for the tests. */
export interface DockClick extends OwnTweak {
  last(): DockClickDone | null;
}

export function dockClickTweak(deps: DockClickDeps): DockClick {
  const log = (message: string) =>
    (deps.log ?? console.warn)(`[dock-click] ${message}`);

  let input: TweakContext['input'] = null;
  // Where and when the kept press went down, until it comes up.
  let pressed: DockPress | null = null;
  let last: DockClickDone | null = null;

  const pressOf = (match: InputMatch): DockPress | null =>
    match.point
      ? { x: match.point.x, y: match.point.y, at: match.at, app: match.app }
      : null;

  /** The app in front now; null if the native part can't say. */
  const frontNow = (native: DockClickNative): FrontNow | null => {
    try {
      const front = native.frontmostApp();
      return front ? { pid: front.pid, bundleId: front.bundleId } : null;
    } catch {
      // What the native part threw may name files: it isn't logged.
      log('The app in front couldn’t be read.');
      return null;
    }
  };

  const matched = (match: InputMatch): void => {
    if (match.id !== DOCK_ICON_RULE_ID) return;
    if (match.kind === 'down') {
      pressed = pressOf(match);
      return;
    }
    if (match.kind !== 'up') return;
    const down = pressed;
    pressed = null;
    const up = pressOf(match);
    if (!down || !up) return;
    const native = deps.native();
    if (!native?.hideApp) return;
    const step = dockClickStep(down, up, frontNow(native));
    if (step.do === 'nothing') {
      last = 'nothing';
      return;
    }
    let hidden = false;
    try {
      hidden = native.hideApp(step.pid) === true;
    } catch {
      // Said below as a refusal; what was thrown may name files.
    }
    if (!hidden) log('The app couldn’t be hidden.');
    last = hidden ? 'hide' : 'refused';
  };

  return {
    spec: DOCK_CLICK_HIDES,
    last: () => last,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t watch the mouse.');
      const native = deps.native();
      if (!native?.hideApp || typeof native.frontmostApp !== 'function') {
        throw new Error('This Mac can’t hide apps.');
      }
      pressed = null;
      const given = ctx.input.set(DOCK_CLICK_OWNER, {
        rules: { buttons: [dockIconRule()] },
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
      was?.remove(DOCK_CLICK_OWNER);
    },
  };
}
