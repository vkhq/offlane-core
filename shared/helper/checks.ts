// Checks of what goes to the Mac helper and of every line it sends back.
// A request that fails its check never starts the helper; a line that
// fails its check ends it, as a helper saying something unexpected can't be
// trusted with the rest. Each check returns a fresh copy holding only what
// the protocol names, or null.
//
// Pure: no Electron, Node or React here.
import {
  AUDIO_TRANSPORTS,
  type AudioChange,
  type AudioDevice,
  type AudioSide,
  type AudioState,
  type AudioTransport,
  type Capabilities,
  CAPTURE_CHUNK_MAX,
  type CaptureLine,
  CODE_TYPES,
  type CodeType,
  type FoundCode,
  HELPER_WATCHES,
  HELPER_COMMANDS,
  HELPER_ERROR_CODES,
  type HelperCommand,
  type HelperErrorCode,
  type HelperLine,
  type HelperRequests,
  type HelperResults,
  type HelperSegment,
  type HelperWord,
  type HelperWatchCommand,
  type HelperWatchLine,
  type HelperWatchMessages,
  type HelperWatchRequests,
  type LanguageStatus,
  MICROPHONE_ACCESS,
  type MicrophoneAccess,
  type ModelAvailability,
  type RecognizedLine,
  SPEAK_SPEED_MAX,
  SPEAK_SPEED_MIN,
  type SpeakLine,
  type Voice,
  VOICE_QUALITIES,
  type VoiceQuality,
} from './protocol';
import {
  isProbePermission,
  PROBE_STATUSES,
  type ProbeStatus,
} from '../launcher/permissionCheck';
import { isTravelMode, MAX_PLACE } from '../launcher/travel';
import {
  checkPicked,
  checkPickRequest,
  checkTaken,
  checkTakeRequest,
} from '../capture/checks';
import { checkScrollLine, checkScrollRequest } from '../capture/scrollChecks';
import {
  checkJoined,
  checkJoinRequest,
  checkRecordMessage,
  checkRecordRequest,
  recordLine,
} from '../capture/recordChecks';
import {
  checkAccessRequest,
  checkAccessResult,
  checkAddRequest,
  checkAddResult,
  checkEventsRequest,
  checkEventsResult,
  checkListRequest,
  checkListResult,
} from '../agenda/checks';
import {
  checkReminderAccessRequest,
  checkReminderAccessResult,
  checkReminderAddRequest,
  checkReminderAddResult,
  checkReminderListsRequest,
  checkReminderListsResult,
  checkRemoveRequest,
  checkRemoveResult,
} from '../agenda/reminders';
import {
  checkChangedResult,
  checkReminderDayRequest,
  checkReminderDayResult,
  checkReminderDoneRequest,
  checkReminderMoveRequest,
} from '../agenda/today';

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
  /** Sound devices listed, or changed in one request. */
  audioDevices: 256,
  audioUid: 512,
  audioName: 256,
  /** Words and names a transcript is likely to hold. */
  vocabulary: 100,
  vocabularyWord: 50,
  /** Words in one line of transcript, and characters in one word. */
  words: 20_000,
  word: 200,
  /** Codes found in one picture: far more than a screen holds. */
  codes: 100,
  /** Characters a code says: a QR code holds at most about 7,000. */
  codeText: 8000,
  /** Characters of base64 in a QR code made: well under a line's limit. */
  qrPng: 900_000,
  /** Voices listed: macOS has a few hundred with every one downloaded. */
  voices: 2000,
  voiceId: 512,
  voiceName: 256,
  /** Characters read aloud at once: a long article, and more. */
  speakText: 200_000,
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

  'read-codes': (raw) => {
    const image = checkHelperPath(raw.image);
    return image && Object.keys(raw).length === 1 ? { image } : null;
  },

  'make-qr': (raw) => {
    const text = string(raw.text, LIMITS.codeText);
    return text && Object.keys(raw).length === 1 ? { text } : null;
  },

  voices: (raw) => (Object.keys(raw).length === 0 ? {} : null),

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
    if (!audio || !language) return null;
    if (raw.words !== undefined && typeof raw.words !== 'boolean') return null;
    const words = raw.words === true ? { words: true } : {};
    if (raw.vocabulary === undefined) return { audio, language, ...words };
    const vocabulary = texts(
      raw.vocabulary,
      LIMITS.vocabulary,
      LIMITS.vocabularyWord,
      Infinity,
    );
    return vocabulary ? { audio, language, vocabulary, ...words } : null;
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

  'audio-devices': (raw) => (Object.keys(raw).length === 0 ? {} : null),

  'audio-set': (raw) => {
    if (!Array.isArray(raw.changes)) return null;
    if (raw.changes.length > LIMITS.audioDevices) return null;
    const changes: AudioChange[] = [];
    for (const item of raw.changes) {
      const change = audioChange(item);
      if (!change) return null;
      changes.push(change);
    }
    if (raw.output === undefined) {
      return changes.length === 0 ? null : { changes };
    }
    const output = string(raw.output, LIMITS.audioUid);
    if (!output) return null;
    return { changes, output };
  },
  'microphone-access': (raw) =>
    Object.keys(raw).length === 1 && typeof raw.ask === 'boolean'
      ? { ask: raw.ask }
      : null,
  'microphone-in-use': (raw) => (Object.keys(raw).length === 0 ? {} : null),
  'permission-probe': (raw) =>
    Object.keys(raw).length === 2 &&
    isProbePermission(raw.permission) &&
    typeof raw.ask === 'boolean'
      ? { permission: raw.permission, ask: raw.ask }
      : null,
  'travel-time': (raw) => {
    const from = raw.from === null ? null : place(raw.from);
    const to = place(raw.to);
    if (!isTravelMode(raw.mode) || from === undefined || to === undefined) {
      return null;
    }
    return { mode: raw.mode, from, to };
  },
  'capture-pick': (raw) => checkPickRequest(raw),
  'capture-take': (raw) => checkTakeRequest(raw, checkHelperPath),
  'join-recording': (raw) => checkJoinRequest(raw, checkHelperPath),
  'calendar-access': (raw) => checkAccessRequest(raw),
  'calendar-list': (raw) => checkListRequest(raw),
  'calendar-events': (raw) => checkEventsRequest(raw),
  'calendar-add': (raw) => checkAddRequest(raw),
  'calendar-remove': (raw) => checkRemoveRequest(raw),
  'reminder-access': (raw) => checkReminderAccessRequest(raw),
  'reminder-lists': (raw) => checkReminderListsRequest(raw),
  'reminder-add': (raw) => checkReminderAddRequest(raw),
  'reminder-remove': (raw) => checkRemoveRequest(raw),
  'reminder-day': (raw) => checkReminderDayRequest(raw),
  'reminder-done': (raw) => checkReminderDoneRequest(raw),
  'reminder-move': (raw) => checkReminderMoveRequest(raw),
};

