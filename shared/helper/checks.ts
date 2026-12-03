// Checks of what goes to the Mac helper and of every line it sends back.
// A request that fails its check never starts the helper; a line that
// fails its check ends it, as a helper saying something unexpected can't be
// trusted with the rest. Each check returns a fresh copy holding only what
// the protocol names, or null.
//
// Pure: no Electron, Node or React here.
import {
  type Capabilities,
  HELPER_COMMANDS,
  HELPER_ERROR_CODES,
  type HelperCommand,
  type HelperErrorCode,
  type HelperLine,
  type HelperRequests,
  type HelperResults,
  type HelperSegment,
  type LanguageStatus,
  type ModelAvailability,
  type RecognizedLine,
} from './protocol';

/** Limits on requests, generous for real use and small enough that a
 *  mistake can't hand the helper something enormous. */
export const LIMITS = {
  path: 4096,
  languageTag: 64,
  languages: 500,
  images: 1000,
  texts: 20_000,
  /** Characters across all texts of one translation. */
  translateChars: 4_000_000,
  instructions: 20_000,
  prompt: 1_000_000,
  countChars: 2_000_000,
  maxTokens: 32_768,
  /** Characters in one line of text the helper sends back. */
  text: 1_000_000,
  /** Characters of an error's message kept; the rest is cut. */
  message: 1000,
  lines: 100_000,
} as const;

type Json = Record<string, unknown>;

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A string of at most `max` characters, or null. */
function string(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}

/** A whole number from `min` to `max`, or null. */
function integer(value: unknown, min: number, max: number): number | null {
  return Number.isSafeInteger(value) &&
    (value as number) >= min &&
    (value as number) <= max
    ? (value as number)
    : null;
}

/** A finite number from `min` to `max`, or null. */
function number(value: unknown, min: number, max: number): number | null {
  return typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= min &&
    value <= max
    ? value
    : null;
}

// Control characters, which no path main makes has.
// oxlint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * An absolute path with nothing in it that could change which file it
 * names: no `.` or `..` parts, no empty parts, no control characters.
 * Main makes these; the check is so that a mistake fails here, not in the
 * helper.
 */
export function checkHelperPath(value: unknown): string | null {
  const path = string(value, LIMITS.path);
  if (!path || !path.startsWith('/') || path.length < 2) return null;
  if (CONTROL.test(path)) return null;
  const parts = path.slice(1).split('/');
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    return null;
  }
  return path;
}

// A BCP 47 tag, as macOS writes them: a language, then up to six parts of
// script, region or variant ("en", "zh-Hans", "pt-BR", "en-US-POSIX").
const TAG = /^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,6}$/;

/** A language tag, or null. */
export function checkLanguageTag(value: unknown): string | null {
  const tag = string(value, LIMITS.languageTag);
  return tag && TAG.test(tag) ? tag : null;
}

/** A list of language tags with no repeats, or null. */
function languageList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length > LIMITS.languages) return null;
  const tags: string[] = [];
  for (const item of value) {
    const tag = checkLanguageTag(item);
    if (!tag) return null;
    if (!tags.includes(tag)) tags.push(tag);
  }
  return tags;
}

/** A list of strings, each at most `max` characters, `total` across all. */
function texts(
  value: unknown,
  count: number,
  max: number,
  total: number,
): string[] | null {
  if (!Array.isArray(value) || value.length > count) return null;
  let length = 0;
  const out: string[] = [];
  for (const item of value) {
    const text = string(item, max);
    if (text === null) return null;
    length += text.length;
    if (length > total) return null;
    out.push(text);
  }
  return out;
}

export function isHelperCommand(value: unknown): value is HelperCommand {
  return HELPER_COMMANDS.includes(value as HelperCommand);
}

/** Checks a request for `command`, giving a copy holding only its own
 *  fields, or null. */
export function checkHelperRequest<C extends HelperCommand>(
  command: C,
  raw: unknown,
): HelperRequests[C] | null {
  if (!isHelperCommand(command) || !isObject(raw)) return null;
  return (requestChecks[command] as (raw: Json) => HelperRequests[C] | null)(
    raw,
  );
}

