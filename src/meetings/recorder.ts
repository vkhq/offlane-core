// SPDX-License-Identifier: GPL-3.0-or-later
// Record Meeting: the microphone and the Mac's own sound, recorded together
// as one take, with a transcript written while the meeting goes on. The app
// captures both streams and sends their pieces here, each stamped with where
// it starts; they are put on one timeline and mixed (the rules are pure, in
// shared/meetings/), and the take is written to disk as it grows, through
// the recorder's own takes, so a crash loses at most the last moment of it.
//
// Each stream is also cut into pieces at its pauses, as Speak to Type's is,
// and each piece written as words by the speech engine picked in Settings,
// one at a time and in order; a window is told of each line as it is
// written. When the meeting ends, the last words are written, the take is
// kept in the Recordings Library as an M4A, and the transcript beside it as
// a text file. Where the take can't be made into a recording, it is handed
// back as a saved file, and the transcript with it: nothing heard is lost.
//
// One meeting at a time, and only its caller adds to it, ends it or throws
// it away. The caller's connection closing ends it as Stop would: the
// meeting is the person's, and outlives the window that recorded it.
//
// No Electron import: the takes, the library, the engines and the folder
// pieces are written in are passed in, so the tests run it with fakes.
import { randomUUID } from 'node:crypto';
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { onConnection, type OwnerKey } from '../../shared/core/owner';
import type { EngineOffer } from '../../shared/engines';
import type {
  HelperRequests,
  HelperSegment,
  HelperWord,
} from '../../shared/helper/protocol';
import { CAPTURE_RATE } from '../../shared/helper/protocol';
import {
  pieceText,
  SpeechCutter,
  type SpeechPiece,
  speakEngine,
  speakLanguage,
  vocabularyWords,
  wavOf,
} from '../../shared/launcher/speakText';
import { wavType } from '../../shared/media/wav';
import {
  bytesOf,
  MeetingMixer,
  type MeetingSource,
  type MixStep,
  SpeechRate,
} from '../../shared/meetings/mix';
import {
  type MeetingLine,
  type MeetingLinePage,
  type MeetingState,
  NO_MEETING,
} from '../../shared/meetings/api';
import {
  MeetingTranscript,
  meetingName,
  NO_ENGINE_NOTE,
  PIECE_FAILED_NOTE,
  transcriptText,
} from '../../shared/meetings/transcript';
import type { LibraryRecording } from '../../shared/recordings/library';
import {
  MAX_WORDS,
  shiftWords,
  type TimedWord,
  tidyWords,
  type WordTimes,
  wrongScript,
} from '../../shared/text/words';
import type { SavedFile } from '../../shared/types';
import type { HelperRunOptions } from '../helper/run';
import type { RecordingsLibrary } from '../recordings/library';
import type { Recordings } from '../tools/recordings';

/** The speech engines, as the core's engines offer them. */
export interface MeetingEngines {
  /** The engines that could write the words, on this Mac now. */
  offers(): EngineOffer[];
  /** Has engine `id` transcribe a sound file; its lines come through
   *  `options.onSegment`. */
  transcribe(
    id: string,
    request: HelperRequests['transcribe'],
    options: HelperRunOptions,
  ): Promise<unknown>;
}

export interface MeetingDeps {
  /** The takes the meeting's sound is written to as it grows. */
  recordings: Pick<Recordings, 'begin' | 'append' | 'finish' | 'discard'>;
  /** Where a meeting is kept once it ends. */
  library: Pick<RecordingsLibrary, 'state' | 'keep' | 'keepText'>;
  /** Registers a file like a dropped one, so it is named by a token. */
  saveFile: (
    file: string,
    info: { name: string; size: number; type: string },
  ) => SavedFile;
  /** Null where no speech engines are, and then no transcript is made. */
  engines: MeetingEngines | null;
  /** The engine picked in Settings, and the person's vocabulary. */
  settings: () => { engine: string | null; vocabulary: string[] };
  /** The Mac's language, which the meeting is taken to be in. */
  locale: () => string;
  /** The core's own folder for a meeting's pieces and, where it couldn't
   *  be kept, its transcript. */
  dir: string;
  /** Told of the state whenever it changes. */
  changed?: (state: MeetingState) => void;
  /** Told of each line as it is written or grows. */
  line?: (line: MeetingLine) => void;
  now?: () => number;
  log?: (message: string) => void;
}

