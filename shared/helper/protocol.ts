// What main and the Mac helper (`offlane-helper`) say to each other. The
// helper is started once per request as `offlane-helper <command>`; main
// writes the request as one JSON line on its stdin, and the helper answers
// with JSON lines on its stdout: progress as it goes, segments for a
// transcript, and then one result or one error. Main ends it after that.
//
// Paths in requests are absolute and always made by main, never taken from
// a page. Pure: no Electron, Node or React here.

/** What the helper can be asked to do. */
export type HelperCommand =
  | 'capabilities'
  | 'recognize-text'
  | 'lift-subject'
  | 'transcribe'
  | 'speech-language'
  | 'translate'
  | 'translation-language'
  | 'generate'
  | 'count-tokens'
  | 'replace-audio'
  | 'burn-subtitles'
  | 'probe-media'
  | 'extract-audio';

export const HELPER_COMMANDS: readonly HelperCommand[] = [
  'capabilities',
  'recognize-text',
  'lift-subject',
  'transcribe',
  'speech-language',
  'translate',
  'translation-language',
  'generate',
  'count-tokens',
  'replace-audio',
  'burn-subtitles',
  'probe-media',
  'extract-audio',
];

/** Why the helper couldn't do what it was asked. */
export type HelperErrorCode =
  | 'unsupported-os'
  | 'not-enabled'
  | 'not-eligible'
  | 'model-not-ready'
  | 'language-missing'
  | 'language-unsupported'
  | 'unreadable'
  | 'refused-by-model'
  | 'too-long'
  | 'cancelled'
  | 'failed';

export const HELPER_ERROR_CODES: readonly HelperErrorCode[] = [
  'unsupported-os',
  'not-enabled',
  'not-eligible',
  'model-not-ready',
  'language-missing',
  'language-unsupported',
  'unreadable',
  'refused-by-model',
  'too-long',
  'cancelled',
  'failed',
];

/** A line of transcript, with its times in seconds from the start. */
export type HelperSegment = { start: number; end: number; text: string };

/** One line the helper writes. */
export type HelperLine =
  | { type: 'progress'; fraction: number | null }
  | ({ type: 'segment' } & HelperSegment)
  | { type: 'result'; value: unknown }
  | { type: 'error'; code: HelperErrorCode; message: string };

export type ModelAvailability =
  | 'available'
  | 'not-enabled'
  | 'not-eligible'
  | 'not-ready'
  | 'unsupported-os';

/** What this Mac can do, asked once and kept by main. Languages are BCP 47
 *  tags. */
export interface Capabilities {
  /** The version of macOS, as "27.0.1". */
  macos: string;
  text: { available: boolean; languages: string[] };
  subject: { available: boolean };
  speech: { available: boolean; languages: string[]; installed: string[] };
  /** Which pairs work is asked per request. */
  translation: { available: boolean; languages: string[] };
  model: { availability: ModelAvailability; contextSize: number | null };
}

/** Whether a language is on this Mac, can be fetched from Apple, or can't
 *  be had at all. */
export type LanguageStatus = 'installed' | 'downloadable' | 'unsupported';

/** A line found in a picture. The box is [x, y, width, height], each from 0
 *  to 1, measured from the picture's top left. */
export type RecognizedLine = {
  text: string;
  box: [number, number, number, number];
  confidence: number;
};

/** What each command is sent. */
export type HelperRequests = {
  capabilities: Record<string, never>;
  'recognize-text': {
    images: string[];
    languages: string[] | 'auto';
    fast?: boolean;
  };
  'lift-subject': { image: string; out: string; crop: boolean };
  transcribe: { audio: string; language: string };
  'speech-language': { language: string; install: boolean };
  translate: { from: string | null; to: string; texts: string[] };
  'translation-language': { from: string; to: string; install: boolean };
  generate: {
    instructions: string;
    prompt: string;
    maxTokens: number;
    temperature: number;
  };
  'count-tokens': { text: string };
  /** The video's own picture, kept as it is, with `audio` as its sound:
   *  repeated to the video's end with `loop`, else silence after it; under
   *  the video's own sound with `keepOriginal`; at `gain` (1 is as it is,
   *  never louder). Written at `out`. */
  'replace-audio': {
    video: string;
    audio: string;
    out: string;
    loop: boolean;
    keepOriginal: boolean;
    gain: number;
  };
  /** The video with the cues of an SRT or VTT file drawn on it, at `size`
   *  (the letters' height as a share of the picture's), written at `out`
   *  as H.264. */
  'burn-subtitles': {
    video: string;
    subtitles: string;
    out: string;
    size: number;
  };
  /** What a sound or video is, as macOS reads it: the media tools' macOS
   *  engine measures with this instead of FFprobe. */
  'probe-media': { file: string };
  /** A file's sound as 16 kHz mono 16-bit WAV at `out`, for speech
   *  recognition, without FFmpeg. */
  'extract-audio': { media: string; out: string };
};

