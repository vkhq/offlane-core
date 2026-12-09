// SPDX-License-Identifier: GPL-3.0-or-later
// Split Scroll Direction's rules. macOS has one scroll direction for every
// device, so natural scrolling on the trackpad means natural scrolling on a
// mouse wheel too. This turns round only the scrolling of wheels that move
// in notches, leaving the trackpad and multi-touch mice as macOS has them,
// so the two go opposite ways whichever way macOS is set.
//
// The input monitor matches a scroll rule's modifiers exactly, and macOS
// turns a wheel round whatever is held, as with ⇧ for scrolling sideways.
// So there is one rule for each set of modifiers that can be held.
//
// No imports beyond types, so the core, the app's pages and the tests all
// load it.
import type { Modifier, ScrollRule } from '../input/rules';

/** The modifiers a scroll rule names. Fn isn't among them: a rule that
 *  leaves it out matches whether or not it is held. */
const HELD: readonly Modifier[] = ['cmd', 'ctrl', 'opt', 'shift'];

/** The rules that turn a notched wheel's scrolling round on both axes, with
 *  any modifiers held or none, each with an id of its own. */
export function splitScrollRules(): ScrollRule[] {
  const rules: ScrollRule[] = [];
  for (let set = 0; set < 1 << HELD.length; set++) {
    const mods = HELD.filter((_, i) => (set & (1 << i)) !== 0);
    const rule: ScrollRule = {
      id: ['wheel', ...mods].join('-'),
      continuous: false,
      change: 'invert',
    };
    if (mods.length > 0) rule.mods = mods;
    rules.push(rule);
  }
  return rules;
}
