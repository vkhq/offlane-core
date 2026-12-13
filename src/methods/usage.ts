// SPDX-License-Identifier: GPL-3.0-or-later
// Sharing anonymous usage data as methods, under `usage`, which only the
// desktop app holds: no AI app, no command line and no launcher on a
// connection of its own. The person's answer is changed where the question
// is put and where Settings shows what is sent. Each method that changes
// or shows anything also refuses a caller that isn't the app, so the rule
// holds even if another kind of caller is one day given the scope to ask
// how sharing stands.
//
// What a caller reports is untrusted, the app's included: the service
// checks each event against the catalogue and drops what isn't in it, and
// the answer is the same either way, so nothing is learnt by trying. No
// Electron import, so the core can carry it as it is.
import { connectionOf } from '../../shared/core/owner';
import type {
  UsageSent,
  UsageState,
  UsageTrackParams,
} from '../../shared/usage/api';
import { type CallContext, defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import type { UsageService } from '../usage';

export type UsageMethodsDeps = {
  usage: Pick<
    UsageService,
    'state' | 'set' | 'asked' | 'report' | 'focus' | 'recent'
  >;
};

const isPlain = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw);

/** Methods that take nothing refuse anything but nothing or `{}`. */
const none = (raw: unknown): void => {
  if (raw === undefined || raw === null) return;
  if (!isPlain(raw) || Object.keys(raw).length > 0) {
    throw new Error('Invalid request');
  }
};

/** One true or false by `name`, and nothing else beside it. */
const flag = (raw: unknown, name: string): boolean => {
  if (
    !isPlain(raw) ||
    Object.keys(raw).length !== 1 ||
    typeof raw[name] !== 'boolean'
  ) {
    throw new Error('Invalid request');
  }
  return raw[name];
};

const checkOn = (raw: unknown): { on: boolean } => ({ on: flag(raw, 'on') });

const checkFocused = (raw: unknown): { focused: boolean } => ({
  focused: flag(raw, 'focused'),
});

/** An event as it was reported, given on whole for the service to check.
 *  Anything that isn't even the right shape becomes an event with no name,
 *  which is dropped like any other the catalogue doesn't list: this never
 *  throws, so the answer says nothing of what was sent. */
export function checkTrack(raw: unknown): UsageTrackParams {
  return isPlain(raw) ? (raw as UsageTrackParams) : { name: '' };
}

/** Only the desktop app goes on, whatever scopes the caller was given. */
const appOnly = (ctx: CallContext): void => {
  if (ctx.principal.kind !== 'app') throw new Error('Forbidden');
};

/** Adds the usage methods to `registry`. */
export function addUsageMethods(
  registry: Registry,
  deps: UsageMethodsDeps,
): void {
  const { usage } = deps;

  registry.add(
    defineMethod({
      name: 'usage.state',
      scope: 'usage',
      params: none,
      run: (): Promise<UsageState> => usage.state(),
    }),
  );

  registry.add(
    defineMethod({
      name: 'usage.set',
      scope: 'usage',
      params: checkOn,
      run: (ctx, { on }): Promise<UsageState> => {
        appOnly(ctx);
        return usage.set(on);
      },
    }),
  );

  // "Not Now": the question isn't put again, and sharing stays as it is.
  registry.add(
    defineMethod({
      name: 'usage.asked',
      scope: 'usage',
      params: none,
      run: (ctx): Promise<UsageState> => {
        appOnly(ctx);
        return usage.asked();
      },
    }),
  );

  // Always the same answer, whether the event was kept or dropped. What a
  // launcher does is seen by the core itself, so only the app's reports
  // are kept.
  registry.add(
    defineMethod({
      name: 'usage.track',
      scope: 'usage',
      params: checkTrack,
      run: async (ctx, event): Promise<{ ok: true }> => {
        // Shortcuts never holds this scope; were it given it, its reports
        // would be dropped all the same.
        const kind = ctx.principal.kind;
        if (kind !== 'shortcuts') await usage.report(event, kind);
        return { ok: true };
      },
    }),
  );

  // The main window gained or lost focus, which is what time in view is
  // counted from. It ends by itself if the caller's connection closes.
  registry.add(
    defineMethod({
      name: 'usage.focus',
      scope: 'usage',
      params: checkFocused,
      run: (ctx, { focused }): void => {
        appOnly(ctx);
        usage.focus(focused, connectionOf(ctx.owner));
      },
    }),
  );

  // The last events sent, for the person to look at in Settings.
  registry.add(
    defineMethod({
      name: 'usage.recent',
      scope: 'usage',
      params: none,
      run: (ctx): Promise<UsageSent[]> => {
        appOnly(ctx);
        return usage.recent();
      },
    }),
  );
}
