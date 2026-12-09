// SPDX-License-Identifier: GPL-3.0-or-later
// Split Scroll Direction, as a tweak: while it runs, the input monitor turns
// a notched mouse wheel's scrolling round, so the wheel goes the opposite way
// to the trackpad. Its rules (shared/tweaks/splitScroll.ts) are matched and
// carried out by the tap itself, with no JavaScript run as anything scrolls,
// so there is nothing to do for a match. Stopped, its rules go from the
// monitor, and scrolling is as macOS has it again.
import { SPLIT_SCROLL } from '../../shared/tweaks/catalog';
import { splitScrollRules } from '../../shared/tweaks/splitScroll';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const SPLIT_SCROLL_OWNER = 'split-scroll';

export function splitScrollTweak(): OwnTweak {
  let input: TweakContext['input'] = null;

  return {
    spec: SPLIT_SCROLL,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t change scrolling.');
      const given = ctx.input.set(SPLIT_SCROLL_OWNER, {
        rules: { scroll: splitScrollRules() },
        // Each change is made by the tap, and needs nothing more done.
        match: () => {},
      });
      if (!given.ok) throw new Error(given.error);
      input = ctx.input;
    },
    stop() {
      const was = input;
      input = null;
      was?.remove(SPLIT_SCROLL_OWNER);
    },
  };
}
