// SPDX-License-Identifier: GPL-3.0-or-later
// The chatter filters: a worn mouse button that turns one click into two,
// or a worn key that types twice, is calmed by dropping a press that comes
// too soon after the same button or key came up. The tap does the timing
// (src/native/input_engine.hpp), with no JavaScript run per event; this
// decides, from a tweak's settings, what it is given to do. No imports of
// Electron, Node or React, so the app's pages load it as well.
import type { FormField, FormValues } from '../launcher/views';
import {
  type ButtonChatterRule,
  INPUT_LIMITS,
  LEFT_BUTTON,
  type RulesPart,
} from '../input/rules';

/** The times offered, in milliseconds: from a bounce no one would notice
 *  being caught, to the slowest a press can be dropped without taking a
 *  quick double click with it. */
export const CHATTER_MS_CHOICES = [30, 50, 80, 100, 150] as const;

/** What each filter starts at. A click is slower to bounce than a key. */
export const CLICK_CHATTER_MS = 80;
export const KEY_CHATTER_MS = 50;

const msField = (value: number): FormField => ({
  id: 'ms',
  label: 'Ignore a Press Within',
  kind: 'dropdown',
  value: String(value),
  options: CHATTER_MS_CHOICES.map((ms) => ({
    value: String(ms),
    label: `${ms} ms`,
  })),
});

/** Which buttons the click filter watches. */
export const CLICK_BUTTONS = ['left', 'all'] as const;
export type ClickButtons = (typeof CLICK_BUTTONS)[number];

export const CLICK_CHATTER_OPTIONS: FormField[] = [
  msField(CLICK_CHATTER_MS),
  {
    id: 'buttons',
    label: 'Buttons',
    kind: 'dropdown',
    value: 'left',
    options: [
      { value: 'left', label: 'Left Button' },
      { value: 'all', label: 'Every Button' },
    ],
  },
];

export const KEY_CHATTER_OPTIONS: FormField[] = [msField(KEY_CHATTER_MS)];

/** A time from a tweak's settings: one of those offered, or what the
 *  filter starts at for anything else. */
export function readChatterMs(value: unknown, fallback: number): number {
  const ms = typeof value === 'string' ? Number(value) : Number.NaN;
  return (CHATTER_MS_CHOICES as readonly number[]).includes(ms) ? ms : fallback;
}

/** The click filter's rules: one for each button it watches, all with the
 *  same time. */
export function clickChatterPart(options: FormValues): RulesPart {
  const ms = readChatterMs(options.ms, CLICK_CHATTER_MS);
  const buttons: ButtonChatterRule[] = [];
  const last = options.buttons === 'all' ? INPUT_LIMITS.button : LEFT_BUTTON;
  for (let button = LEFT_BUTTON; button <= last; button++) {
    buttons.push({ id: `button-${button}`, button, ms });
  }
  return { buttonChatter: buttons };
}

/** The key filter's rule: every key but the modifiers, which the tap
 *  never filters. */
export function keyChatterPart(options: FormValues): RulesPart {
  return {
    keyChatter: [{ id: 'keys', ms: readChatterMs(options.ms, KEY_CHATTER_MS) }],
  };
}
