// SPDX-License-Identifier: GPL-3.0-or-later
// The first-run walkthrough: the one owner of where it is and whether it is
// done, kept in launcher.json and forgotten with it on Reset. It never
// changes the hotkey or asks macOS for anything itself: a face does those
// as Settings › Launcher does, and this only says what to draw. No Electron
// import, so unit tests can load it.
import type { PermissionRow } from '../../../shared/launcher/permissions';
import {
  afterStep,
  afterTry,
  showsWalkthrough,
  skipped,
  type WalkStep,
  type WalkTry,
  type Walkthrough,
  type WalkthroughKept,
  walkthroughView,
} from '../../../shared/launcher/walkthrough';
import type { LauncherStore } from '../store';

export interface WalkthroughDeps {
  store: Pick<LauncherStore, 'walkthrough' | 'saveWalkthrough' | 'getSettings'>;
  /** The tests' hidden mode: it is never shown, and nothing is kept. */
  hidden: boolean;
  /** Whether macOS allows Accessibility now. */
  accessibility: () => PermissionRow['state'];
  /** One of the three things was ticked while it may be on screen. */
  changed?: (view: Walkthrough | null) => void;
}

export class WalkthroughFeature {
  constructor(private readonly deps: WalkthroughDeps) {}

  private shows(): boolean {
    return showsWalkthrough({
      kept: this.deps.store.walkthrough(),
      hidden: this.deps.hidden,
    });
  }

  /** The step to draw now, or null where none shows. */
  state(): Walkthrough | null {
    return walkthroughView({
      kept: this.deps.store.walkthrough(),
      hidden: this.deps.hidden,
      hotkey: this.deps.store.getSettings().hotkey,
      accessibility: this.deps.accessibility(),
    });
  }

  /** Keeps `next`, if it differs from what is kept. */
  private keep(next: WalkthroughKept): boolean {
    const kept = this.deps.store.walkthrough();
    if (
      next.done === kept.done &&
      next.step === kept.step &&
      next.tried.length === kept.tried.length
    ) {
      return false;
    }
    this.deps.store.saveWalkthrough(next);
    return true;
  }

  /** The button of the step `from` was pressed: the next step, or null
   *  after the last. */
  next(from: WalkStep): Walkthrough | null {
    if (this.shows()) this.keep(afterStep(this.deps.store.walkthrough(), from));
    return this.state();
  }

  /** Skipped: it is done, and not shown again. */
  skip(): void {
    if (this.shows()) this.keep(skipped(this.deps.store.walkthrough()));
  }

  /** One of the three things was done, anywhere in the launcher. */
  tried(what: WalkTry): void {
    if (!this.shows()) return;
    if (this.keep(afterTry(this.deps.store.walkthrough(), what))) {
      this.deps.changed?.(this.state());
    }
  }
}
