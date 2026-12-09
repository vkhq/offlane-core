// SPDX-License-Identifier: GPL-3.0-or-later
// The core itself as methods: how it is, stopping it, restarting it and
// quitting it for good. All but quitting need `core.control`, which only
// Offlane's own app may hold, so no AI app can stop the core under the person
// or learn who else is connected. Quitting needs the launcher's scope, which
// only the app and the launcher hold, as either may end all of Offlane from
// its menu bar icon. What a caller sends is untrusted and checked here first.
//
// No Electron import.
import { defineMethod, type Method } from '../api/method';
import type { Registry } from '../api/registry';
import type {
  CoreLife,
  CoreStatus,
  QuitAnswer,
  StopAnswer,
} from '../lifecycle';

export type CoreMethodsDeps = {
  life: Pick<CoreLife, 'status' | 'stop' | 'quit'>;
  /** Restarts the core once the work under way has ended, as when a new
   *  version of the app is put in place (see lifecycle/bundle.ts). */
  restartWhenIdle: () => StopAnswer;
};

/** A request the core methods can't read; it says nothing of what was sent. */
class CoreParamsError extends Error {
  constructor() {
    super('Invalid request.');
    this.name = 'CoreParamsError';
  }
}

/** A plain object's own fields, or a refusal. Nothing at all reads as `{}`. */
function object(raw: unknown): Record<string, unknown> {
  const given = raw ?? {};
  const proto =
    typeof given === 'object' ? Object.getPrototypeOf(given) : undefined;
  if (proto !== Object.prototype && proto !== null) {
    throw new CoreParamsError();
  }
  return given as Record<string, unknown>;
}

/** Nothing at all, or an empty object. */
function none(raw: unknown): undefined {
  if (Object.keys(object(raw)).length > 0) throw new CoreParamsError();
  return undefined;
}

/** `{ force? }`, `force` a boolean, and nothing else. */
export function forceParams(raw: unknown): { force: boolean } {
  const { force = false, ...rest } = object(raw);
  if (Object.keys(rest).length > 0 || typeof force !== 'boolean') {
    throw new CoreParamsError();
  }
  return { force };
}

/**
 * `{ force?, whenIdle? }`, each a boolean, and nothing else. Both at once
 * can't be meant: one stops the jobs, the other waits for them.
 */
export function restartParams(raw: unknown): {
  force: boolean;
  whenIdle: boolean;
} {
  const { whenIdle = false, ...rest } = object(raw);
  const { force } = forceParams(rest);
  if (typeof whenIdle !== 'boolean' || (force && whenIdle)) {
    throw new CoreParamsError();
  }
  return { force, whenIdle };
}

export function coreMethods(deps: CoreMethodsDeps): Method<unknown, unknown>[] {
  const { life } = deps;
  const methods = [
    defineMethod<undefined, CoreStatus>({
      name: 'core.status',
      scope: 'core.control',
      params: none,
      run: () => life.status(),
    }),
    // Refused while jobs run, naming them, unless forced: Settings asks the
    // person first ("2 jobs will be stopped"), as quitting always has.
    defineMethod<{ force: boolean }, StopAnswer>({
      name: 'core.stop',
      scope: 'core.control',
      params: forceParams,
      run: (_ctx, { force }) => life.stop({ force }),
    }),
    // The same for a restart; or, `whenIdle`, once the jobs under way have
    // ended, which is what an app newer than the core asks for: nothing the
    // person started is cut off for an update.
    defineMethod<{ force: boolean; whenIdle: boolean }, StopAnswer>({
      name: 'core.restart',
      scope: 'core.control',
      params: restartParams,
      run: (_ctx, { force, whenIdle }) =>
        whenIdle ? deps.restartWhenIdle() : life.stop({ force, restart: true }),
    }),
    // Quit Offlane ends everything: the core, the app and the launcher.
    // Refused while tool jobs or downloads are under way, counting them,
    // unless forced, so the app or the launcher can ask the person first.
    // Only the app and the launcher may quit the core: the scope says so,
    // and so does this check, in case a scope is ever handed out by mistake.
    defineMethod<{ force: boolean }, QuitAnswer>({
      name: 'core.quit',
      scope: 'launcher',
      params: forceParams,
      run: (ctx, { force }) => {
        const { kind } = ctx.principal;
        if (kind !== 'app' && kind !== 'launcher') {
          throw new Error('Forbidden');
        }
        return life.quit({ force });
      },
    }),
  ];
  return methods as Method<unknown, unknown>[];
}

/** Adds the core's own methods to the table. */
export function addCoreMethods(
  registry: Registry,
  deps: CoreMethodsDeps,
): void {
  for (const method of coreMethods(deps)) registry.add(method);
}