/** A place's name, as asked about or as Maps calls it, or undefined. */
function place(value: unknown): string | undefined {
  const name = string(value, MAX_PLACE);
  return name && name.trim() !== '' && !CONTROL.test(name) ? name : undefined;
}

/** One change to a device: a side, and a mute or a volume or both. */
function audioChange(raw: unknown): AudioChange | null {
  if (!isObject(raw)) return null;
  const uid = string(raw.uid, LIMITS.audioUid);
  if (!uid || (raw.side !== 'input' && raw.side !== 'output')) return null;
  const change: AudioChange = { uid, side: raw.side };
  if (raw.muted !== undefined) {
    if (typeof raw.muted !== 'boolean') return null;
    change.muted = raw.muted;
  }
  if (raw.volume !== undefined) {
    const volume = number(raw.volume, 0, 1);
    if (volume === null) return null;
    change.volume = volume;
  }
  return change.muted === undefined && change.volume === undefined
    ? null
    : change;
}

function audioSide(raw: unknown): AudioSide | null {
  if (!isObject(raw)) return null;
  if (raw.muted !== null && typeof raw.muted !== 'boolean') return null;
  const volume = raw.volume === null ? null : number(raw.volume, 0, 1);
  if (raw.volume !== null && volume === null) return null;
  return { muted: raw.muted, volume };
}

function audioDevice(raw: unknown): AudioDevice | null {
  if (!isObject(raw)) return null;
  const uid = string(raw.uid, LIMITS.audioUid);
  const name = string(raw.name, LIMITS.audioName);
  if (!uid || name === null) return null;
  if (!AUDIO_TRANSPORTS.includes(raw.transport as AudioTransport)) return null;
  if (typeof raw.headphones !== 'boolean') return null;
  const input = raw.input === null ? null : audioSide(raw.input);
  const output = raw.output === null ? null : audioSide(raw.output);
  if ((raw.input !== null && !input) || (raw.output !== null && !output)) {
    return null;
  }
  return {
    uid,
    // A device with no name of its own is still one to show.
    name: message(name) || 'Unnamed Device',
    transport: raw.transport as AudioTransport,
    headphones: raw.headphones,
    input,
    output,
  };
}

