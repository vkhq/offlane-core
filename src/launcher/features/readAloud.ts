// SPDX-License-Identifier: GPL-3.0-or-later
// Read Aloud: text is read by one of the Mac's own voices, in the Mac
// helper, picked by the text's language. One text is read at a time; a
// new one takes the place of the last. Pausing ends the helper and keeps
// the place, so nothing is left talking; resuming, or a new speed, starts
// it again from the word it was at. It stops at once when the launcher is
// turned off, the core stops, Speak to Type listens or a meeting is
// recorded. Which voice, which speeds and where it goes on from are decided
// in shared/launcher/readAloud.ts. No Electron import: the helper and the
// clipboard are passed in, so unit tests can load it.
import type {
  HelperWatchRequests,
  Voice,
} from '../../../shared/helper/protocol';
import {
  missingVoice,
  nextSpeed,
  pickVoice,
  readableText,
  type ReadingLine,
  readingTitle,
  resumeAt,
  speedText,
  USUAL_SPEED,
} from '../../../shared/launcher/readAloud';
import type { RunResult } from '../../../shared/launcher/types';
import { appHelperProgram, runHelper } from '../../helper/run';
import {
  type HelperWatch,
  watchHelper,
  type WatchListener,
} from '../../helper/watch';

/** Starts the helper reading; stopping the handle ends it at once. */
export type StartSpeaking = (
  request: HelperWatchRequests['speak'],
  listener: WatchListener<'speak'>,
) => HelperWatch;

/** The app's own helper. */
export const appSpeaking: StartSpeaking = (request, listener) =>
  watchHelper({ program: appHelperProgram }, 'speak', listener, request);

export const appVoices = async (): Promise<Voice[]> =>
  (await runHelper('voices', {})).voices;

export interface ReadAloudDeps {
  /** The Mac's voices; rejects where they can't be listed. */
  voices: () => Promise<Voice[]>;
  /** Starts reading; null where there is no helper to. */
  speak: StartSpeaking | null;
  /** The languages the person reads, in the system's order. */
  preferred: () => readonly string[];
  /** What is selected in the app in front, once the panel is out of the
   *  way; null for nothing. */
  selectedText: () => Promise<string | null>;
  /** What is on the clipboard, as text. */
  clipboardText: () => Promise<string>;
  /** The menu bar's menu is to be drawn again. */
  changed: () => void;
  /** Has the panel hide: answering that it did doesn't hide it. */
  hide: () => void;
  /** Says what went wrong once the panel is gone. */
  tell: (title: string, body: string) => void;
}

/** What is being read, and where. */
interface Reading {
  text: string;
  voice: string | null;
  speed: number;
  /** Where the text read now starts in the whole, and the word last
   *  begun, within the whole. */
  start: number;
  word: { from: number; length: number } | null;
  paused: boolean;
  helper: HelperWatch | null;
  /** Counts each helper started, so a late line of one stopped is
   *  ignored. */
  run: number;
}

const nothing = (): RunResult => ({
  kind: 'done',
  hide: false,
  toast: 'Nothing is being read',
  thenHide: true,
});

export class ReadAloud {
  private reading: Reading | null = null;
  /** Counts each text asked for, so one that is still choosing its voice
   *  gives way to a newer one. */
  private asked = 0;
  private runs = 0;
  /** The speed last chosen, kept for the next text while the core runs. */
  private chosenSpeed = USUAL_SPEED;

  constructor(private readonly deps: ReadAloudDeps) {}

  /** Read Aloud: the selected text, else what was copied. */
  async start(): Promise<RunResult> {
    const selected = await this.deps.selectedText().catch(() => null);
    const text =
      selected && selected.trim() !== ''
        ? selected
        : await this.deps.clipboardText().catch(() => '');
    if (text.trim() === '') throw new Error('Select or copy some text first');
    return this.read(text);
  }