/** What ending a meeting gives. Where the take couldn't be made into a
 *  recording, or the transcript couldn't be kept beside it, what wasn't
 *  kept is handed back as a saved file, and `problem` says why. */
export type MeetingSaved = {
  /** The recording it became in the library; null where it couldn't be
   *  made. */
  recording: LibraryRecording | null;
  /** Where it couldn't, the take, a WAV. */
  take: SavedFile | null;
  /** Whether a transcript was kept beside the recording. None is made
   *  where no speech engine could write one. */
  transcriptKept: boolean;
  /** Where one was made but couldn't be kept there, the transcript. */
  transcript: SavedFile | null;
  problem: string | null;
};

/** Pieces of a meeting's own connection: an owner key no client is ever
 *  given, so the recorder's takes are never let go of with a connection. */
const TAKE_OWNER = 'core-meeting:take' as OwnerKey;

const NO_FOLDER = 'Choose a folder for your recordings.';
const BUSY = 'A meeting is already being recorded.';
const NOT_YOURS = 'Invalid recording';

const day = 24 * 60 * 60 * 1000;

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One meeting, from its first piece to its keeping. */
class Meeting {
  readonly id = randomUUID();
  readonly mixer: MeetingMixer;
  readonly transcript = new MeetingTranscript();
  readonly cutters = new Map<MeetingSource, SpeechCutter>();
  readonly rates = new Map<MeetingSource, SpeechRate>();
  readonly stopper = new AbortController();
  /** Pieces are written one at a time, in the order they were cut. */
  writing: Promise<void> = Promise.resolve();
  waiting = 0;
  note: string | null = null;
  recording = true;
  saving: Promise<MeetingSaved> | null = null;
  /** The folder each piece's sound file is written in, made the first
   *  time. */
  folder: Promise<string> | null = null;
  files = 0;
  /** Each word heard, with its times from the start, in the order the
   *  pieces were written. */
  readonly words: TimedWord[] = [];

  constructor(
    readonly owner: OwnerKey,
    readonly take: string,
    readonly started: number,
    readonly sources: MeetingSource[],
    rate: number,
    readonly engine: EngineOffer | null,
    readonly language: string,
    readonly vocabulary: string[],
  ) {
    this.mixer = new MeetingMixer(rate, sources);
    if (engine) {
      for (const source of sources) {
        this.cutters.set(source, new SpeechCutter());
        this.rates.set(source, new SpeechRate(rate));
      }
    }
  }

  get title(): string {
    return meetingName(new Date(this.started));
  }

  /** Adds a piece's words, up to the most a transcript keeps. */
  keepWords(words: readonly TimedWord[]): void {
    const room = MAX_WORDS - this.words.length;
    if (room > 0) this.words.push(...words.slice(0, room));
  }

  /** The meeting's words with their times, in the order they were said,
   *  to be kept beside its transcript; none where none were heard, or the
   *  engine wrote them in another script. */
  wordTimes(): WordTimes | undefined {
    if (!this.engine || this.words.length === 0) return undefined;
    // Both sides of a meeting are heard at once, so their words are put in
    // the order they were said.
    const words = tidyWords([...this.words].sort((a, b) => a.start - b.start));
    if (words.length === 0 || wrongScript(this.language, words)) {
      return undefined;
    }
    return { words, language: this.language, engine: this.engine.id };
  }
}

export class MeetingRecorder {
  private meeting: Meeting | null = null;

  constructor(private readonly deps: MeetingDeps) {}

  private log(message: string): void {
    (this.deps.log ?? console.warn)(`[meeting] ${message}`);
  }

  /** How the meeting stands now. */
  state(): MeetingState {
    const meeting = this.meeting;
    if (!meeting) return { ...NO_MEETING };
    return {
      id: meeting.id,
      recording: meeting.recording,
      saving: meeting.saving !== null,
      started: meeting.started,
      sources: [...meeting.sources],
      engine: meeting.engine?.name ?? null,
      note: meeting.engine ? meeting.note : NO_ENGINE_NOTE,
      lines: meeting.transcript.length,
      waiting: meeting.waiting,
    };
  }

