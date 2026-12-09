// SPDX-License-Identifier: GPL-3.0-or-later
// The Double-Click Filter and the Key Chatter Filter, as tweaks: while one
// runs, the input monitor's tap drops a press that comes too soon after the
// same button or key came up, timing it there with no JavaScript run per
// event. What it is given comes from its settings
// (shared/tweaks/chatter.ts); new settings start it again. Stopped, its
// rules go from the monitor, and every press reaches the apps as before.
import type { FormValues } from '../../shared/launcher/views';
import type { RulesPart } from '../../shared/input/rules';
import {
  CLICK_CHATTER_FILTER,
  KEY_CHATTER_FILTER,
} from '../../shared/tweaks/catalog';
import { clickChatterPart, keyChatterPart } from '../../shared/tweaks/chatter';
import type { TweakSpec } from '../../shared/tweaks/types';
import type { OwnTweak, TweakContext } from './index';

/** Their names to the input monitor. */
export const CLICK_CHATTER_OWNER = 'click-chatter';
export const KEY_CHATTER_OWNER = 'key-chatter';

function filterTweak(
  spec: TweakSpec,
  owner: string,
  partOf: (options: FormValues) => RulesPart,
): OwnTweak {
  let input: NonNullable<TweakContext['input']> | null = null;
  return {
    spec,
    start(ctx) {
      if (!ctx.input)
        throw new Error('This Mac can’t watch the keys or mouse.');
      const given = ctx.input.set(owner, {
        rules: partOf(ctx.options()),
        // A press dropped needs nothing more done, so none is said.
        match: () => {},
      });
      if (!given.ok) throw new Error(given.error);
      input = ctx.input;
    },
    stop() {
      const was = input;
      input = null;
      was?.remove(owner);
    },
  };
}

export const clickChatterFilterTweak = (): OwnTweak =>
  filterTweak(CLICK_CHATTER_FILTER, CLICK_CHATTER_OWNER, clickChatterPart);

export const keyChatterFilterTweak = (): OwnTweak =>
  filterTweak(KEY_CHATTER_FILTER, KEY_CHATTER_OWNER, keyChatterPart);
