// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's rules for turning what was heard into text: where the
// sound is cut into pieces while the person still speaks (at a pause, found
// by how loud each moment is, or at the longest piece an engine hears well),
// how the pieces' words are joined so none comes twice, the vocabulary
// given to the engine, which engine writes the words, the sound file each
// piece is written as, and what the HUD says meanwhile. The launcher's
// service (src/launcher/features/speakTyping.ts) carries these out.
//
// No Electron, Node or React imports, so the core, the app's pages and the
// unit tests all load it.
import { engineDefinition, type EngineOffer, MACOS } from '../engines';
import { CAPTURE_RATE } from '../helper/protocol';
import type { OverlayView } from './overlay';
import {
  chunkDb,
  LEVEL_FLOOR_DB,
  SPEAK_HUD_ID,
  SPEAK_NOTE_MS,
} from './speakToType';

// ---- Hearing a voice

/** How long each moment weighed for a voice is. */
export const VOICE_FRAME_MS = 30;
/** Samples in each such moment. */
export const VOICE_FRAME = (VOICE_FRAME_MS / 1000) * CAPTURE_RATE;
/** A moment this far above the quietest heard is a voice... */
export const VOICE_ABOVE_FLOOR_DB = 10;
/** ...and never one quieter than this, however quiet the room... */
export const VOICE_LEAST_DB = -50;
/** ...and always one this loud: a person who speaks as the key goes down,
 *  before any quiet is heard, is heard from their first word. */
export const VOICE_LOUD_DB = -35;

/** A pause this long, once a piece is long enough, ends it. */
export const PAUSE_MS = 400;
/** The shortest piece cut at a pause: shorter ones give the engine too
 *  little to go on. */
export const PIECE_LEAST_MS = 4000;
/** The longest piece: with no pause by then it is cut anyway, and the next
 *  piece starts a little before, so no word is lost in the cut. Whisper
 *  hears thirty seconds at a time. */
export const PIECE_MOST_MS = 25_000;
/** How much two pieces cut without a pause share. */
export const OVERLAP_MS = 1000;
/** Silence kept before the first voice and after the last in a piece, so
 *  the engine hears each word start and end. */
export const PAD_BEFORE_MS = 200;
export const PAD_AFTER_MS = 300;
/** A piece with less voice than this is a cough or a click, and isn't
 *  sent: an engine given near silence writes words nobody said. */
export const VOICE_LEAST_MS = 150;

const samplesOfMs = (ms: number) => Math.round((ms / 1000) * CAPTURE_RATE);
const framesOfMs = (ms: number) => Math.ceil(ms / VOICE_FRAME_MS);

/** A piece of what was heard, to be written as words. */
export interface SpeechPiece {
  samples: Int16Array;
  /** Where it starts in all that was heard, in samples. */
  start: number;
  /** It starts within the piece before, which was cut without a pause:
   *  its first words may be that one's last. */
  overlaps: boolean;
}

/**
 * Cuts what is heard into pieces as it comes: at the first pause once a
 * piece is long enough, or at the longest a piece may be. Silence before
 * and after the voice in a piece is left out, and a piece with no voice in
 * it isn't given at all.
 */
export class SpeechCutter {
  private all = new Int16Array(CAPTURE_RATE * 10);
  private length = 0;
  /** Whether each whole moment so far had a voice in it. */
  private readonly voiced: boolean[] = [];
  /** The quietest moment so far, in decibels. */
  private floor = 0;
  /** Where the piece under way starts, in samples. */
  private cut = 0;
  private overlapping = false;
  /** Whether the piece under way has a voice in it yet. */
  private heard = false;
  /** Voiceless moments since the last voice. */
  private quiet = 0;

  /** What has been heard, in samples. */
  get samples(): number {
    return this.length;
  }

  /** Takes in what was heard next; gives the pieces it completes. */
  push(samples: Int16Array): SpeechPiece[] {
    this.append(samples);
    const pieces: SpeechPiece[] = [];
    while ((this.voiced.length + 1) * VOICE_FRAME <= this.length) {
      const piece = this.weigh(this.voiced.length);
      if (piece) pieces.push(piece);
    }
    return pieces;
  }