  private changed(): void {
    try {
      this.deps.changed?.(this.state());
    } catch (error) {
      this.log(`The state couldn’t be told: ${describe(error)}`);
    }
  }

  /** The transcript's lines after line `after`, a page at a time. */
  lines(after: number, limit: number): MeetingLinePage {
    return (
      this.meeting?.transcript.page(after, limit) ?? {
        lines: [],
        next: null,
      }
    );
  }

  private engine(): EngineOffer | null {
    if (!this.deps.engines) return null;
    try {
      return speakEngine(
        this.deps.engines.offers(),
        this.deps.settings().engine,
      );
    } catch (error) {
      this.log(`The speech engines couldn’t be listed: ${describe(error)}`);
      return null;
    }
  }

  /**
   * Starts a meeting for `owner`, recorded at `rate` from `sources`; gives
   * the state it starts in. Refused while another is being recorded or
   * saved, and until the Recordings Library has a folder to keep it in.
   */
  begin(owner: OwnerKey, rate: number, sources: MeetingSource[]): MeetingState {
    if (this.meeting) throw new Error(BUSY);
    if (!this.deps.library.state().folder) throw new Error(NO_FOLDER);
    const engine = this.engine();
    const settings = this.deps.settings();
    const started = (this.deps.now ?? Date.now)();
    // Checked before the take is made, so a bad rate leaves nothing.
    const mixer = new MeetingMixer(rate, sources);
    const take = this.deps.recordings.begin(
      TAKE_OWNER,
      wavType({ sampleRate: mixer.rate, channels: 1 }),
      new Date(started),
    );
    this.meeting = new Meeting(
      owner,
      take,
      started,
      [...sources],
      rate,
      engine,
      engine ? speakLanguage(this.deps.locale(), engine.languages) : '',
      vocabularyWords(settings.vocabulary),
    );
    this.changed();
    return this.state();
  }

  /** The meeting `owner` is recording, by its id; anything else is
   *  refused. */
  private own(owner: OwnerKey, id: string): Meeting {
    const meeting = this.meeting;
    if (!meeting || meeting.id !== id || meeting.owner !== owner) {
      throw new Error(NOT_YOURS);
    }
    return meeting;
  }

  /** Adds a piece of `source`, which starts `at` samples into the
   *  meeting. */
  append(
    owner: OwnerKey,
    id: string,
    source: MeetingSource,
    at: number,
    samples: Int16Array,
  ): void {
    const meeting = this.own(owner, id);
    if (!meeting.recording) throw new Error('That meeting has ended.');
    this.carry(meeting, meeting.mixer.push(source, at, samples));
  }

  /** Writes what was mixed to the take, and hands each stream's new
   *  samples to its transcript. */
  private carry(meeting: Meeting, step: MixStep): void {
    if (step.mixed.length > 0) {
      this.deps.recordings.append(
        TAKE_OWNER,
        meeting.take,
        bytesOf(step.mixed),
      );
    }
    if (!meeting.engine) return;
    let queued = false;
    for (const { source, samples } of step.placed) {
      const heard = meeting.rates.get(source)?.push(samples);
      const cutter = meeting.cutters.get(source);
      if (!heard || !cutter) continue;
      for (const piece of cutter.push(heard)) {
        this.queue(meeting, source, piece);
        queued = true;
      }
    }
    if (queued) this.changed();
  }

  private queue(
    meeting: Meeting,
    source: MeetingSource,
    piece: SpeechPiece,
  ): void {
    meeting.waiting += 1;
    meeting.writing = meeting.writing.then(async () => {
      try {
        if (meeting.stopper.signal.aborted) return;
        const { text, words } = await this.write(meeting, piece);
        if (meeting.stopper.signal.aborted) return;
        meeting.keepWords(words);
        const toMs = (samples: number) =>
          Math.round((samples / CAPTURE_RATE) * 1000);
        const line = meeting.transcript.add({
          source,
          start: toMs(piece.start),
          end: toMs(piece.start + piece.samples.length),
          text,
          overlaps: piece.overlaps,
        });
        if (line) this.deps.line?.(line);
      } catch (error) {
        if (meeting.stopper.signal.aborted) return;
        meeting.note = PIECE_FAILED_NOTE;
        this.log(`A piece couldn’t be written: ${describe(error)}`);
      } finally {
        meeting.waiting -= 1;
        if (this.meeting === meeting) this.changed();
      }
    });
  }

