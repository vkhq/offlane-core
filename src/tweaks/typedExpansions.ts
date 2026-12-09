// SPDX-License-Identifier: GPL-3.0-or-later
// Typed Expansions, as a tweak: while it runs, the input monitor watches for
// every snippet's keyword, outside the apps it is off in, and each match is
// expanded by the launcher (src/launcher/features/expansions.ts). Tweaks
// keeps whether it is on and its settings; the keywords stay with the
// snippets, and the triggers are pushed again whenever they change. Turned
// off, its triggers go from the monitor, so nothing typed is watched for
// it any more, and expansions still waiting are dropped.
import {
  expansionTriggers,
  readExpansionSettings,
} from '../../shared/launcher/expansions';
import { TYPED_EXPANSIONS } from '../../shared/tweaks/catalog';
import type { TypedExpansions } from '../launcher/features/expansions';
import type { OwnTweak, TweakContext } from './index';

/** Its name to the input monitor. */
export const EXPANSIONS_OWNER = 'expansions';

export function typedExpansionsTweak(
  expansions: Pick<
    TypedExpansions,
    'entries' | 'onChange' | 'expand' | 'cancel'
  >,
  log: (message: string) => void = (message) => console.warn(message),
): OwnTweak {
  let running: { ctx: TweakContext; unwatch: () => void } | null = null;

  /** Gives the monitor the triggers as the keywords and settings now are;
   *  why it can't, if it can't. */
  const push = (ctx: TweakContext): string | null => {
    const input = ctx.input;
    if (!input) return 'There is no input monitor';
    const settings = readExpansionSettings(ctx.options());
    const { triggers, delimiter, leftOut } = expansionTriggers(
      expansions.entries(),
      settings,
    );
    if (leftOut > 0) {
      log(`[expansions] ${leftOut} keywords can’t be watched for`);
    }
    const set = input.set(EXPANSIONS_OWNER, {
      rules: { triggers, delimiter },
      match: (match) => {
        if (running?.ctx !== ctx || match.kind !== 'expand') return;
        expansions
          .expand(match, readExpansionSettings(ctx.options()))
          .catch((error: unknown) =>
            log(`[expansions] Expanding failed: ${describe(error)}`),
          );
      },
    });
    return set.ok ? null : set.error;
  };

  return {
    spec: TYPED_EXPANSIONS,
    start(ctx) {
      running = null;
      const problem = push(ctx);
      if (problem) throw new Error(problem);
      const unwatch = expansions.onChange(() => {
        if (running?.ctx !== ctx) return;
        const failed = push(ctx);
        if (failed) ctx.failed(new Error(failed));
      });
      running = { ctx, unwatch };
    },
    stop() {
      const was = running;
      running = null;
      expansions.cancel();
      if (!was) return;
      was.unwatch();
      was.ctx.input?.remove(EXPANSIONS_OWNER);
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
