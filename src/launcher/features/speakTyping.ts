// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's second half: what was heard becomes words, and the words
// are typed where the person is typing. While the key is still held, what
// is heard is cut into pieces at each pause, and each piece is written as
// it is cut, so only the last is left once the key comes up. Pieces go to
// the speech engine picked in Settings (Whisper, downloaded, or macOS's
// own), one at a time and in order, each as a sound file of its own in a
// private folder, removed once it is read. The vocabulary the person keeps
// goes with each.
//
// The words are pasted into the app in front: the clipboard is read whole
// first and put back once the app has taken them, unless something else
// was copied meanwhile, and clipboard history keeps neither. Where pasting
// can't be done they are left on the clipboard, with a note.
//
// The rules are pure, in shared/launcher/speakText.ts. No Electron import:
// the engines, the clipboard and the screen are passed in, so the tests
// run it with fakes.
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { EngineOffer } from '../../../shared/engines';
import type {
  HelperRequests,
  HelperSegment,
} from '../../../shared/helper/protocol';
import { CAPTURE_RATE } from '../../../shared/helper/protocol';
import type { PasteContent } from '../../../shared/launcher/effects';
import type { OverlayView } from '../../../shared/launcher/overlay';
import {
  joinPieces,
  pieceText,
  type SpeechPiece,
  SpeechCutter,
  speakEngine,
  speakLanguage,
  type TypingNote,
  typingNoteHud,
  vocabularyWords,
  wavOf,
  writingHud,
} from '../../../shared/launcher/speakText';
import {
  SPEAK_HUD_ID,
  type SpeakCapture,
} from '../../../shared/launcher/speakToType';
import type { HelperRunOptions } from '../../helper/run';
import type { PasteboardItems } from '../../native/launcher';

/** How long the app in front is given to take what was pasted before the
 *  clipboard is put back. */
export const SPEAK_RESTORE_MS = 500;
/** The most of the clipboard read to be put back: more than any copy
 *  clipboard history keeps. Bigger is left as the words. */
export const SPEAK_KEEP_BYTES = 64 * 1024 * 1024;

/** The speech engines, as the core's engines offer them. */
export interface SpeakEngines {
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

/** What it uses to paste, and to put the clipboard back after. */
export interface SpeakPasteboard {
  /** Whether a paste can be made now: Accessibility is allowed, and no
   *  password field has the keys. */
  pasteReady(): boolean;
  /** Pastes into the app in front; whether it was. */
  paste(content: PasteContent): Promise<boolean>;
  /** Puts text on the clipboard. */
  copy(text: string): Promise<void>;
  /** Everything on the clipboard, to be put back; null where it can't be
   *  read whole. */
  read(): PasteboardItems | null;
  /** Puts it back. */
  write(items: PasteboardItems): void;
  /** Rises each time something is put on the clipboard; null where that
   *  isn't known, and then nothing is put back. */
  changeCount(): number | null;
  /** While on, clipboard history takes nothing on the clipboard as new. */
  hold(on: boolean): void;
}

/** What was typed, and where. */
export interface SpeakTyped {
  text: string;
  /** The app it was typed in. */
  app: { bundleId: string; name: string } | null;
  /** When the key went down, in milliseconds since 1970. */
  at: number;
  /** How long the person spoke. */
  ms: number;
  /** The engine that wrote it: "macOS", "Whisper Base". */
  engine: string;
}

export interface SpeakTypingDeps {
  engines: SpeakEngines;
  settings: () => { engine: string | null; vocabulary: string[] };
  /** The Mac's language, which the speech is taken to be in. */
  locale: () => string;
  pasteboard: SpeakPasteboard;
  /** The app in front now. */
  frontApp: () => { bundleId: string; name: string } | null;
  /** An app's name, by its bundle id. */
  nameOf: (bundleId: string) => string | null;
  overlay: (view: OverlayView) => boolean;
  hideOverlay: (id: string) => void;
  /** Whether a new go is listening, whose HUD then stays. */
  listening: () => boolean;
  /** Told of what was typed. */
  typed?: (said: SpeakTyped) => void;
  /** Where its folder for sound files is made. */
  tmpdir?: () => string;
  wait?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
}

/** What one go hands on as it is heard. */
export interface SpeakTyping {
  /** Sound heard next, as the capture keeps it. */
  hear(samples: Int16Array): void;
  /** The key came up: the rest is written, and all of it typed. */
  done(capture: SpeakCapture): void;
  /** Nothing of it is typed. */
  cancel(): void;
}

const defaultWait = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** How a paste went. */
export type PasteOutcome = 'typed' | 'copied' | 'copied-secure';

/**
 * Pastes `text` into the app in front and puts back what the clipboard held
 * once the app has had time to take it, unless something else was copied
 * meanwhile. Clipboard history takes none of it as a copy. Where it can't
 * be pasted, the text is left on the clipboard for ⌘V.
 */
export async function pasteKeepingClipboard(
  board: SpeakPasteboard,
  text: string,
  wait: (ms: number) => Promise<void> = defaultWait,
): Promise<PasteOutcome> {
  if (!board.pasteReady()) {
    await board.copy(text);
    return 'copied-secure';
  }
  board.hold(true);
  try {
    const kept = board.read();
    const pasted = await board.paste({ text });
    if (!pasted) {
      await board.copy(text);
      return 'copied';
    }
    const ours = board.changeCount();
    await wait(SPEAK_RESTORE_MS);
    if (kept !== null && ours !== null && board.changeCount() === ours) {
      board.write(kept);
    }
    return 'typed';
  } finally {
    board.hold(false);
  }
}

export class SpeakTypist {
  /** Goes being written or typed. */
  private readonly goes = new Set<Go>();
  /** Typing waits for the go before to be typed, so words keep their
   *  order. */
  private typing: Promise<void> = Promise.resolve();
  /** The folder sound files are written in, made the first time. */
  private folder: Promise<string> | null = null;
  private files = 0;