  /** The words the engine hears in one piece, and each word with its
   *  times from the start of the meeting. */
  private async write(
    meeting: Meeting,
    piece: SpeechPiece,
  ): Promise<{ text: string; words: TimedWord[] }> {
    const engines = this.deps.engines;
    const engine = meeting.engine;
    if (!engines || !engine) return { text: '', words: [] };
    const file = await this.soundFile(
      meeting,
      wavOf(piece.samples, CAPTURE_RATE),
    );
    try {
      const segments: HelperSegment[] = [];
      const heard: HelperWord[] = [];
      await engines.transcribe(
        engine.id,
        {
          audio: file,
          language: meeting.language,
          ...(meeting.vocabulary.length > 0 && {
            vocabulary: meeting.vocabulary,
          }),
          words: true,
        },
        {
          signal: meeting.stopper.signal,
          inputSeconds: piece.samples.length / CAPTURE_RATE,
          onSegment: (segment) => segments.push(segment),
          onWords: (words) => heard.push(...words),
        },
      );
      return {
        text: pieceText(segments),
        words: shiftWords(tidyWords(heard), piece.start / CAPTURE_RATE),
      };
    } finally {
      await rm(file, { force: true });
    }
  }

  /** A new sound file in the meeting's private folder. */
  private async soundFile(
    meeting: Meeting,
    sound: Uint8Array,
  ): Promise<string> {
    meeting.folder ??= (async () => {
      await mkdir(this.deps.dir, { recursive: true, mode: 0o700 });
      const made = await mkdtemp(path.join(this.deps.dir, 'pieces-'));
      await chmod(made, 0o700);
      return made;
    })();
    // A folder that couldn't be made is tried again next time.
    const folder = await meeting.folder.catch((error) => {
      meeting.folder = null;
      throw error;
    });
    meeting.files += 1;
    const file = path.join(folder, `piece-${meeting.files}.wav`);
    await writeFile(file, sound, { mode: 0o600 });
    return file;
  }

  private async removePieces(meeting: Meeting): Promise<void> {
    const folder = meeting.folder;
    if (!folder) return;
    meeting.folder = null;
    const made = await folder.catch(() => null);
    if (made) await rm(made, { recursive: true, force: true });
  }

  /**
   * Ends the meeting `owner` is recording: the last words are written, and
   * the take and its transcript are kept. Asked twice, both are given the
   * same answer.
   */
  finish(owner: OwnerKey, id: string): Promise<MeetingSaved> {
    const meeting = this.own(owner, id);
    return this.end(meeting);
  }

  private end(meeting: Meeting): Promise<MeetingSaved> {
    if (meeting.saving) return meeting.saving;
    meeting.recording = false;
    try {
      this.carry(meeting, meeting.mixer.end());
      for (const [source, cutter] of meeting.cutters) {
        for (const piece of cutter.end()) this.queue(meeting, source, piece);
      }
    } catch (error) {
      // What was already written is kept all the same.
      this.log(
        `The last of the meeting couldn’t be written: ${describe(error)}`,
      );
    }
    meeting.saving = this.save(meeting).finally(() => {
      if (this.meeting === meeting) this.meeting = null;
      this.changed();
    });
    this.changed();
    return meeting.saving;
  }

