// SPDX-License-Identifier: GPL-3.0-or-later
// Whisper, the downloaded engine for speech, as whisper.cpp's `whisper-cli`
// runs it: the languages each model hears, the arguments it is given, and
// reading what it says, as lines while it listens and as its JSON file once
// it is done. Everything it prints is treated as untrusted: a line that
// doesn't read as expected is passed over, never acted on. No Electron,
// Node or React imports.

import type { Segment } from './text/subtitles';
import { spaced, tidyWords, type TimedWord } from './text/words';

/**
 * The languages every Whisper model hears, by their ISO 639 codes, in the
 * order Whisper lists them. Javanese is "jv" here, as everywhere else in
 * the app; Whisper's own code for it is "jw" (see whisperCode).
 */
// prettier-ignore
export const WHISPER_LANGUAGES: readonly string[] = [
  'en', 'zh', 'de', 'es', 'ru', 'ko', 'fr', 'ja', 'pt', 'tr',
  'pl', 'ca', 'nl', 'ar', 'sv', 'it', 'id', 'hi', 'fi', 'vi',
  'he', 'uk', 'el', 'ms', 'cs', 'ro', 'da', 'hu', 'ta', 'no',
  'th', 'ur', 'hr', 'bg', 'lt', 'la', 'mi', 'ml', 'cy', 'sk',
  'te', 'fa', 'lv', 'bn', 'sr', 'az', 'sl', 'kn', 'et', 'mk',
  'br', 'eu', 'is', 'hy', 'ne', 'mn', 'bs', 'kk', 'sq', 'sw',
  'gl', 'mr', 'pa', 'si', 'km', 'sn', 'yo', 'so', 'af', 'oc',
  'ka', 'be', 'tg', 'sd', 'gu', 'am', 'yi', 'lo', 'uz', 'fo',
  'ht', 'ps', 'tk', 'nn', 'mt', 'sa', 'lb', 'my', 'bo', 'tl',
  'mg', 'as', 'tt', 'haw', 'ln', 'ha', 'ba', 'jv', 'su',
];

/** Large v3's models also hear Cantonese, which the older ones, Base and
 *  Small among them, have no word for. */
export const WHISPER_V3_LANGUAGES: readonly string[] = [
  ...WHISPER_LANGUAGES,
  'yue',
];

/** What the Language option says for leaving the language to Whisper,
 *  which hears it in the first 30 seconds. */
export const WHISPER_AUTOMATIC = 'Automatic';

/** Whisper's own codes, where they differ from the app's. */
const OWN_CODES: Readonly<Record<string, string>> = { jv: 'jw' };

/**
 * The language Whisper is told to hear, from the Language option's value
 * and the languages its model hears: "auto" for '' (Automatic), the code
 * itself, or its language without its region ("fr-CA" is French), as
 * Whisper names it; null for one the model doesn't hear.
 */
export function whisperCode(
  value: string,
  languages: readonly string[],
): string | null {
  if (value === '') return 'auto';
  if (!/^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8})*$/.test(value)) return null;
  const base = value.split(/[-_]/)[0].toLowerCase();
  // Chinese of Hong Kong or Macau is heard as Cantonese where the model
  // knows it, else as Chinese; Cantonese itself only where it does.
  const code =
    /^zh[-_](HK|MO)$/i.test(value) && languages.includes('yue') ? 'yue' : base;
  if (!languages.includes(code)) return null;
  return OWN_CODES[code] ?? code;
}

/** The app's code for a language as Whisper names it ("jw" is "jv"); null
 *  for anything that isn't a language code. */
export function appCode(code: unknown): string | null {
  if (typeof code !== 'string' || !/^[a-z]{2,3}$/.test(code)) return null;
  const found = Object.entries(OWN_CODES).find(([, own]) => own === code);
  return found ? found[0] : code;
}

/**
 * What `whisper-cli` is run with: the model, the sound (16 kHz mono WAV),
 * the language, and where its JSON goes (`out`, to which it adds ".json").
 * Its progress is asked for; each line it hears it prints as it goes. With
 * a `prompt`, it reads that first, as if it had heard it before: words it
 * then spells as the prompt does. The prompt is one argument of its own
 * after its switch, so it is never read as one. The sound comes last but
 * one, after "--file", so no name can be read as a switch: both paths are
 * absolute, made by main.
 */
