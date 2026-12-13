// SPDX-License-Identifier: GPL-3.0-or-later
// Record Area, Record Window and Record Screen as launcher commands, with
// Pause or Resume Recording and Stop Recording, each of which the person can
// give a hotkey as they can any command. The panel goes first, so what is
// under it can be recorded. Once a recording is stopped from here, the
// launcher shows holding it, with the tools for a video: What's Next?. Why a
// recording couldn't start or stop is said in a toast. The launcher service
// never touches the screen itself: the helper does, through ./recording.ts.
//
// No Electron import.
import { recordCommandOf } from '../../shared/capture/recording';
import type { RunResult } from '../../shared/launcher/types';
import { RecordError, type ScreenRecordings } from './recording';

/** What records for the commands, and where a recording kept is, under
 *  the name it leaves Offlane's folder by. */
export type Recorder = Pick<ScreenRecordings, 'start' | 'toggle' | 'stop'> & {
  fileOf: (id: string) => Promise<string | null>;
};

export interface RecordCommandsDeps {
  recordings: () => Recorder | null;
  hidePanel: () => Promise<void>;
  /** Shows the launcher holding a file, with the tools for it. */
  whatsNext: (file: string) => Promise<void>;
}

export class RecordCommands {
  constructor(private readonly deps: RecordCommandsDeps) {}

  async run(commandId: string): Promise<RunResult> {
    const what = recordCommandOf(commandId);
    const recordings = this.deps.recordings();
    if (!what || !recordings) throw new Error('That isn’t offered');
    try {
      if (what === 'pause') {
        // The state as it was asked: the helper pauses or resumes next.
        const state = recordings.toggle();
        return {
          kind: 'done',
          hide: true,
          toast: state.state === 'paused' ? 'Resuming' : 'Pausing',
        };
      }
      await this.deps.hidePanel();
      if (what === 'stop') {
        const capture = await recordings.stop();
        const file = capture && (await recordings.fileOf(capture.id));
        if (!file) return { kind: 'done', hide: true };
        await this.deps.whatsNext(file);
        return { kind: 'done', hide: false };
      }
      // Answered once macOS is recording; the face's bar takes it on.
      await recordings.start(what);
      return { kind: 'done', hide: true };
    } catch (error) {
      if (error instanceof RecordError) {
        return { kind: 'done', hide: true, toast: error.message };
      }
      throw error;
    }
  }
}
