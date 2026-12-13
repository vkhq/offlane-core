// SPDX-License-Identifier: GPL-3.0-or-later
// Capture Area, Capture Window, Capture Screen and Capture Last Area Again
// as launcher commands, which the person can give hotkeys as they can any
// command. The panel goes first, so what is under it can be taken; the
// capture is taken with the person's own choices of delay and shadow; and
// a note by the pointer says it was kept, or a toast why it wasn't. The
// launcher service never touches the screen itself: the helper does,
// through ./captures.ts.
//
// No Electron import.
import { capturedNote } from '../../shared/capture/launcher';
import { captureTargetOf } from '../../shared/capture/types';
import type { OverlayView } from '../../shared/launcher/overlay';
import type { RunResult } from '../../shared/launcher/types';
import { CaptureError, type Captures } from './captures';

export interface CaptureCommandsDeps {
  captures: () => Pick<Captures, 'take'> | null;
  hidePanel: () => Promise<void>;
  /** Asks the launcher's screen for an overlay; whether it could. */
  overlay: (view: OverlayView) => boolean;
}

export class CaptureCommands {
  constructor(private readonly deps: CaptureCommandsDeps) {}

  async run(commandId: string): Promise<RunResult> {
    const target = captureTargetOf(commandId);
    const captures = this.deps.captures();
    if (!target || !captures) throw new Error('That isn’t offered');
    await this.deps.hidePanel();
    try {
      const capture = await captures.take(target);
      if (capture) this.deps.overlay(capturedNote(capture));
      return { kind: 'done', hide: true };
    } catch (error) {
      if (error instanceof CaptureError) {
        return { kind: 'done', hide: true, toast: error.message };
      }
      throw error;
    }
  }
}
