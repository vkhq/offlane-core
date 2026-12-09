// SPDX-License-Identifier: GPL-3.0-or-later
// Scroll Shaping, as a tweak: while it runs, the input monitor makes every
// notch of a mouse wheel move evenly, or glide smoothly. Its rules
// (shared/tweaks/scrollShaping.ts) are matched and carried out by the tap
// itself, glides included, with no JavaScript run as anything scrolls, so
// there is nothing to do for a match. Its settings changed, it is stopped
// and started again with them. Stopped, its rules go from the monitor, and
// scrolling is as macOS has it again.
import { SCROLL_SHAPING } from '../../shared/tweaks/catalog';
import { scrollShapingRules } from '../../shared/tweaks/scrollShaping';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const SCROLL_SHAPING_OWNER = 'scroll-shaping';

export function scrollShapingTweak(): OwnTweak {
  let input: TweakContext['input'] = null;

  return {
    spec: SCROLL_SHAPING,
    start(ctx) {
      if (!ctx.input) throw new Error('This Mac can’t change scrolling.');
      const given = ctx.input.set(SCROLL_SHAPING_OWNER, {
        rules: { scroll: scrollShapingRules(ctx.options()) },
        // Each change is made by the tap, and needs nothing more done.
        match: () => {},
      });
      if (!given.ok) throw new Error(given.error);
      input = ctx.input;
    },
    stop() {
      const was = input;
      input = null;
      was?.remove(SCROLL_SHAPING_OWNER);
    },
  };
}