  /** Nothing more is coming: gives the last piece, if it holds a voice. */
  end(): SpeechPiece[] {
    const piece = this.piece(this.cut, this.length, this.overlapping);
    this.cut = this.length;
    this.heard = false;
    this.overlapping = false;
    return piece ? [piece] : [];
  }

  private append(samples: Int16Array): void {
    if (this.length + samples.length > this.all.length) {
      let size = this.all.length * 2;
      while (size < this.length + samples.length) size *= 2;
      const bigger = new Int16Array(size);
      bigger.set(this.all.subarray(0, this.length));
      this.all = bigger;
    }
    this.all.set(samples, this.length);
    this.length += samples.length;
  }

  /** Weighs the moment `frame` and cuts a piece if that ends one. */
  private weigh(frame: number): SpeechPiece | null {
    const from = frame * VOICE_FRAME;
    const to = from + VOICE_FRAME;
    const db = chunkDb(this.all.subarray(from, to));
    this.floor = frame === 0 ? db : Math.min(this.floor, db);
    const above = Math.max(VOICE_LEAST_DB, this.floor + VOICE_ABOVE_FLOOR_DB);
    const voice = db > LEVEL_FLOOR_DB && db >= Math.min(VOICE_LOUD_DB, above);
    this.voiced.push(voice);
    if (voice) {
      this.heard = true;
      this.quiet = 0;
    } else {
      this.quiet += 1;
    }

    if (!this.heard) {
      // Nobody has spoken yet: the piece starts just before they do, and
      // a piece cut without a pause needs no overlap with silence.
      const start = Math.max(this.cut, to - samplesOfMs(PAD_BEFORE_MS));
      if (start > this.cut) {
        this.cut = start;
        this.overlapping = false;
      }
      return null;
    }

    const long = to - this.cut;
    if (
      this.quiet >= framesOfMs(PAUSE_MS) &&
      long >= samplesOfMs(PIECE_LEAST_MS)
    ) {
      // Cut in the middle of the pause.
      const at = to - Math.floor(this.quiet / 2) * VOICE_FRAME;
      const piece = this.piece(this.cut, at, this.overlapping);
      this.cut = at;
      this.overlapping = false;
      this.heard = false;
      return piece;
    }
    if (long >= samplesOfMs(PIECE_MOST_MS)) {
      const piece = this.piece(this.cut, to, this.overlapping);
      this.cut = Math.max(0, to - samplesOfMs(OVERLAP_MS));
      this.overlapping = true;
      // What the next piece shares with this one may already hold a voice.
      const first = Math.floor(this.cut / VOICE_FRAME);
      this.heard = this.voiced.slice(first).some(Boolean);
      return piece;
    }
    return null;
  }

  /** The piece from `from` to `to`, without the silence after its last
   *  voice; null if it holds too little voice to send. */
  private piece(
    from: number,
    to: number,
    overlaps: boolean,
  ): SpeechPiece | null {
    if (to <= from) return null;
    const first = Math.floor(from / VOICE_FRAME);
    const last = Math.min(this.voiced.length, Math.ceil(to / VOICE_FRAME));
    let voice = 0;
    let lastVoice = -1;
    for (let frame = first; frame < last; frame += 1) {
      if (this.voiced[frame]) {
        voice += 1;
        lastVoice = frame;
      }
    }
    if (voice < framesOfMs(VOICE_LEAST_MS)) return null;
    const end = Math.min(
      to,
      (lastVoice + 1) * VOICE_FRAME + samplesOfMs(PAD_AFTER_MS),
    );
    return { samples: this.all.slice(from, end), start: from, overlaps };
  }
}

// ---- Joining the pieces' words

/** The most words two pieces cut without a pause can share. */
export const OVERLAP_MOST_WORDS = 12;

/** A word as it is compared: its letters and digits alone, in lower case. */
const plainWord = (word: string) =>
  word
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, '');

/** Writing with no spaces between words: Chinese, Japanese, Thai and the
 *  like. */
const UNSPACED =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

/** Puts two runs of words together, with a space unless neither side's
 *  writing uses them. */
function joinTwo(before: string, after: string): string {
  if (!before) return after;
  if (!after) return before;
  const last = before.at(-1) ?? '';
  const first = after[0];
  return UNSPACED.test(last) && UNSPACED.test(first)
    ? before + after
    : `${before} ${after}`;
}

