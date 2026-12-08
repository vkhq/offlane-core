// SPDX-License-Identifier: GPL-3.0-or-later
// Dismiss All Notifications, once the person has turned it on in Settings ›
// Launcher: the command closes every notification on screen, one at a
// time, by pressing its own close action in Notification Center through
// Accessibility, reading the tree again after each. What to press is
// decided in shared/launcher/notificationCenter.ts. Where macOS lays the
// notifications out in a way not known, nothing is pressed, and it stays
// off on that macOS with a note in Settings until the core starts again.
// No Electron import, so unit tests can load it with a fake native part.
import {
  CANT_DISMISS,
  DISMISS_PAUSE_MS,
  dismissStatus,
  MAX_DISMISSALS,
  nextDismissal,
  NOTIFICATIONS_UNKNOWN,
  readAxTree,
} from '../../../shared/launcher/notificationCenter';
import type { SwitchStatus } from '../../../shared/launcher/lastWindow';
import type { RunDone } from '../../../shared/launcher/types';
import type { LauncherNative } from '../../native/launcher';

type Native = Pick<
  LauncherNative,
  'notificationTree' | 'pressNotificationAction'
>;

export interface DismissDeps {
  native: () => Native | null;
  /** Whether the person has turned it on. */
  on: () => boolean;
  /** Whether Offlane has Accessibility; macOS is asked, if `ask`. */
  trusted: (ask: boolean) => boolean;
  /** Which macOS this is: a note that the layout isn't known is for it. */
  macos: () => string;
  hidePanel: () => Promise<void>;
  /** Waits `ms`: a test's own clock. */
  pause: (ms: number) => Promise<void>;
  /** The tests' hidden mode: nothing is read or pressed. */
  hidden: boolean;
}

export class DismissNotifications {
  /** The macOS on which the layout was last found not known, if any. */
  private unknownOn: string | null = null;
  /** One run at a time: a second ↵ meanwhile waits for the first. */
  private running: Promise<RunDone> | null = null;

  constructor(private readonly deps: DismissDeps) {}

  private native(): Required<Native> | null {
    if (this.deps.hidden) return null;
    const native = this.deps.native();
    return native?.notificationTree && native.pressNotificationAction
      ? (native as Required<Native>)
      : null;
  }

  private unknownHere(): boolean {
    return this.unknownOn !== null && this.unknownOn === this.deps.macos();
  }

  /** How it stands, for its row in Settings. */
  status(): SwitchStatus {
    return dismissStatus(
      this.deps.on(),
      this.deps.trusted(false),
      this.native() !== null,
      this.unknownHere(),
    );
  }

  /** About to be turned on: refused where this Mac can't read Notification
   *  Center; macOS is asked for Accessibility the first time, and only
   *  now. A note from before is dropped, to look again. */
  turningOn(): void {
    if (!this.native()) throw new Error(CANT_DISMISS);
    this.unknownOn = null;
    this.deps.trusted(true);
  }

  /** The command: every notification on screen closed. */
  run(): Promise<RunDone> {
    this.running ??= this.dismiss().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async read(native: Required<Native>) {
    return readAxTree(await native.notificationTree());
  }

  private async dismiss(): Promise<RunDone> {
    if (!this.deps.on()) {
      throw new Error(
        'Turn on Dismiss All Notifications in Settings › Launcher first',
      );
    }
    const native = this.native();
    if (!native) throw new Error(CANT_DISMISS);
    if (!this.deps.trusted(false)) {
      // The first time macOS asks; after that only Settings can change it.
      this.deps.trusted(true);
      throw new Error(
        'Dismissing notifications needs Accessibility. Allow it in Settings › Launcher.',
      );
    }
    if (this.unknownHere()) throw new Error(NOTIFICATIONS_UNKNOWN);
    const tree = await this.read(native);
    if (!tree) throw new Error('Notification Center couldn’t be read');
    let step = nextDismissal(tree);
    if (step.kind === 'unknown') {
      this.unknownOn = this.deps.macos();
      throw new Error(NOTIFICATIONS_UNKNOWN);
    }
    if (step.kind === 'none') {
      return {
        kind: 'done',
        hide: false,
        toast: 'No notifications to dismiss',
      };
    }
    // The panel goes first, out of the way of what is pressed.
    await this.deps.hidePanel();
    let misses = 0;
    for (
      let round = 0;
      round < MAX_DISMISSALS && step.kind === 'press';
      round++
    ) {
      if (!(await native.pressNotificationAction(step.path, step.action))) {
        // It may have gone on its own meanwhile; a few misses in a row
        // end it, so nothing is pressed for ever.
        misses += 1;
        if (misses >= 3) break;
      } else {
        misses = 0;
      }
      await this.deps.pause(DISMISS_PAUSE_MS);
      const next = await this.read(native);
      if (!next) break;
      step = nextDismissal(next);
    }
    return { kind: 'done', hide: true };
  }
}