  /**
   * Reads `text` aloud in place of anything read now, in a voice of its
   * language. A text in a language no voice here speaks is said so, and
   * nothing is read.
   */
  async read(whole: string): Promise<RunResult> {
    if (whole.trim() === '') throw new Error('There’s nothing to read');
    if (!this.deps.speak) throw new Error('Text can’t be read aloud here');
    const asked = ++this.asked;
    if (this.stopNow()) this.deps.changed();
    const { text, cut } = readableText(whole);
    const voices = await this.deps.voices().catch(() => [] as Voice[]);
    // A newer text was asked for meanwhile, or reading was stopped.
    if (asked !== this.asked) return this.hidden();
    const choice = pickVoice(text, voices, this.deps.preferred());
    if (choice.kind === 'missing')
      throw new Error(missingVoice(choice.language));
    this.reading = {
      text,
      voice: choice.kind === 'voice' ? choice.voice.id : null,
      speed: this.chosenSpeed,
      start: 0,
      word: null,
      paused: false,
      helper: null,
      run: 0,
    };
    this.begin(0);
    return cut
      ? {
          kind: 'done',
          hide: false,
          toast: 'Reading the first part',
          thenHide: true,
        }
      : this.hidden();
  }

  /** Starts the helper reading from `at` in the whole text. */
  private begin(at: number): void {
    const reading = this.reading;
    const speak = this.deps.speak;
    if (!reading || !speak) return;
    const run = ++this.runs;
    reading.run = run;
    reading.start = at;
    reading.paused = false;
    const current = () => this.reading === reading && reading.run === run;
    reading.helper = speak(
      {
        text: reading.text.slice(at),
        voice: reading.voice,
        speed: reading.speed,
      },
      {
        onState: (line) => {
          if (!current()) return;
          if (line.type === 'spoken') {
            this.finish();
            return;
          }
          reading.word = { from: at + line.from, length: line.length };
        },
        onEnd: (error) => {
          if (!current()) return;
          this.finish();
          this.deps.tell('Read Aloud Stopped', error.message);
        },
      },
    );
    this.deps.changed();
  }

  /** All of it has been read, or the helper ended. */
  private finish(): void {
    this.reading?.helper?.stop();
    this.reading = null;
    this.deps.changed();
  }

  /** Ends the helper at once, and forgets what was read. */
  private stopNow(): boolean {
    const reading = this.reading;
    if (!reading) return false;
    this.reading = null;
    reading.helper?.stop();
    return true;
  }

  /** Pauses reading, keeping its place, or goes on from it. */
  pauseOrResume(): RunResult {
    const reading = this.reading;
    if (!reading) return nothing();
    if (reading.paused) {
      this.begin(resumeAt(reading.text, reading.word));
      return this.hidden();
    }
    reading.helper?.stop();
    reading.helper = null;
    reading.paused = true;
    // A later line of the one stopped doesn't move the place.
    reading.run = ++this.runs;
    this.deps.changed();
    return this.hidden();
  }

  /** Done, with the panel hidden for it. */
  private hidden(): RunResult {
    this.deps.hide();
    return { kind: 'done', hide: true };
  }

  /** Stop Reading. */
  stop(): RunResult {
    if (!this.stopNow()) return nothing();
    this.asked += 1;
    this.deps.changed();
    return this.hidden();
  }

  /** Reads faster or slower: from the word it is at, at once, unless
   *  paused. */
  speed(way: 'faster' | 'slower'): RunResult {
    const reading = this.reading;
    if (!reading) return nothing();
    const speed = nextSpeed(reading.speed, way);
    if (speed !== reading.speed) {
      reading.speed = speed;
      this.chosenSpeed = speed;
      if (!reading.paused) {
        reading.helper?.stop();
        this.begin(resumeAt(reading.text, reading.word));
      } else this.deps.changed();
    }
    return {
      kind: 'done',
      hide: false,
      toast: `Reading at ${speedText(speed)}`,
      thenHide: true,
    };
  }

  /** A call or a recording started, or the core is stopping: quiet, at
   *  once. */
  interrupt(): void {
    this.asked += 1;
    if (this.stopNow()) this.deps.changed();
  }

  /** The menu bar's line, while something is read. */
  menuLine(): ReadingLine | null {
    const reading = this.reading;
    if (!reading) return null;
    return {
      title: readingTitle(reading.text),
      paused: reading.paused,
      speed: reading.speed,
      speedText: speedText(reading.speed),
    };
  }
}
