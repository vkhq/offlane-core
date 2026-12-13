// SPDX-License-Identifier: GPL-3.0-or-later
// Break nudges as methods: what the person chose and how long they have
// been working, changing it, and Later or Skip for a nudge a face shows.
// Each needs `settings`, which no grant may hold. Every argument is
// untrusted and checked here. No Electron import.
import { checkBreakChange } from '../../shared/breaks/breaks';
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type { BreakNudges } from '../breaks/nudges';

export type BreakMethodsDeps = {
  breaks: Pick<BreakNudges, 'state' | 'set' | 'later' | 'skip'>;
};

/** No params at all: anything given is refused. */
function none(raw: unknown) {
  const given = raw ?? {};
  if (
    typeof given !== 'object' ||
    Array.isArray(given) ||
    Object.keys(given).length > 0
  ) {
    throw new Error('Invalid request');
  }
  return {};
}

export function breakMethods(
  deps: BreakMethodsDeps,
): Method<unknown, unknown>[] {
  const { breaks } = deps;
  const methods = [
    // What the person chose, and how long the stretch of work has gone on.
    defineMethod({
      name: 'breaks.state',
      scope: 'settings',
      params: none,
      run: () => breaks.state(),
    }),
    // Turns nudges on or off, or changes how long a stretch or Later is.
    defineMethod({
      name: 'breaks.set',
      scope: 'settings',
      params: (raw) => {
        const change = checkBreakChange(raw);
        if (!change) throw new Error('Invalid request');
        return change;
      },
      run: (_ctx, change) => breaks.set(change),
    }),
    // Later: the same stretch goes on, with a nudge again after a while.
    defineMethod({
      name: 'breaks.later',
      scope: 'settings',
      params: none,
      run: () => {
        breaks.later();
        return breaks.state();
      },
    }),
    // Skip: no break this time; a new stretch starts now.
    defineMethod({
      name: 'breaks.skip',
      scope: 'settings',
      params: none,
      run: () => {
        breaks.skip();
        return breaks.state();
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

export function addBreakMethods(
  registry: Registry,
  deps: BreakMethodsDeps,
): void {
  for (const method of breakMethods(deps)) registry.add(method);
}