  private async save(meeting: Meeting): Promise<MeetingSaved> {
    await meeting.writing;
    await this.removePieces(meeting).catch((error) =>
      this.log(`Its pieces couldn’t be removed: ${describe(error)}`),
    );
    const text = meeting.engine
      ? transcriptText(meeting.title, meeting.transcript.lines())
      : null;
    const take = this.deps.recordings.finish(TAKE_OWNER, meeting.take);
    const name = `${meeting.title}.wav`;
    let recording: LibraryRecording;
    try {
      recording = await this.deps.library.keep(
        { path: take.path, name },
        // Its own: the call that asked may go, and the meeting is kept.
        new AbortController().signal,
      );
    } catch (error) {
      return {
        recording: null,
        take: this.deps.saveFile(take.path, {
          name,
          size: take.size,
          type: take.type,
        }),
        transcriptKept: false,
        transcript:
          text === null ? null : await this.keepTextHere(meeting, text),
        problem:
          error instanceof Error && error.message !== 'Cancelled'
            ? error.message
            : 'The meeting wasn’t added to the library.',
      };
    }
    if (text === null) {
      return {
        recording,
        take: null,
        transcriptKept: false,
        transcript: null,
        problem: null,
      };
    }
    try {
      await this.deps.library.keepText(
        recording.title,
        text,
        meeting.wordTimes(),
      );
      return {
        recording,
        take: null,
        transcriptKept: true,
        transcript: null,
        problem: null,
      };
    } catch (error) {
      return {
        recording,
        take: null,
        transcriptKept: false,
        transcript: await this.keepTextHere(meeting, text),
        problem: describe(error),
      };
    }
  }

  /** The transcript as a saved file in the core's own folder, where it
   *  couldn't be kept in the library; null where it couldn't be written. */
  private async keepTextHere(
    meeting: Meeting,
    text: string,
  ): Promise<SavedFile | null> {
    try {
      const folder = path.join(this.deps.dir, meeting.id);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      const name = `${meeting.title}.txt`;
      const file = path.join(folder, name);
      await writeFile(file, text, {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      });
      return this.deps.saveFile(file, {
        name,
        size: Buffer.byteLength(text),
        type: 'text/plain',
      });
    } catch (error) {
      this.log(`The transcript couldn’t be written: ${describe(error)}`);
      return null;
    }
  }

  /** Throws the meeting `owner` is recording away: its sound, its pieces
   *  and its transcript. */
  async discard(owner: OwnerKey, id: string): Promise<void> {
    const meeting = this.own(owner, id);
    if (meeting.saving) throw new Error('That meeting has ended.');
    this.meeting = null;
    meeting.recording = false;
    meeting.stopper.abort();
    this.deps.recordings.discard(TAKE_OWNER, meeting.take);
    this.changed();
    await meeting.writing;
    await this.removePieces(meeting);
  }

  /**
   * A connection closed: a meeting it was recording ends as Stop would end
   * it, and is kept. It is the person's, and outlives the window.
   */
  forgetConnection(connection: string): void {
    const meeting = this.meeting;
    if (!meeting || !onConnection(meeting.owner, connection)) return;
    this.end(meeting).catch((error) =>
      this.log(`The meeting couldn’t be kept: ${describe(error)}`),
    );
  }

  /**
   * The core is stopping: nothing more is written, and no piece is left on
   * disk. A meeting still being recorded is left as a take cut short, which
   * is offered back as the next one starts, as a crash would leave it; one
   * being saved is kept with the lines written so far.
   */
  async stop(): Promise<void> {
    const meeting = this.meeting;
    if (!meeting) return;
    meeting.stopper.abort();
    if (meeting.saving) return;
    this.meeting = null;
    meeting.recording = false;
    await meeting.writing;
    await this.removePieces(meeting);
  }

  /**
   * Removes what an earlier run left in the core's folder: pieces from a
   * meeting cut short, and transcripts handed back more than a day ago.
   * Called once as the core starts, before any meeting.
   */
  async sweep(now = Date.now()): Promise<void> {
    let found: string[];
    try {
      found = await readdir(this.deps.dir);
    } catch {
      return; // None made yet.
    }
    await Promise.all(
      found.map(async (name) => {
        const full = path.join(this.deps.dir, name);
        try {
          const old = now - (await stat(full)).mtimeMs > day;
          if (name.startsWith('pieces-') || old) {
            await rm(full, { recursive: true, force: true });
          }
        } catch {
          // Gone already.
        }
      }),
    );
  }
}