export function whisperArgs({
  model,
  audio,
  language,
  out,
  prompt,
  words,
}: {
  model: string;
  audio: string;
  language: string;
  out: string;
  prompt?: string;
  /** For words with times: the alignment preset of the model's part (see
   *  WHISPER_ALIGNMENT), or '' where it has none. */
  words?: string;
}): string[] {
  return [
    '--model',
    model,
    '--language',
    language,
    ...(prompt ? ['--prompt', prompt] : []),
    // Each word's time comes from lining up what was heard with the sound,
    // which needs flash attention off, and the full JSON, which has every
    // piece of a word with its time.
    ...(words !== undefined
      ? [
          ...(words ? ['--dtw', words, '--no-flash-attn'] : []),
          '--output-json-full',
        ]
      : ['--output-json']),
    '--output-file',
    out,
    '--print-progress',
    '--file',
    audio,
  ];
}

/** The most characters of one line read from `whisper-cli`: longer is
 *  passed over. */
export const MAX_WHISPER_LINE = 64 * 1024;

/** The largest JSON file read from `whisper-cli`, in bytes: eight hours of
 *  speech comes to a few megabytes. */
export const MAX_WHISPER_JSON = 32 * 1024 * 1024;

/** The most lines taken from one run: far more than eight hours holds. */
export const MAX_SEGMENTS = 200_000;

/** The most characters of one segment's words. */
const MAX_SEGMENT_TEXT = 4096;

/** What Whisper writes for a stretch with no speech, which isn't words. */
const NO_SPEECH = /^\s*\[\s*BLANK_AUDIO\s*\]\s*$/i;

/** A time as `whisper-cli` prints it, "01:02:03.456" or with a comma, in
 *  seconds. */
function clockSeconds(text: string): number | null {
  const match = /^(\d{1,4}):([0-5]\d):([0-5]\d)[.,](\d{3})$/.exec(text);
  if (!match) return null;
  const [, h, m, s, ms] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(s) + Number(ms) / 1000;
}

/** A segment as it can be kept: words on one line, within bounds, times
 *  that make sense; null for one that isn't words. */
function segmentOf(start: number, end: number, text: string): Segment | null {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0) {
    return null;
  }
  if (text.length > MAX_SEGMENT_TEXT || NO_SPEECH.test(text)) return null;
  // Control characters are never words; a line break is a space.
  const words = text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\p{Cc}/gu, '')
    .trim();
  if (!words) return null;
  return { start, end: Math.max(start, end), text: words };
}

/** What a line `whisper-cli` printed says: a line it heard, how far along
 *  it is, or nothing of use. */
export type WhisperLine =
  | { type: 'segment'; segment: Segment }
  | { type: 'progress'; fraction: number }
  | null;

/**
 * Reads one line `whisper-cli` printed. A heard line reads
 * "[00:00:01.000 --> 00:00:02.500]   Hello there."; its progress reads
 * "whisper_print_progress_callback: progress =  40%". Anything else (how
 * its model loaded, what it saved) is nothing of use.
 */
export function readWhisperLine(line: string): WhisperLine {
  if (line.length > MAX_WHISPER_LINE) return null;
  const heard =
    /^\[(\d{1,4}:\d{2}:\d{2}[.,]\d{3}) --> (\d{1,4}:\d{2}:\d{2}[.,]\d{3})\]\s?(.*)$/.exec(
      line,
    );
  if (heard) {
    const start = clockSeconds(heard[1]);
    const end = clockSeconds(heard[2]);
    if (start === null || end === null) return null;
    const segment = segmentOf(start, end, heard[3]);
    return segment ? { type: 'segment', segment } : null;
  }
  const progress = /progress\s*=\s*(\d{1,3})\s*%/.exec(line);
  if (progress) {
    const percent = Number(progress[1]);
    if (percent > 100) return null;
    return { type: 'progress', fraction: percent / 100 };
  }
  return null;
}

/** What `whisper-cli`'s JSON file says: the language it heard, and its
 *  lines. */
export type WhisperJson = { language: string | null; segments: Segment[] };

/**
 * Reads the JSON file `whisper-cli` wrote with `--output-json`: each line
 * heard, timed by its offsets in milliseconds, and the language heard (in
 * the app's code). Null when it isn't such a file; lines that don't read
 * as lines are passed over.
 */
export function readWhisperJson(text: string): WhisperJson | null {
  if (text.length > MAX_WHISPER_JSON) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { transcription, result } = parsed as Record<string, unknown>;
  if (!Array.isArray(transcription)) return null;
  const segments: Segment[] = [];
  for (const entry of transcription.slice(0, MAX_SEGMENTS)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const { offsets, text: words } = entry as Record<string, unknown>;
    if (typeof offsets !== 'object' || offsets === null) continue;
    const { from, to } = offsets as Record<string, unknown>;
    if (typeof from !== 'number' || typeof to !== 'number') continue;
    if (typeof words !== 'string') continue;
    const segment = segmentOf(from / 1000, to / 1000, words);
    if (segment) segments.push(segment);
  }
  const language =
    typeof result === 'object' && result !== null
      ? appCode((result as Record<string, unknown>).language)
      : null;
  return { language, segments };
}

