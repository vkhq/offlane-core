// SPDX-License-Identifier: GPL-3.0-or-later
// Tweaks as methods. Both need `settings`, which no grant may hold: a tweak
// changes how the whole Mac behaves, and turning one on may have macOS ask
// the person for a permission, so only Offlane's own clients reach them.
// What is asked is checked whole before any tweak is looked at. No Electron
// import, so unit tests load it as it is.
import { readTweakChange } from '../../shared/tweaks/decide';
import type { TweakList, TweakRow } from '../../shared/tweaks/types';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { Tweaks } from '../tweaks';
import { none } from './toolkits';

export interface TweaksMethodsDeps {
  tweaks: Pick<Tweaks, 'list' | 'set'>;
}

export function tweaksMethods(
  deps: TweaksMethodsDeps,
): Method<unknown, unknown>[] {
  return [
    // Looks at macOS's permissions again first, so a tweak given one in
    // System Settings meanwhile starts, and its row says so.
    defineMethod({
      name: 'tweaks.list',
      scope: 'settings',
      params: none,
      run: async (): Promise<TweakList> => ({
        tweaks: await deps.tweaks.list(),
      }),
    }),
    defineMethod({
      name: 'tweaks.set',
      scope: 'settings',
      params: readTweakChange,
      run: (_ctx, change): Promise<TweakRow> => deps.tweaks.set(change),
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds the tweaks' methods to `registry`. */
export function addTweaksMethods(
  registry: Registry,
  deps: TweaksMethodsDeps,
): void {
  for (const method of tweaksMethods(deps)) registry.add(method);
}