/** What each command answers with, in its result line. */
export type HelperResults = {
  capabilities: Capabilities;
  'recognize-text': {
    pages: { lines: RecognizedLine[]; language: string | null }[];
  };
  /** The picture, a PNG with alpha, is written at the request's `out`. */
  'lift-subject': { width: number; height: number; subjects: number };
  /** Its segments come before it, as `segment` lines. */
  transcribe: { language: string; seconds: number };
  'speech-language': { status: LanguageStatus };
  translate: { from: string; texts: string[] };
  'translation-language': { status: LanguageStatus };
  generate: { text: string };
  /** Estimated where macOS can't count them. */
  'count-tokens': { tokens: number };
  /** How long the video made lasts, in seconds. */
  'replace-audio': { seconds: number };
  'burn-subtitles': { seconds: number };
  /** Its length; its picture's size as shown (turned), or null for none;
   *  and whether it has sound. */
  'probe-media': {
    seconds: number;
    video: { width: number; height: number } | null;
    audio: boolean;
  };
  'extract-audio': { seconds: number };
};

/** The longest line main reads from the helper, in bytes. */
export const MAX_LINE_BYTES = 1024 * 1024;
/** The most main reads from the helper for one request, in bytes. */
export const MAX_ANSWER_BYTES = 64 * 1024 * 1024;

/** How long most commands may take. */
export const BASE_TIMEOUT_MS = 30_000;
/** The longest any one request may take: a long recording, or a slow
 *  language download. */
export const LONGEST_TIMEOUT_MS = 3 * 60 * 60_000;

/** What decides how long a request may run, beside the request itself. */
export type TimeoutHints = {
  /** How long the audio to transcribe, or the video to make, lasts, in
   *  seconds, if known. */
  inputSeconds?: number;
};

/**
 * How long the helper may take to answer a request before it is stopped.
 * Most commands get 30 seconds. A transcript takes about as long as the
 * audio at worst, with room to spare, and as long as possible when the
 * length isn't known; text generation scales with what it reads and
 * writes; recognition with the number of pictures; and fetching a language
 * from Apple with a slow connection in mind.
 */
export function helperTimeoutMs<C extends HelperCommand>(
  command: C,
  request: HelperRequests[C],
  hints: TimeoutHints = {},
): number {
  const capped = (ms: number) => Math.min(LONGEST_TIMEOUT_MS, Math.ceil(ms));
  switch (command) {
    case 'transcribe': {
      const seconds = hints.inputSeconds;
      if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
        return LONGEST_TIMEOUT_MS;
      }
      return capped(2 * BASE_TIMEOUT_MS + 1.5 * seconds * 1000);
    }
    case 'generate': {
      const { instructions, prompt, maxTokens } =
        request as HelperRequests['generate'];
      // About 1,000 characters read a second and 5 tokens written, slower
      // than any Mac that can run the model.
      const reading = ((instructions.length + prompt.length) / 1000) * 1000;
      return capped(2 * BASE_TIMEOUT_MS + reading + (maxTokens / 5) * 1000);
    }
    case 'lift-subject':
      // As text recognition, the first cut-out after macOS or the app is
      // updated waits for Vision to get ready: well past half a minute.
      return capped(6 * BASE_TIMEOUT_MS);
    case 'recognize-text': {
      const { images } = request as HelperRequests['recognize-text'];
      // The first request after macOS or the app is updated can take more
      // than a minute while Vision gets ready (67 s seen on an M1, longer
      // on a busy Mac).
      return capped(6 * BASE_TIMEOUT_MS + images.length * 15_000);
    }
    case 'translate': {
      const { texts } = request as HelperRequests['translate'];
      const length = texts.reduce((sum, text) => sum + text.length, 0);
      return capped(BASE_TIMEOUT_MS + (length / 500) * 1000);
    }
    case 'extract-audio':
    case 'replace-audio':
    case 'burn-subtitles': {
      // Making a video again takes about as long as it plays at worst
      // (burning in redraws every frame); copying it, far less.
      const seconds = hints.inputSeconds;
      if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
        return LONGEST_TIMEOUT_MS;
      }
      return capped(2 * BASE_TIMEOUT_MS + 2 * seconds * 1000);
    }
    case 'speech-language':
    case 'translation-language': {
      const { install } = request as HelperRequests['speech-language'];
      return install ? 60 * 60_000 : BASE_TIMEOUT_MS;
    }
    default:
      return BASE_TIMEOUT_MS;
  }
}