/** The sound devices as the helper says they are, or null. Each uid is
 *  listed once; a default that isn't among them, on that side, is none. */
export function checkAudioState(raw: unknown): AudioState | null {
  if (!isObject(raw) || !Array.isArray(raw.devices)) return null;
  if (raw.devices.length > LIMITS.audioDevices) return null;
  const devices: AudioDevice[] = [];
  const seen = new Set<string>();
  for (const item of raw.devices) {
    const device = audioDevice(item);
    if (!device || seen.has(device.uid)) return null;
    seen.add(device.uid);
    devices.push(device);
  }
  const side = (value: unknown, which: 'input' | 'output') => {
    if (value !== null && string(value, LIMITS.audioUid) === null) {
      return undefined;
    }
    const device = devices.find((one) => one.uid === value);
    return device?.[which] ? device.uid : null;
  };
  const output = side(raw.output, 'output');
  const input = side(raw.input, 'input');
  if (output === undefined || input === undefined) return null;
  return { devices, output, input };
}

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

/** A voice as the helper lists it, or null. */
function checkVoice(raw: unknown): Voice | null {
  if (!isObject(raw)) return null;
  const id = string(raw.id, LIMITS.voiceId);
  const name = string(raw.name, LIMITS.voiceName);
  const language = checkLanguageTag(raw.language);
  const quality = raw.quality as VoiceQuality;
  if (!id || !name || !language || CONTROL.test(id) || CONTROL.test(name)) {
    return null;
  }
  if (!VOICE_QUALITIES.includes(quality)) return null;
  return { id, name, language, quality };
}

