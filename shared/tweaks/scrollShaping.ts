// SPDX-License-Identifier: GPL-3.0-or-later
// Scroll Shaping's rules. A wheel that moves in notches scrolls further the
// faster it turns, and in jumps. This shapes only such a wheel's scrolling,
// never a trackpad's or a multi-touch mouse's, in one of two ways:
//
//   Even Steps: every notch moves the same number of lines, however fast
//   the wheel turns.
//   Smooth: each notch is kept from the app, and the same distance glides
//   in its place, as a trackpad's scrolling would, eased over a moment.
//
// The tap does both itself (src/native/input_engine.hpp), with no
// JavaScript run as anything scrolls. As with Split Scroll Direction, a
// scroll rule's modifiers match exactly, so there is one rule for each set
// that can be held. Only scrolling with none held glides: with ⌘, ⌃, ⌥ or ⇧
// held, apps read a notch as a step (to zoom, or to scroll sideways), so
// those notches are made even instead.
//
// No imports beyond types and plain data, so the core, the app's pages and
// the tests all load it.
import type { FormField, FormValues } from '../launcher/views';
import {
  INPUT_LIMITS,
  type Modifier,
  POINTS_PER_LINE,
  type ScrollRule,
} from '../input/rules';

/** The two ways a notch is shaped. */
export const SCROLL_STYLES = ['even', 'smooth'] as const;
export type ScrollStyle = (typeof SCROLL_STYLES)[number];

/** The lines a notch moves that are offered: three is what macOS moves for
 *  a notch turned slowly. */
export const NOTCH_LINES_CHOICES = [1, 2, 3, 4, 5, 6, 8, 10] as const;
export const NOTCH_LINES = 3;

/** How long a smooth notch glides that is offered, in milliseconds. */
export const GLIDE_MS_CHOICES = [120, 160, 200, 250, 300] as const;
export const GLIDE_MS = 200;

/** A glide moves further than a line of text for each line chosen, as an
 *  app moves a notch's lines by its own line height, which a glide in
 *  points doesn't have. */
export const GLIDE_POINTS_PER_LINE = 2 * POINTS_PER_LINE;

export const SCROLL_SHAPING_OPTIONS: FormField[] = [
  {
    id: 'style',
    label: 'Style',
    kind: 'dropdown',
    value: 'smooth',
    options: [
      { value: 'smooth', label: 'Smooth' },
      { value: 'even', label: 'Even Steps' },
    ],
  },
  {
    id: 'lines',
    label: 'Each Notch Moves',
    kind: 'dropdown',
    value: String(NOTCH_LINES),
    options: NOTCH_LINES_CHOICES.map((lines) => ({
      value: String(lines),
      label: lines === 1 ? '1 line' : `${lines} lines`,
    })),
  },
  {
    id: 'glideMs',
    label: 'Smooth Glide Lasts',
    kind: 'dropdown',
    value: String(GLIDE_MS),
    options: GLIDE_MS_CHOICES.map((ms) => ({
      value: String(ms),
      label: `${ms} ms`,
    })),
  },
];

/** Scroll Shaping's settings, each one of those offered, or what it starts
 *  at for anything else. */
export interface ScrollShaping {
  style: ScrollStyle;
  lines: number;
  glideMs: number;
}

function choice(
  value: unknown,
  choices: readonly number[],
  fallback: number,
): number {
  const n = typeof value === 'string' ? Number(value) : Number.NaN;
  return choices.includes(n) ? n : fallback;
}

export function readScrollShaping(options: FormValues): ScrollShaping {
  return {
    style: options.style === 'even' ? 'even' : 'smooth',
    lines: choice(options.lines, NOTCH_LINES_CHOICES, NOTCH_LINES),
    glideMs: choice(options.glideMs, GLIDE_MS_CHOICES, GLIDE_MS),
  };
}

/** The modifiers a scroll rule names. Fn isn't among them: a rule that
 *  leaves it out matches whether or not it is held. */
const HELD: readonly Modifier[] = ['cmd', 'ctrl', 'opt', 'shift'];

/** The rules that shape a notched wheel's scrolling, with any modifiers
 *  held or none, each with an id of its own. */
export function scrollShapingRules(options: FormValues): ScrollRule[] {
  const { style, lines, glideMs } = readScrollShaping(options);
  const points = Math.min(
    lines * GLIDE_POINTS_PER_LINE,
    INPUT_LIMITS.scrollPoints.max,
  );
  const rules: ScrollRule[] = [];
  for (let set = 0; set < 1 << HELD.length; set++) {
    const mods = HELD.filter((_, i) => (set & (1 << i)) !== 0);
    const id = ['wheel', ...mods].join('-');
    const rule: ScrollRule =
      style === 'smooth' && mods.length === 0
        ? { id, continuous: false, change: 'smooth', points, glideMs }
        : { id, continuous: false, change: 'even', lines };
    if (mods.length > 0) rule.mods = mods;
    rules.push(rule);
  }
  return rules;
}
