// SPDX-License-Identifier: GPL-3.0-or-later
// Capture Area, Capture Window, Capture Screen, Capture Last Area Again and
// Capture Scrolling Area as launcher commands, which the person can give
// hotkeys as they can any command. The panel goes first, so what is under
// it can be taken; the capture is taken with the person's own choices of
// delay and shadow; then its card shows (./card.ts), or, where no face
// draws cards, a note by the pointer says it was kept; a toast says why it
// wasn't. The launcher service never touches the screen itself: the helper
// does, through ./captures.ts.
//
// No Electron import.
import { capturedNote } from '../../shared/capture/launcher';
import { SCROLL_WORDS, type ScrollStop } from '../../shared/capture/scroll';
import { captureTargetOf } from '../../shared/capture/types';
import type { OverlayView } from '../../shared/launcher/overlay';
import type { RunResult } from '../../shared/launcher/types';
import { CaptureError, type Captures } from './captures';

/** What takes captures for the commands, and whether a face draws a card
 *  for each, in place of the note. */
export type CaptureTaker = Pick<Captures, 'take'> & {
  carded?: () => boolean;
};

export interface CaptureCommandsDeps {
  captures: () => CaptureTaker | null;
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
      let stopped: ScrollStop | null = null;
      const capture = await captures.take(target, {
        onStopped: (why) => {
          stopped = why;
        },
      });
      // A scrolling capture that stopped by itself says why, as the
      // person may have meant to take more.
      if (capture && stopped) {
        return { kind: 'done', hide: true, toast: SCROLL_WORDS[stopped] };
      }
      if (capture && !captures.carded?.()) {
        this.deps.overlay(capturedNote(capture));
      }
      return { kind: 'done', hide: true };
    } catch (error) {
      if (error instanceof CaptureError) {
        return { kind: 'done', hide: true, toast: error.message };
      }
      throw error;
    }
  }
}
