// SPDX-License-Identifier: GPL-3.0-or-later
// Window Layouts: moves and sizes the window in front for each of its
// commands. Where a window goes is decided in shared/windows/layout.ts;
// the native part reads the window and the displays and moves it, which
// needs Accessibility. The one owner of what was done last, which is how
// a half asked for again becomes two thirds. No Electron import: the
// native part and what asks for Accessibility are passed in, so unit
// tests can load it.
import type { RunDone, RunResult } from '../../../shared/launcher/types';
import {
  layoutOf,
  type WindowCommandId,
} from '../../../shared/windows/commands';
import {
  type LastLayout,
  layoutFrame,
  nextStep,
  readDisplays,
  readRect,
  readWindow,
  settled,
} from '../../../shared/windows/layout';
import type { LauncherNative } from '../../native/launcher';

export interface WindowLayoutDeps {
  native: () => Pick<
    LauncherNative,
    'focusedWindow' | 'setWindowFrame' | 'screens'
  > | null;
  /** Whether Offlane has Accessibility; has macOS ask, if `ask`. */
  trusted: (ask: boolean) => boolean;
  hidePanel: () => Promise<void>;
}

const note = (toast: string): RunDone => ({ kind: 'done', hide: false, toast });

export class WindowLayouts {
  /** The last command done, for one asked for again to go on from. Kept
   *  in memory only, and forgotten with the launcher. */
  private last: LastLayout | null = null;

  constructor(private readonly deps: WindowLayoutDeps) {}

  /** The native part, if it can do all three things. */
  private native() {
    const native = this.deps.native();
    return native?.focusedWindow && native.setWindowFrame && native.screens
      ? {
          window: () => native.focusedWindow?.(),
          move: (pid: number, frame: LastLayout['frame']) =>
            readRect(native.setWindowFrame?.(pid, frame)),
          displays: () => native.screens?.(),
        }
      : null;
  }

  /** Nothing is remembered of the last command: the launcher was turned
   *  off, or reset. */
  forget(): void {
    this.last = null;
  }

  /**
   * Does a command on the window in front. Without Accessibility macOS is
   * asked for it, the first time, and nothing is moved. What can't be
   * done to this window (there is none, it is in full screen, there is no
   * other display) is said in the panel, which then stays.
   */
  async run(id: WindowCommandId): Promise<RunResult> {
    const native = this.native();
    if (!native) throw new Error('Windows can’t be moved on this Mac');
    if (!this.deps.trusted(false)) {
      // The first time macOS asks; after that only Settings can change it.
      this.deps.trusted(true);
      throw new Error(
        'Moving windows needs Accessibility. Allow it in Settings › Launcher.',
      );
    }
    const window = readWindow(native.window());
    if (!window) return note('There is no window to move');
    if (window.fullScreen) {
      return note('A window in full screen can’t be moved');
    }
    const command = layoutOf(id);
    const step = nextStep(this.last, command, window);
    const to = layoutFrame(
      command,
      window,
      readDisplays(native.displays()),
      step,
    );
    if ('cant' in to) {
      return note(
        to.cant === 'one-display'
          ? 'There is only one display'
          : 'There is no display to lay out on',
      );
    }
    // The panel goes first, so the window is in front again as it moves.
    await this.deps.hidePanel();
    let frame = native.move(window.pid, to.frame);
    if (!frame) {
      this.last = null;
      throw new Error('That window couldn’t be moved');
    }
    // An app that wouldn’t take the size may have left it off the edge.
    const inside = settled(frame, to.display.visible);
    if (inside) frame = native.move(window.pid, inside) ?? frame;
    this.last = { pid: window.pid, command, step, frame };
    return { kind: 'done', hide: true };
  }
}
