// SPDX-License-Identifier: GPL-3.0-or-later
// Tweaks: small switches that change how the Mac behaves, each off until the
// person turns it on. What a tweak is, what it needs from macOS, and how it
// is shown. Types only, so the app's pages, the core and the tests all load
// it.
import type { FormField, FormValues } from '../launcher/views';

/** A tweak's name, fixed for ever once shipped: `tidy-links`. */
export type TweakId = string;

/** Where a tweak is listed in the pane, in this order. */
export const TWEAK_GROUPS = [
  'everyday',
  'clipboard',
  'keyboard',
  'mouse',
  'windows',
  'displays',
  'sound',
  'finder',
] as const;
export type TweakGroup = (typeof TWEAK_GROUPS)[number];

/** What macOS must allow before a tweak can run. */
export const TWEAK_NEEDS = [
  'accessibility',
  'input-monitoring',
  'screen-recording',
  'bluetooth',
  'camera',
  'full-disk',
] as const;
export type TweakNeed = (typeof TWEAK_NEEDS)[number];

/** Whether macOS allows one now. `unknown` when it can't be read, which a
 *  tweak treats as not allowed. */
export type NeedState = 'granted' | 'missing' | 'unknown';

/** One of a tweak's settings: the same fields the launcher's forms use, its
 *  `value` being what it starts as. */
export type OptionSpec = FormField;

export interface TweakSpec {
  id: TweakId;
  group: TweakGroup;
  /** In Title Case: "Tidy Copied Links". */
  title: string;
  /** One plain sentence. */
  detail: string;
  needs: TweakNeed[];
  /** The oldest macOS it runs on, as "14.4"; any if none. */
  minMacOS?: string;
  /** It uses a part of macOS Apple doesn't publish, which an update may
   *  take away: the pane says so. */
  privateApi?: boolean;
  options?: OptionSpec[];
}

/** A tweak as the pane shows it, as it is now. */
export interface TweakRow extends TweakSpec {
  /** Whether the person turned it on. */
  on: boolean;
  /** Whether it is doing its work now: on, with all it needs. */
  running: boolean;
  /** What it needs that macOS doesn't allow now, in the order of `needs`. */
  missing: TweakNeed[];
  /** Its settings as they are now, by field id. */
  values: FormValues;
  /** Why it can't be on, in a plain sentence: this Mac's macOS is too old,
   *  or it stopped working and was turned off. */
  error?: string;
}

/** What `tweaks.list` answers. */
export interface TweakList {
  tweaks: TweakRow[];
}

/** What `tweaks.set` takes: a tweak turned on or off, and any of its
 *  settings changed. */
export interface TweakChange {
  id: TweakId;
  on: boolean;
  options?: FormValues;
}

/** A ping that the list has changed, so a pane showing it asks again. */
export const TWEAKS_TOPIC = 'tweaks';