/**
 * The alignment preset `whisper-cli` is given for each model's part, by
 * which it times each word far more closely than by its own guesses: about
 * 50 ms early, against 100 ms or more.
 */
export const WHISPER_ALIGNMENT: Readonly<Record<string, string>> = {
  'whisper-base': 'base',
  'whisper-small': 'small',
  'whisper-large-v3-turbo': 'large.v3.turbo',
};

/** The largest full JSON file read from `whisper-cli`, in bytes: it has
 *  every piece of every word, so it is several times its lines. */
export const MAX_WHISPER_FULL_JSON = 128 * 1024 * 1024;

/** A piece of a word Whisper has that isn't text: where it starts, a time,
 *  the end of what it heard. */
const SPECIAL_TOKEN = /^\[_[A-Z0-9_]*\]$|^<\|.*\|>$/;

/** A file's bytes, read as Latin-1 so each character is one byte, back as
 *  bytes. */
function bytesOf(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) {
    bytes[index] = binary.charCodeAt(index) & 0xff;
  }
  return bytes;
}

/** A time in milliseconds from an object of `whisper-cli`'s, in seconds. */
function offsetSeconds(value: unknown, key: 'from' | 'to'): number | null {
  if (typeof value !== 'object' || value === null) return null;
  const ms = (value as Record<string, unknown>)[key];
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= 0
    ? ms / 1000
    : null;
}

/**
 * The words with times in the full JSON file `whisper-cli` wrote with
 * `--output-json-full`, given as its bytes read as Latin-1 (`binary`).
 *
 * It writes each piece of a word as it has it, and a letter of more than
 * one byte can be split over two pieces, so the bytes are joined before
 * they are read as text. A piece starting with a space starts a new word,
 * except in a language written without spaces, where each piece is a word.
 * With alignment on, each piece's `t_dtw` (in hundredths of a second) is
 * the time it ends; a word starts where the piece before it ended, and the
 * first of a line where the line starts. Without it, the piece's own
 * offsets are used. Null where it isn't such a file.
 */
export function readWhisperWords(
  binary: string,
  language: string,
): { language: string | null; words: TimedWord[] } | null {
  if (binary.length > MAX_WHISPER_FULL_JSON) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(binary);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { transcription, result } = parsed as Record<string, unknown>;
  if (!Array.isArray(transcription)) return null;
  const heard =
    typeof result === 'object' && result !== null
      ? appCode((result as Record<string, unknown>).language)
      : null;
  const apart = spaced(heard ?? language);

  const raw: TimedWord[] = [];
  let ended = 0;
  for (const line of transcription.slice(0, MAX_SEGMENTS)) {
    if (typeof line !== 'object' || line === null) continue;
    const { offsets, tokens } = line as Record<string, unknown>;
    if (!Array.isArray(tokens)) continue;
    const lineStart = offsetSeconds(offsets, 'from') ?? ended;
    // Bytes of a letter split over pieces wait for the rest of it.
    const decoder = new TextDecoder('utf-8');
    let previous: number | null = null;
    let word: TimedWord | null = null;
    let waiting: number | null = null;
    for (const token of tokens) {
      if (raw.length >= MAX_WORDS_READ) break;
      if (typeof token !== 'object' || token === null) continue;
      const {
        text,
        t_dtw: dtw,
        offsets: own,
      } = token as Record<string, unknown>;
      if (typeof text !== 'string' || SPECIAL_TOKEN.test(text)) continue;
      const end =
        typeof dtw === 'number' && Number.isFinite(dtw) && dtw >= 0
          ? dtw / 100
          : offsetSeconds(own, 'to');
      if (end === null) continue;
      const start =
        typeof dtw === 'number' && dtw >= 0
          ? (previous ?? Math.max(lineStart, ended))
          : (offsetSeconds(own, 'from') ?? previous ?? lineStart);
      previous = end;
      const piece = decoder.decode(bytesOf(text), { stream: true });
      if (!piece) {
        // Only the first bytes of a letter: its word starts here.
        waiting ??= start;
        continue;
      }
      const from = waiting ?? start;
      waiting = null;
      if (word && apart && !/^\s/u.test(piece)) {
        word.text += piece;
        word.end = Math.max(word.end, end);
      } else {
        word = { text: piece, start: from, end: Math.max(from, end) };
        raw.push(word);
      }
      ended = Math.max(ended, end);
    }
  }
  return { language: heard, words: tidyWords(raw) };
}

/** The most pieces of words taken from one file, before they are tidied. */
const MAX_WORDS_READ = 1_000_000;