/**
 * The words of `after`, a piece cut without a pause, joined to `before`
 * with those both heard in the overlap said once, as `after` has them: it
 * heard them with what followed, so its punctuation is the right one. The
 * cut may have split a word, so `before`'s last word or `after`'s first
 * may be half of one, and is passed over where that makes the rest meet.
 */
function joinOverlap(before: string, after: string): string {
  const said = before.split(/\s+/).filter(Boolean);
  const next = after.split(/\s+/).filter(Boolean);
  const plainSaid = said.map(plainWord);
  const plainNext = next.map(plainWord);
  const most = Math.min(OVERLAP_MOST_WORDS, said.length, next.length);
  for (let count = most; count >= 1; count -= 1) {
    for (const [dropSaid, dropNext] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ]) {
      const end = plainSaid.length - dropSaid;
      const from = end - count;
      if (from < 0 || dropNext + count > plainNext.length) continue;
      let same = true;
      for (let at = 0; at < count && same; at += 1) {
        const one = plainSaid[from + at];
        same = one !== '' && one === plainNext[dropNext + at];
      }
      if (!same) continue;
      // A word passed over must be half of the one beside the match, unless
      // enough else matches to be sure.
      if (count < 2) {
        const halfSaid = plainSaid[end] ?? '';
        const whole = plainNext[dropNext + count] ?? '';
        if (dropSaid && !(halfSaid && whole.startsWith(halfSaid))) continue;
        const halfNext = plainNext[0] ?? '';
        const before = plainSaid[from - 1] ?? '';
        if (dropNext && !(halfNext && before.endsWith(halfNext))) continue;
      }
      // A piece starts with a capital whether or not a sentence does: the
      // first word shared keeps the case `before` gave it.
      const kept = next.slice(dropNext);
      const first = kept[0];
      const was = said[from];
      if (dropNext === 0 && first[0].toLowerCase() === was[0].toLowerCase()) {
        kept[0] = was[0] + first.slice(1);
      }
      return joinTwo(said.slice(0, from).join(' '), kept.join(' '));
    }
  }
  return joinTwo(before, after);
}

/** The pieces' words, in order, as one text: a piece cut at a pause is
 *  put after the one before; one that overlaps it gives its shared words
 *  once. */
export function joinPieces(
  pieces: readonly { text: string; overlaps: boolean }[],
): string {
  let text = '';
  for (const piece of pieces) {
    const words = piece.text.trim();
    if (!words) continue;
    text = piece.overlaps ? joinOverlap(text, words) : joinTwo(text, words);
  }
  return text;
}

/** The words an engine wrote for one piece, as one line. */
export function pieceText(segments: readonly { text: string }[]): string {
  return segments
    .map((segment) => segment.text.trim())
    .filter(Boolean)
    .reduce(joinTwo, '');
}

// ---- The vocabulary

/** The most words and names in the vocabulary. */
export const VOCABULARY_MOST = 100;
/** The longest one, in characters. */
export const VOCABULARY_WORD_MOST = 50;
/** The most characters given to Whisper as its prompt: it reads only so
 *  much of one. */
export const VOCABULARY_PROMPT_MOST = 600;

/** A word or name as it is kept: on one line, trimmed. */
const vocabularyWord = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  // oxlint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const word = value.trim().replace(/\s+/g, ' ');
  return word.length > 0 && word.length <= VOCABULARY_WORD_MOST ? word : null;
};

/** Whether `value` can be kept as the vocabulary: words and names, each
 *  short and on one line, and not too many. */
export function isVocabulary(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= VOCABULARY_MOST &&
    value.every((word) => vocabularyWord(word) !== null)
  );
}

/** The vocabulary as it is given to an engine: each word once, whatever
 *  its case, in the order the person put them. */
export function vocabularyWords(words: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const one of words) {
    const word = vocabularyWord(one);
    if (!word || seen.has(word.toLowerCase())) continue;
    seen.add(word.toLowerCase());
    kept.push(word);
    if (kept.length === VOCABULARY_MOST) break;
  }
  return kept;
}

/** Whisper's prompt from the vocabulary: the words as a list it reads
 *  before what it hears, so it spells them as the person does. As many as
 *  fit, whole; '' for none. */
