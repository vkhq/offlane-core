// SPDX-License-Identifier: GPL-3.0-or-later
// The first-run hints: the one owner of which are done or dismissed, and of
// how often the launcher has been opened, kept in launcher.json and
// forgotten with it on Reset. No Electron import, so unit tests can load
// it.
import {
  HINT_OPENS,
  type HintId,
  hintOf,
  hintsToShow,
} from '../../../../shared/launcher/hints';
import type { ActionId, RunResult } from '../../../../shared/launcher/types';
import type { LauncherStore } from '../store';

export interface HintsDeps {
  store: Pick<LauncherStore, 'hints' | 'saveHints' | 'getSettings'>;
  /** Turns on using Finder's selection, and lets macOS ask. */
  useFinder: () => void;
}

export class Hints {
  constructor(private readonly deps: HintsDeps) {}

  /** The hints to show now. */
  state(): HintId[] {
    const { done, opens } = this.deps.store.hints();
    return hintsToShow({
      done,
      opens,
      finderOn: this.deps.store.getSettings().useFinderSelection,
    });
  }

  /** Whether a row's id is a hint offered now. */
  has(itemId: string): boolean {
    const hint = hintOf(itemId);
    return hint !== null && this.state().includes(hint);
  }

  /** The launcher was opened: counted, up to the number past which no hint
   *  shows, and no further. */
  opened(): void {
    const { done, opens } = this.deps.store.hints();
    if (opens >= HINT_OPENS) return;
    this.deps.store.saveHints({ done: [...done], opens: opens + 1 });
  }

  /** What a hint teaches was done: it goes. */
  done(hint: HintId): void {
    const { done, opens } = this.deps.store.hints();
    if (done.includes(hint)) return;
    this.deps.store.saveHints({ done: [...done, hint], opens });
  }

  /** ↵ or ⌘K on a hint: the Finder one turns it on; any can be dismissed. */
  run(itemId: string, action: ActionId): RunResult {
    const hint = hintOf(itemId);
    if (!hint || !this.has(itemId)) throw new Error('That isn’t offered');
    if (action === 'open' && hint === 'finder') {
      this.deps.useFinder();
      this.done(hint);
      return {
        kind: 'done',
        hide: false,
        toast: 'Turned on. Open the launcher from Finder to use it.',
      };
    }
    if (action !== 'dismiss') throw new Error('That can’t be done to a hint');
    this.done(hint);
    // Said, so the list is asked for again, without it.
    return { kind: 'done', hide: false, toast: 'Dismissed' };
  }
}