const requestChecks: {
  [C in HelperCommand]: (raw: Json) => HelperRequests[C] | null;
} = {
  capabilities: (raw) => (Object.keys(raw).length === 0 ? {} : null),

  'recognize-text': (raw) => {
    if (!Array.isArray(raw.images)) return null;
    if (raw.images.length === 0 || raw.images.length > LIMITS.images) {
      return null;
    }
    const images: string[] = [];
    for (const item of raw.images) {
      const image = checkHelperPath(item);
      if (!image) return null;
      images.push(image);
    }
    let languages: string[] | 'auto';
    if (raw.languages === 'auto') languages = 'auto';
    else {
      const list = languageList(raw.languages);
      if (!list || list.length === 0) return null;
      languages = list;
    }
    if (raw.fast !== undefined && typeof raw.fast !== 'boolean') return null;
    return raw.fast === undefined
      ? { images, languages }
      : { images, languages, fast: raw.fast };
  },

  'lift-subject': (raw) => {
    const image = checkHelperPath(raw.image);
    const out = checkHelperPath(raw.out);
    if (!image || !out || typeof raw.crop !== 'boolean') return null;
    // Never written over the picture it reads.
    if (image === out) return null;
    return { image, out, crop: raw.crop };
  },

  transcribe: (raw) => {
    const audio = checkHelperPath(raw.audio);
    const language = checkLanguageTag(raw.language);
    return audio && language ? { audio, language } : null;
  },

  'speech-language': (raw) => {
    const language = checkLanguageTag(raw.language);
    if (!language || typeof raw.install !== 'boolean') return null;
    return { language, install: raw.install };
  },

  translate: (raw) => {
    const from = raw.from === null ? null : checkLanguageTag(raw.from);
    const to = checkLanguageTag(raw.to);
    if ((raw.from !== null && !from) || !to) return null;
    const list = texts(
      raw.texts,
      LIMITS.texts,
      LIMITS.translateChars,
      LIMITS.translateChars,
    );
    if (!list || list.length === 0) return null;
    return { from, to, texts: list };
  },

  'translation-language': (raw) => {
    const from = checkLanguageTag(raw.from);
    const to = checkLanguageTag(raw.to);
    if (!from || !to || typeof raw.install !== 'boolean') return null;
    return { from, to, install: raw.install };
  },

  generate: (raw) => {
    const instructions = string(raw.instructions, LIMITS.instructions);
    const prompt = string(raw.prompt, LIMITS.prompt);
    const maxTokens = integer(raw.maxTokens, 1, LIMITS.maxTokens);
    const temperature = number(raw.temperature, 0, 2);
    if (instructions === null || !prompt) return null;
    if (maxTokens === null || temperature === null) return null;
    return { instructions, prompt, maxTokens, temperature };
  },

  'count-tokens': (raw) => {
    const text = string(raw.text, LIMITS.countChars);
    return text === null ? null : { text };
  },

  'replace-audio': (raw) => {
    const video = checkHelperPath(raw.video);
    const audio = checkHelperPath(raw.audio);
    const out = checkHelperPath(raw.out);
    const gain = number(raw.gain, 0, 1);
    if (!video || !audio || !out || gain === null) return null;
    if (typeof raw.loop !== 'boolean') return null;
    if (typeof raw.keepOriginal !== 'boolean') return null;
    // Never written over what it reads.
    if (out === video || out === audio) return null;
    return {
      video,
      audio,
      out,
      loop: raw.loop,
      keepOriginal: raw.keepOriginal,
      gain,
    };
  },

  'burn-subtitles': (raw) => {
    const video = checkHelperPath(raw.video);
    const subtitles = checkHelperPath(raw.subtitles);
    const out = checkHelperPath(raw.out);
    const size = number(raw.size, 0.02, 0.12);
    if (!video || !subtitles || !out || size === null) return null;
    if (out === video || out === subtitles) return null;
    return { video, subtitles, out, size };
  },

  'probe-media': (raw) => {
    const file = checkHelperPath(raw.file);
    return file ? { file } : null;
  },

  'extract-audio': (raw) => {
    const media = checkHelperPath(raw.media);
    const out = checkHelperPath(raw.out);
    if (!media || !out || out === media) return null;
    return { media, out };
  },
};