function foundCode(raw: unknown): FoundCode | null {
  if (!isObject(raw)) return null;
  const type = raw.type as CodeType;
  const text = string(raw.text, LIMITS.codeText);
  const where = box(raw.box);
  if (!CODE_TYPES.includes(type) || !text || !where) return null;
  return { type, text, box: where };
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

  'read-codes': (raw) => {
    if (!Array.isArray(raw.codes) || raw.codes.length > LIMITS.codes) {
      return null;
    }
    const codes: FoundCode[] = [];
    for (const item of raw.codes) {
      const code = foundCode(item);
      if (!code) return null;
      codes.push(code);
    }
    return { codes };
  },

  voices: (raw) => {
    if (!Array.isArray(raw.voices) || raw.voices.length > LIMITS.voices) {
      return null;
    }
    const voices: Voice[] = [];
    for (const item of raw.voices) {
      const voice = checkVoice(item);
      if (!voice) return null;
      voices.push(voice);
    }
    return { voices };
  },

  'make-qr': (raw) => {
    const png = string(raw.png, LIMITS.qrPng);
    const size = integer(raw.size, 21, 10_000);
    if (!png || size === null || !BASE64.test(png)) return null;
    return { png, size };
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

  'audio-devices': (raw) => checkAudioState(raw),

  'microphone-access': (raw) =>
    MICROPHONE_ACCESS.includes(raw.access as MicrophoneAccess)
      ? { access: raw.access as MicrophoneAccess }
      : null,
  'microphone-in-use': (raw) =>
    typeof raw.inUse === 'boolean' ? { inUse: raw.inUse } : null,

  'permission-probe': (raw, request) => {
    const before = probeStatus(raw.before);
    const after = probeStatus(raw.after);
    if (!before || !after || !isObject(raw.process)) return null;
    const pid = integer(raw.process.pid, 1, 2 ** 31);
    if (pid === null) return null;
    // Each a text, or null for one the helper couldn't read; anything
    // else is undefined, and refused.
    const optional = (value: unknown) =>
      value === null ? null : (string(value, LIMITS.path) ?? undefined);
    const path = optional(raw.process.path);
    const id = optional(raw.process.id);
    const team = optional(raw.process.team);
    if (path === undefined || id === undefined || team === undefined) {
      return null;
    }
    // An answer and its time only where it was asked to ask.
    if (!request.ask) {
      if (raw.answer !== null || raw.ms !== null) return null;
      return {
        process: { pid, path, id, team },
        before,
        answer: null,
        ms: null,
        after,
      };
    }
    // Asked, the answer is null only where none came in time.
    const answer = raw.answer === null ? null : probeStatus(raw.answer);
    const ms = number(raw.ms, 0, 24 * 3_600_000);
    if ((answer === null && raw.answer !== null) || ms === null) return null;
    return { process: { pid, path, id, team }, before, answer, ms, after };
  },

  'audio-set': (raw, request) => {
    const state = checkAudioState(raw.state);
    if (!state || !Array.isArray(raw.failed)) return null;
    // Only devices it was asked to change can have failed.
    const asked = new Set(request.changes.map(({ uid }) => uid));
    if (request.output !== undefined) asked.add(request.output);
    const failed: string[] = [];
    for (const uid of raw.failed) {
      if (typeof uid !== 'string' || !asked.has(uid)) return null;
      if (!failed.includes(uid)) failed.push(uid);
    }
    return { state, failed };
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

  'travel-time': (raw, request) => {
    switch (raw.status) {
      case 'found': {
        // Up to a month's journey, and once round the world and more.
        const seconds = number(raw.seconds, 0, 31 * 86_400);
        const metres = number(raw.metres, 0, 1e8);
        const from = place(raw.from);
        const to = place(raw.to);
        if (seconds === null || metres === null || !from || !to) return null;
        return { status: 'found', seconds, metres, from, to };
      }
      case 'no-place':
        // Only an end that was asked about by name can be one not found.
        if (raw.end === 'to' || (raw.end === 'from' && request.from !== null)) {
          return { status: 'no-place', end: raw.end };
        }
        return null;
      case 'no-route':
        return { status: 'no-route' };
      case 'no-location':
        return request.from === null ? { status: 'no-location' } : null;
      default:
        return null;
    }
  },

  'capture-pick': (raw, request) => checkPicked(raw, request),
  'capture-take': (raw, request) => checkTaken(raw, request),
  'join-recording': (raw) => checkJoined(raw),
  'calendar-access': (raw) => checkAccessResult(raw),
  'calendar-list': (raw) => checkListResult(raw),
  'calendar-events': (raw) => checkEventsResult(raw),
  'calendar-add': (raw) => checkAddResult(raw),
  'calendar-remove': (raw) => checkRemoveResult(raw),
  'reminder-access': (raw) => checkReminderAccessResult(raw),
  'reminder-lists': (raw) => checkReminderListsResult(raw),
  'reminder-add': (raw) => checkReminderAddResult(raw),
  'reminder-remove': (raw) => checkRemoveResult(raw),
  'reminder-day': (raw) => checkReminderDayResult(raw),
  'reminder-done': (raw) => checkChangedResult(raw),
  'reminder-move': (raw) => checkChangedResult(raw),
};

/** A video the helper made: how long it lasts. */
function videoMade(raw: Json): { seconds: number } | null {
  const seconds = number(raw.seconds, 0, 1e7);
  return seconds === null ? null : { seconds };
}

function probeStatus(value: unknown): ProbeStatus | null {
  return PROBE_STATUSES.includes(value as ProbeStatus)
    ? (value as ProbeStatus)
    : null;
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

/** A line's words, each with its times; null where any isn't one. */
function words(value: unknown): HelperWord[] | null {
  if (!Array.isArray(value) || value.length > LIMITS.words) return null;
  const checked: HelperWord[] = [];
  for (const one of value) {
    if (!isObject(one)) return null;
    const text = string(one.text, LIMITS.word);
    const start = number(one.start, 0, 1e7);
    const end = number(one.end, 0, 1e7);
    if (text === null || start === null || end === null || end < start) {
      return null;
    }
    checked.push({ text, start, end });
  }
  return checked;
}

/** A line of transcript; its words only where they were asked for, as
 *  any others aren't wanted. */
function segment(raw: Json, wantWords: boolean): HelperSegment | null {
  const start = number(raw.start, 0, 1e7);
  const end = number(raw.end, 0, 1e7);
  const text = string(raw.text, LIMITS.text);
  if (start === null || end === null || text === null || end < start) {
    return null;
  }
  if (!wantWords || raw.words === undefined) return { start, end, text };
  const heard = words(raw.words);
  return heard ? { start, end, text, words: heard } : null;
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
      const checked = segment(
        raw,
        (request as HelperRequests['transcribe']).words === true,
      );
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

export function isHelperWatch(value: unknown): value is HelperWatchCommand {
  return HELPER_WATCHES.includes(value as HelperWatchCommand);
}

/** Checks what a watch is sent, giving a copy holding only its own
 *  fields, or null. */
export function checkWatchRequest<C extends HelperWatchCommand>(
  command: C,
  raw: unknown,
): HelperWatchRequests[C] | null {
  if (!isHelperWatch(command) || !isObject(raw)) return null;
  if (command === 'watch-audio') {
    return (Object.keys(raw).length === 0 ? {} : null) as
      | HelperWatchRequests[C]
      | null;
  }
  if (command === 'speak') {
    return checkSpeakRequest(raw) as HelperWatchRequests[C] | null;
  }
  if (command === 'capture-scroll') {
    return checkScrollRequest(raw, checkHelperPath) as
      | HelperWatchRequests[C]
      | null;
  }
  if (command === 'record-screen') {
    return checkRecordRequest(raw, checkHelperPath) as
      | HelperWatchRequests[C]
      | null;
  }
  if (Object.keys(raw).some((key) => key !== 'device')) return null;
  const device =
    raw.device === null ? null : string(raw.device, LIMITS.audioUid);
  if (device === '' || (device === null && raw.device !== null)) return null;
  return { device } as HelperWatchRequests[C];
}

/** Checks what a watch is told after its request, giving a copy, or null:
 *  only a recording is told anything, to pause or resume. */
export function checkWatchMessage<C extends HelperWatchCommand>(
  command: C,
  raw: unknown,
): HelperWatchMessages[C] | null {
  if (command !== 'record-screen') return null;
  return checkRecordMessage(raw) as HelperWatchMessages[C] | null;
}

/** What reading aloud is sent: some text, a voice or the default, and a
 *  speed within reason. */
function checkSpeakRequest(raw: Json): HelperWatchRequests['speak'] | null {
  if (
    Object.keys(raw).some((key) => !['text', 'voice', 'speed'].includes(key))
  ) {
    return null;
  }
  const text = string(raw.text, LIMITS.speakText);
  const voice = raw.voice === null ? null : string(raw.voice, LIMITS.voiceId);
  const speed = number(raw.speed, SPEAK_SPEED_MIN, SPEAK_SPEED_MAX);
  if (!text || text.trim() === '' || speed === null) return null;
  if (raw.voice !== null && (!voice || CONTROL.test(voice))) return null;
  return { text, voice, speed };
}

/** A line reading aloud writes, or null. A word is where the text has
 *  one; the helper is never sent more than LIMITS.speakText. */
function speakLine(raw: Json): SpeakLine | null {
  if (raw.type === 'spoken') return { type: 'spoken' };
  const from = integer(raw.from, 0, LIMITS.speakText);
  const length = integer(raw.length, 0, LIMITS.speakText);
  if (from === null || length === null) return null;
  return { type: 'speaking', from, length };
}

// Standard base64, padded, as Foundation writes it.
const BASE64 =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** A line a capture writes, or null. Samples must be whole 16-bit ones,
 *  at least one and at most a chunk's worth. */
function captureLine(raw: Json): CaptureLine | null {
  if (raw.type === 'started') {
    const device = string(raw.device, LIMITS.audioUid);
    const name = string(raw.name, LIMITS.audioName);
    return device && name !== null ? { type: 'started', device, name } : null;
  }
  if (raw.type !== 'audio') return null;
  const seq = integer(raw.seq, 0, Number.MAX_SAFE_INTEGER);
  const samples = raw.samples;
  if (seq === null || typeof samples !== 'string') return null;
  // Four characters of base64 are three bytes: anything longer than a
  // chunk's worth is refused before it is looked at.
  if (samples.length > Math.ceil((CAPTURE_CHUNK_MAX * 2) / 3) * 4) {
    return null;
  }
  if (samples.length === 0 || !BASE64.test(samples)) return null;
  const padding = samples.endsWith('==') ? 2 : samples.endsWith('=') ? 1 : 0;
  const bytes = (samples.length / 4) * 3 - padding;
  if (bytes % 2 !== 0) return null;
  return { type: 'audio', seq, samples };
}

/**
 * Reads one line the helper wrote while watching for `command`. Null for
 * anything a watch doesn't send: text that isn't JSON, a progress line or
 * a result, or what it watches in the wrong shape.
 */
export function parseWatchLine(
  command: HelperWatchCommand,
  line: string,
): HelperWatchLine | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isHelperWatch(command) || !isObject(raw)) return null;
  if (command === 'capture-scroll' && raw.type !== 'error') {
    return checkScrollLine(raw);
  }
  switch (raw.type) {
    case 'started':
    case 'audio':
      return command === 'capture-microphone' ? captureLine(raw) : null;
    case 'speaking':
    case 'spoken':
      return command === 'speak' ? speakLine(raw) : null;
    case 'recording':
    case 'paused':
    case 'resumed':
    case 'stopped':
      return command === 'record-screen' ? recordLine(raw) : null;
    case 'devices': {
      if (command !== 'watch-audio') return null;
      const value = checkAudioState(raw.value);
      return value ? { type: 'devices', value } : null;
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