  constructor(private readonly deps: SpeakTypingDeps) {}

  log(message: string): void {
    (this.deps.log ?? console.warn)(`[speak] ${message}`);
  }

  private engine(): EngineOffer | null {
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

  /** The name of the engine that would write now; null for none. */
  engineName(): string | null {
    return this.engine()?.name ?? null;
  }

  /** A new go: null where no engine can write what is heard. */
  begin(): SpeakTyping | null {
    const engine = this.engine();
    if (!engine) return null;
    const settings = this.deps.settings();
    const go = new Go(this, {
      engine,
      language: speakLanguage(this.deps.locale(), engine.languages),
      vocabulary: vocabularyWords(settings.vocabulary),
    });
    this.goes.add(go);
    return go;
  }

  /** Nothing still being written is typed, and no sound is left on
   *  disk: its folder goes, and is made again for the next go. */
  cancelAll(): void {
    for (const go of this.goes) go.cancel();
    this.removeFolder().catch((error) =>
      this.log(`Its folder couldn’t be removed: ${describe(error)}`),
    );
  }

  /** Stops everything and removes its folder. */
  async stop(): Promise<void> {
    for (const go of this.goes) go.cancel();
    await this.removeFolder();
  }

  private async removeFolder(): Promise<void> {
    const folder = this.folder;
    if (!folder) return;
    this.folder = null;
    const made = await folder.catch(() => null);
    if (made) await rm(made, { recursive: true, force: true });
  }

  forget(go: Go): void {
    this.goes.delete(go);
  }

  /** A new sound file's path in its private folder, written with `sound`. */
  async soundFile(sound: Uint8Array): Promise<string> {
    this.folder ??= mkdtemp(
      path.join(this.deps.tmpdir?.() ?? tmpdir(), 'offlane-speak-'),
    ).then(async (made) => {
      await chmod(made, 0o700);
      return made;
    });
    // A folder that couldn't be made is tried again next time.
    const folder = await this.folder.catch((error) => {
      this.folder = null;
      throw error;
    });
    this.files += 1;
    const file = path.join(folder, `piece-${this.files}.wav`);
    await writeFile(file, sound, { mode: 0o600 });
    return file;
  }

  transcribe(
    id: string,
    request: HelperRequests['transcribe'],
    options: HelperRunOptions,
  ): Promise<unknown> {
    return this.deps.engines.transcribe(id, request, options);
  }

  /** Types what `text` gives (null if it couldn't be written) once the go
   *  before has been typed. */
  type(
    go: Go,
    text: () => Promise<string | null>,
    capture: SpeakCapture,
  ): void {
    this.typing = this.typing
      .then(async () => this.typeNow(go, await text(), capture))
      .catch((error) =>
        this.log(`What was said couldn’t be typed: ${describe(error)}`),
      )
      .finally(() => this.forget(go));
  }

  private note(note: TypingNote | null): void {
    // A new go's HUD is left as it is.
    if (this.deps.listening()) return;
    if (note) this.deps.overlay(typingNoteHud(note));
    else this.deps.hideOverlay(SPEAK_HUD_ID);
  }

  showWriting(): void {
    if (!this.deps.listening()) this.deps.overlay(writingHud());
  }

  private async typeNow(
    go: Go,
    text: string | null,
    capture: SpeakCapture,
  ): Promise<void> {
    if (go.cancelled) {
      this.note(null);
      return;
    }
    if (text === null) {
      this.note('failed');
      return;
    }
    if (!text) {
      this.note('nothing-heard');
      return;
    }
    this.note(null);
    const front = this.deps.frontApp();
    const outcome = await pasteKeepingClipboard(
      this.deps.pasteboard,
      text,
      this.deps.wait,
    );
    if (outcome !== 'typed') this.note(outcome);
    const app =
      front ??
      (capture.app
        ? {
            bundleId: capture.app,
            name: this.deps.nameOf(capture.app) ?? capture.app,
          }
        : null);
    try {
      this.deps.typed?.({
        text,
        app,
        at: capture.at,
        ms: capture.ms,
        engine: go.engineName,
      });
    } catch (error) {
      this.log(`What was typed couldn’t be told: ${describe(error)}`);
    }
  }
}

/** One go: its pieces, written one at a time, in order. */
class Go implements SpeakTyping {
  private readonly cutter = new SpeechCutter();
  private readonly pieces: { text: string; overlaps: boolean }[] = [];
  private writing: Promise<void> = Promise.resolve();
  private readonly stopper = new AbortController();
  private failed = false;
  private finished = false;
  cancelled = false;