export function vocabularyPrompt(words: readonly string[]): string {
  let prompt = '';
  for (const word of vocabularyWords(words)) {
    const next = prompt ? `${prompt}, ${word}` : word;
    if (next.length > VOCABULARY_PROMPT_MOST) break;
    prompt = next;
  }
  return prompt;
}

// ---- The engine

/** Whether `value` names a speech engine that can be chosen. */
export const isSpeakEngineId = (value: unknown): value is string =>
  engineDefinition('speech', value) !== undefined;

/** Whisper's models, quickest first: Speak to Type wants words soon. */
export const SPEAK_WHISPER_ORDER = [
  'whisper-base',
  'whisper-small',
  'whisper-large-v3-turbo',
];

/**
 * The engine that writes what was heard: the one chosen, while it can run;
 * else macOS's own, where it can; else the quickest Whisper downloaded.
 * Null when none can run now.
 */
export function speakEngine(
  offers: readonly EngineOffer[],
  chosen: string | null,
): EngineOffer | null {
  const ready = offers.filter((offer) => offer.ready);
  const picked = chosen ? ready.find((offer) => offer.id === chosen) : null;
  if (picked) return picked;
  const mac = ready.find((offer) => offer.id === MACOS);
  if (mac) return mac;
  for (const id of SPEAK_WHISPER_ORDER) {
    const whisper = ready.find((offer) => offer.id === id);
    if (whisper) return whisper;
  }
  return ready[0] ?? null;
}

/**
 * The language the engine is told to hear: the Mac's own, where the engine
 * hears it; for a Whisper that doesn't, '' (it finds the language itself).
 * `languages` is a downloaded engine's own list; undefined for macOS's.
 */
export function speakLanguage(
  locale: string,
  languages: readonly string[] | undefined,
): string {
  const tag = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8})*$/.test(locale)
    ? locale.replace(/_/g, '-')
    : 'en';
  if (!languages) return tag;
  const base = tag.split('-')[0].toLowerCase();
  return languages.includes(base) ? tag : '';
}

// ---- The sound file

/** A WAV file of 16-bit mono samples at `rate`, as both engines read. */
export function wavOf(samples: Int16Array, rate: number): Uint8Array {
  const data = samples.length * 2;
  const file = new Uint8Array(44 + data);
  const view = new DataView(file.buffer);
  const text = (at: number, words: string) => {
    for (let i = 0; i < words.length; i += 1) {
      view.setUint8(at + i, words.charCodeAt(i));
    }
  };
  text(0, 'RIFF');
  view.setUint32(4, 36 + data, true);
  text(8, 'WAVE');
  text(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, 'data');
  view.setUint32(40, data, true);
  for (let i = 0; i < samples.length; i += 1) {
    view.setInt16(44 + i * 2, samples[i], true);
  }
  return file;
}

// ---- What the person sees

/** The HUD while the last words are written, once the key is let go. */
export function writingHud(): OverlayView {
  return {
    type: 'overlay',
    id: SPEAK_HUD_ID,
    place: { at: 'bottom' },
    content: { kind: 'hud', title: 'Writing', tone: 'plain' },
    clickThrough: true,
  };
}

/** Why nothing was typed. */
export type TypingNote =
  | 'failed'
  | 'nothing-heard'
  | 'copied'
  | 'copied-secure';

const NOTES: Record<
  TypingNote,
  { title: string; detail: string; tone: 'done' | 'warning' }
> = {
  failed: {
    title: 'Couldn’t Write That',
    detail: 'What was said wasn’t typed. Try again.',
    tone: 'warning',
  },
  'nothing-heard': {
    title: 'Nothing Heard',
    detail: 'Check the microphone in Settings › Launcher.',
    tone: 'warning',
  },
  copied: {
    title: 'Copied',
    detail: 'It couldn’t be typed there. Press ⌘V to paste it.',
    tone: 'done',
  },
  'copied-secure': {
    title: 'Copied',
    detail: 'To type it at once, allow Accessibility in System Settings.',
    tone: 'done',
  },
};

/** A note, for a moment, that nothing was typed, and why. */
export function typingNoteHud(note: TypingNote): OverlayView {
  return {
    type: 'overlay',
    id: SPEAK_HUD_ID,
    place: { at: 'bottom' },
    content: { kind: 'hud', ...NOTES[note] },
    clickThrough: true,
    ms: SPEAK_NOTE_MS,
  };
}
