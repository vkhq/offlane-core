// SPDX-License-Identifier: GPL-3.0-or-later
// What this Mac can do, as methods. Anyone who may read the tool list may
// see it (the lists language options offer and why a tool can't run, never
// the Mac's own answer) and ask for it to be checked again. Asking checks
// the Mac through the helper, so a caller other than Offlane's own app may
// ask at most once a minute; Offlane's app asks when the person presses
// Try Again or comes back to it, as before. Downloading a speech language
// from Apple needs `toolkits`, which only Offlane's own app holds. Opening
// System Settings shows a window, so it stays in the app. This file imports
// no Electron, so the core can carry it as it is.
import {
  type MacView,
  macView,
  type NeedingTool,
} from '../../shared/helper/reasons';
import type { Principal } from '../../shared/core/principal';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { MacCapabilities } from '../helper/capabilities';
import type { SpeechLanguages } from '../helper/speechLanguages';
import { none } from './toolkits';

/** How often a caller other than the app may have the Mac asked again. */
export const REFRESH_GAP_MS = 60_000;

/**
 * Whether `principal` may have the Mac asked again now, `last` being when
 * a caller other than the app last did (0 if never). The app may always:
 * MacCapabilities keeps its own asks apart.
 */
export function mayRefresh(
  principal: Principal,
  last: number,
  now: number,
): boolean {
  return principal.kind === 'app' || last === 0 || now - last >= REFRESH_GAP_MS;
}

export type MacMethodsDeps = {
  capabilities: Pick<MacCapabilities, 'current' | 'recheck'>;
  /** The tools that need macOS, with their names. */
  tools: readonly NeedingTool[];
  /** Downloads speech languages from Apple, when a person asks. */
  speechLanguages: Pick<SpeechLanguages, 'install'>;
  now?: () => number;
};

/** A speech language, by its code: `{ language }`. Whether this Mac has
 *  it is checked by SpeechLanguages before anything is fetched. */
export function languageParams(raw: unknown): { language: string } {
  const { language } =
    typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  if (typeof language !== 'string' || language.length > 32) {
    throw new Error('That language can’t be transcribed on this Mac.');
  }
  return { language };
}

export function macMethods(deps: MacMethodsDeps): Method<unknown, unknown>[] {
  const now = deps.now ?? Date.now;
  /** When a caller other than the app last had the Mac asked again. */
  let lastAsked = 0;
  return [
    defineMethod({
      name: 'mac.view',
      scope: 'catalog.read',
      params: none,
      run: (): MacView => macView(deps.capabilities.current(), deps.tools),
    }),
    defineMethod({
      name: 'mac.refresh',
      scope: 'catalog.read',
      params: none,
      run: (ctx): void => {
        const at = now();
        if (!mayRefresh(ctx.principal, lastAsked, at)) {
          throw new Error(
            'This Mac was checked a moment ago. Try again later.',
          );
        }
        if (ctx.principal.kind !== 'app') lastAsked = at;
        deps.capabilities.recheck();
      },
    }),
    // Answered once the download has ended; this Mac is then asked again.
    defineMethod({
      name: 'mac.installSpeech',
      scope: 'toolkits',
      params: languageParams,
      run: async (_ctx, { language }): Promise<void> => {
        await deps.speechLanguages.install(language);
      },
    }),
  ] as Method<unknown, unknown>[];
}

/** Adds the Mac's methods to `registry`. */
export function addMacMethods(registry: Registry, deps: MacMethodsDeps): void {
  for (const method of macMethods(deps)) registry.add(method);
}