  constructor(
    private readonly typist: SpeakTypist,
    private readonly how: {
      engine: EngineOffer;
      language: string;
      vocabulary: string[];
    },
  ) {}

  get engineName(): string {
    return this.how.engine.name;
  }

  hear(samples: Int16Array): void {
    if (this.cancelled || this.finished) return;
    for (const piece of this.cutter.push(samples)) this.queue(piece);
  }

  done(capture: SpeakCapture): void {
    if (this.cancelled || this.finished) return;
    this.finished = true;
    for (const piece of this.cutter.end()) this.queue(piece);
    this.typist.showWriting();
    // Typed once every piece is written, and the go before typed.
    this.typist.type(
      this,
      () =>
        this.writing.then(() => (this.failed ? null : joinPieces(this.pieces))),
      capture,
    );
  }

  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.stopper.abort();
    // A go never finished is forgotten now; one being typed, once done.
    if (!this.finished) this.typist.forget(this);
  }

  private queue(piece: SpeechPiece): void {
    const slot = { text: '', overlaps: piece.overlaps };
    this.pieces.push(slot);
    this.writing = this.writing.then(async () => {
      if (this.cancelled || this.failed) return;
      try {
        slot.text = await this.write(piece);
      } catch (error) {
        if (this.cancelled) return;
        this.failed = true;
        this.typist.log(`A piece couldn’t be written: ${describe(error)}`);
      }
    });
  }

  /** The words an engine hears in one piece. */
  private async write(piece: SpeechPiece): Promise<string> {
    const file = await this.typist.soundFile(
      wavOf(piece.samples, CAPTURE_RATE),
    );
    try {
      const segments: HelperSegment[] = [];
      await this.typist.transcribe(
        this.how.engine.id,
        {
          audio: file,
          language: this.how.language,
          ...(this.how.vocabulary.length > 0 && {
            vocabulary: this.how.vocabulary,
          }),
        },
        {
          signal: this.stopper.signal,
          inputSeconds: piece.samples.length / CAPTURE_RATE,
          onSegment: (segment) => segments.push(segment),
        },
      );
      return pieceText(segments);
    } finally {
      await rm(file, { force: true });
    }
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
