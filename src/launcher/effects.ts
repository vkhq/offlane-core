// SPDX-License-Identifier: GPL-3.0-or-later
// Collects what one call of the launcher's service asks the screen to do.
// Each call has a list of its own, found through the call's async context,
// so two calls under way at once never mix theirs. What a call waits on
// (the panel gone before a script runs, a paste's answer) is carried out
// at once with everything listed before it, so the order is always the one
// the call asked for; the rest goes back with its answer. No Electron
// import: the screen carries effects out, passed in as `carryOut`.
import { AsyncLocalStorage } from 'node:async_hooks';

import type { Acted, Effect } from '../../../shared/launcher/effects';

/** Carries effects out in order; answers what the last one did (false for
 *  a paste that couldn't be made). */
export type CarryOut = (effects: Effect[]) => Promise<boolean>;

/** One call's list, closed once the call has answered: work it started
 *  that goes on after (a run's ending) has its effects carried out at once. */
interface Call {
  effects: Effect[];
  open: boolean;
}

export class Effects {
  private readonly calls = new AsyncLocalStorage<Call>();

  constructor(
    private readonly carryOut: CarryOut,
    private readonly log: (message: string, error: unknown) => void = (
      message,
      error,
    ) => console.error(message, error),
  ) {}

  /** Runs one call, collecting what it asks of the screen: what it has not
   *  had carried out yet comes back with its answer. */
  async collect<T>(fn: () => T | Promise<T>): Promise<Acted<Awaited<T>>> {
    const call: Call = { effects: [], open: true };
    try {
      const value = await this.calls.run(call, fn);
      return { value, effects: call.effects.splice(0) };
    } finally {
      call.open = false;
    }
  }

  /** Lists an effect for the call under way. Outside a call (a timer, a
   *  hotkey), it is carried out at once. */
  add(...effects: Effect[]): void {
    const list = this.list();
    if (list) {
      list.push(...effects);
      return;
    }
    this.carryOut(effects).catch((error) =>
      this.log('[launcher] Couldn’t do what was asked:', error),
    );
  }

  /** Lists an effect and has everything listed so far carried out now, for
   *  a call that goes on only once it is done. What it answered. */
  async now(effect: Effect): Promise<boolean> {
    const list = this.list();
    if (!list) return this.carryOut([effect]);
    list.push(effect);
    return this.carryOut(list.splice(0));
  }

  /** The list of the call under way, if it hasn't answered yet. */
  private list(): Effect[] | null {
    const call = this.calls.getStore();
    return call?.open ? call.effects : null;
  }

  /** Has everything listed so far carried out now. */
  async flush(): Promise<void> {
    const list = this.list();
    if (list && list.length > 0) await this.carryOut(list.splice(0));
  }
}