// ---- What the helper sends back ----

const MODEL_AVAILABILITY: readonly ModelAvailability[] = [
  'available',
  'not-enabled',
  'not-eligible',
  'not-ready',
  'unsupported-os',
];

const LANGUAGE_STATUS: readonly LanguageStatus[] = [
  'installed',
  'downloadable',
  'unsupported',
];

/** A version of macOS as "27", "27.0" or "27.0.1". */
const VERSION = /^\d{1,3}(?:\.\d{1,3}){0,2}$/;

/** Checks what the helper says this Mac can do. */
export function checkCapabilities(raw: unknown): Capabilities | null {
  if (!isObject(raw)) return null;
  const { macos, text, subject, speech, translation, model } = raw;
  if (typeof macos !== 'string' || !VERSION.test(macos)) return null;
  if (!isObject(text) || !isObject(subject) || !isObject(speech)) return null;
  if (!isObject(translation) || !isObject(model)) return null;
  const textLanguages = languageList(text.languages);
  const speechLanguages = languageList(speech.languages);
  const installed = languageList(speech.installed);
  const translationLanguages = languageList(translation.languages);
  if (typeof text.available !== 'boolean' || !textLanguages) return null;
  if (typeof subject.available !== 'boolean') return null;
  if (typeof speech.available !== 'boolean') return null;
  if (!speechLanguages || !installed) return null;
  if (typeof translation.available !== 'boolean') return null;
  if (!translationLanguages) return null;
  const availability = model.availability as ModelAvailability;
  if (!MODEL_AVAILABILITY.includes(availability)) return null;
  const contextSize =
    model.contextSize === null
      ? null
      : integer(model.contextSize, 1, 100_000_000);
  if (model.contextSize !== null && contextSize === null) return null;
  return {
    macos,
    text: { available: text.available, languages: textLanguages },
    subject: { available: subject.available },
    speech: {
      available: speech.available,
      languages: speechLanguages,
      installed,
    },
    translation: {
      available: translation.available,
      languages: translationLanguages,
    },
    model: { availability, contextSize },
  };
}

/** A box from 0 to 1. Vision's arithmetic can land a hair outside, which
 *  is let through and pulled back in; anything further is refused. */
function box(value: unknown): RecognizedLine['box'] | null {
  if (!Array.isArray(value) || value.length !== 4) return null;
  const out: number[] = [];
  for (const item of value) {
    const n = number(item, -0.001, 1.001);
    if (n === null) return null;
    out.push(Math.min(1, Math.max(0, n)));
  }
  return out as RecognizedLine['box'];
}

function recognizedLine(raw: unknown): RecognizedLine | null {
  if (!isObject(raw)) return null;
  const text = string(raw.text, LIMITS.text);
  const where = box(raw.box);
  const confidence = number(raw.confidence, 0, 1);
  if (text === null || !where || confidence === null) return null;
  return { text, box: where, confidence };
}

const resultChecks: {
  [C in HelperCommand]: (
    raw: Json,
    request: HelperRequests[C],
  ) => HelperResults[C] | null;
} = {
  capabilities: (raw) => checkCapabilities(raw),

  'recognize-text': (raw, request) => {
    // One page for each picture asked about, in the same order.
    if (!Array.isArray(raw.pages)) return null;
    if (raw.pages.length !== request.images.length) return null;
    const pages: HelperResults['recognize-text']['pages'] = [];
    for (const page of raw.pages) {
      if (!isObject(page) || !Array.isArray(page.lines)) return null;
      if (page.lines.length > LIMITS.lines) return null;
      const language =
        page.language === null ? null : checkLanguageTag(page.language);
      if (page.language !== null && !language) return null;
      const lines: RecognizedLine[] = [];
      for (const item of page.lines) {
        const line = recognizedLine(item);
        if (!line) return null;
        lines.push(line);
      }
      pages.push({ lines, language });
    }
    return { pages };
  },

  'lift-subject': (raw) => {
    const width = integer(raw.width, 1, 100_000);
    const height = integer(raw.height, 1, 100_000);
    const subjects = integer(raw.subjects, 0, 10_000);
    if (width === null || height === null || subjects === null) return null;
    return { width, height, subjects };
  },

  transcribe: (raw) => {
    const language = checkLanguageTag(raw.language);
    const seconds = number(raw.seconds, 0, 1e7);
    return language && seconds !== null ? { language, seconds } : null;
  },

  'speech-language': (raw) => languageStatus(raw),
  'translation-language': (raw) => languageStatus(raw),

  translate: (raw, request) => {
    const from = checkLanguageTag(raw.from);
    // One translation for each text sent, in the same order.
    const list = texts(raw.texts, request.texts.length, LIMITS.text, Infinity);
    if (!from || !list || list.length !== request.texts.length) return null;
    return { from, texts: list };
  },

  generate: (raw) => {
    const text = string(raw.text, LIMITS.text);
    return text === null ? null : { text };
  },

  'count-tokens': (raw) => {
    const tokens = integer(raw.tokens, 0, 100_000_000);
    return tokens === null ? null : { tokens };
  },

  'replace-audio': (raw) => videoMade(raw),
  'burn-subtitles': (raw) => videoMade(raw),
  'extract-audio': (raw) => videoMade(raw),

  'probe-media': (raw) => {
    const seconds = number(raw.seconds, 0, 1e7);
    if (seconds === null || typeof raw.audio !== 'boolean') return null;
    let video: { width: number; height: number } | null = null;
    if (raw.video !== null) {
      if (!isObject(raw.video)) return null;
      const width = integer(raw.video.width, 1, 100_000);
      const height = integer(raw.video.height, 1, 100_000);
      if (width === null || height === null) return null;
      video = { width, height };
    }
    return { seconds, video, audio: raw.audio };
  },
};

/** A video the helper made: how long it lasts. */
function videoMade(raw: Json): { seconds: number } | null {
  const seconds = number(raw.seconds, 0, 1e7);
  return seconds === null ? null : { seconds };
}

function languageStatus(raw: Json): { status: LanguageStatus } | null {
  return LANGUAGE_STATUS.includes(raw.status as LanguageStatus)
    ? { status: raw.status as LanguageStatus }
    : null;
}

/** Checks a result for `command`, against the request it answers. */
export function checkHelperResult<C extends HelperCommand>(
  command: C,
  request: HelperRequests[C],
  raw: unknown,
): HelperResults[C] | null {
  if (!isHelperCommand(command) || !isObject(raw)) return null;
  return (
    resultChecks[command] as (
      raw: Json,
      request: HelperRequests[C],
    ) => HelperResults[C] | null
  )(raw, request);
}

function segment(raw: Json): HelperSegment | null {
  const start = number(raw.start, 0, 1e7);
  const end = number(raw.end, 0, 1e7);
  const text = string(raw.text, LIMITS.text);
  if (start === null || end === null || text === null || end < start) {
    return null;
  }
  return { start, end, text };
}

/** An error's message, with control characters taken out and cut short:
 *  it may end up in a log. */
function message(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // oxlint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return clean.length > LIMITS.message
    ? `${clean.slice(0, LIMITS.message - 1)}…`
    : clean;
}

/**
 * Reads one line the helper wrote while answering `command`. Gives null for
 * anything the protocol doesn't allow: text that isn't JSON, a kind of line
 * this command never sends, or a result of the wrong shape.
 */
export function parseHelperLine<C extends HelperCommand>(
  command: C,
  request: HelperRequests[C],
  line: string,
): HelperLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(raw)) return null;
  switch (raw.type) {
    case 'progress': {
      if (raw.fraction === null) return { type: 'progress', fraction: null };
      const fraction = number(raw.fraction, 0, 1);
      return fraction === null ? null : { type: 'progress', fraction };
    }
    case 'segment': {
      if (command !== 'transcribe') return null;
      const checked = segment(raw);
      return checked ? { type: 'segment', ...checked } : null;
    }
    case 'result': {
      const value = checkHelperResult(command, request, raw.value);
      return value ? { type: 'result', value } : null;
    }
    case 'error': {
      const code = raw.code as HelperErrorCode;
      if (!HELPER_ERROR_CODES.includes(code)) return null;
      const text = message(raw.message);
      return text === null ? null : { type: 'error', code, message: text };
    }
    default:
      return null;
  }
}
