// What main and the Mac helper (`offlane-helper`) say to each other. The
// helper is started once per request as `offlane-helper <command>`; main
// writes the request as one JSON line on its stdin, and the helper answers
// with JSON lines on its stdout: progress as it goes, segments for a
// transcript, and then one result or one error. Main ends it after that.
// A watch is the one exception: it is sent `{}`, writes a line each time
// what it watches changes, and ends only when told to, or when its stdin
// closes, so one is never left behind by a main that has gone.
//
// Paths in requests are absolute and always made by main, never taken from
// a page. Pure: no Electron, Node or React here.

import type {
  CalendarAccess,
  CalendarInfo,
  EventWhen,
  HelperEvent,
} from '../agenda/types';
import type {
  ReminderAccess,
  ReminderDue,
  ReminderList,
  ReminderRepeat,
} from '../agenda/reminders';
import type { HelperReminder } from '../agenda/today';
import type { ScrollLine, ScrollRequest } from '../capture/scroll';
import type { KeysNoted } from '../capture/notes';
import type { RecordingEnd } from '../capture/recording';
import type { Rect } from '../capture/types';
import type { ProbePermission, ProbeStatus } from '../launcher/permissionCheck';
import type { TravelAnswer, TravelMode } from '../launcher/travel';

/** What the helper can be asked to do. */
export type HelperCommand =
  | 'capabilities'
  | 'recognize-text'
  | 'read-codes'
  | 'make-qr'
  | 'voices'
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
  | 'extract-audio'
  | 'audio-devices'
  | 'audio-set'
  | 'microphone-access'
  | 'microphone-in-use'
  | 'permission-probe'
  | 'travel-time'
  | 'capture-pick'
  | 'capture-take'
  | 'join-recording'
  | 'calendar-access'
  | 'calendar-list'
  | 'calendar-events'
  | 'calendar-add'
  | 'calendar-remove'
  | 'reminder-access'
  | 'reminder-lists'
  | 'reminder-add'
  | 'reminder-remove'
  | 'reminder-day'
  | 'reminder-done'
  | 'reminder-move';

export const HELPER_COMMANDS: readonly HelperCommand[] = [
  'capabilities',
  'recognize-text',
  'read-codes',
  'make-qr',
  'voices',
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
  'audio-devices',
  'audio-set',
  'microphone-access',
  'microphone-in-use',
  'permission-probe',
  'travel-time',
  'capture-pick',
  'capture-take',
  'join-recording',
  'calendar-access',
  'calendar-list',
  'calendar-events',
  'calendar-add',
  'calendar-remove',
  'reminder-access',
  'reminder-lists',
  'reminder-add',
  'reminder-remove',
  'reminder-day',
  'reminder-done',
  'reminder-move',
];

/** What the helper can be asked to watch: it then writes a line each time
 *  what it watches changes, and goes on until main ends it or closes its
 *  stdin. Never a result. `capture-microphone` is a watch too: what it
 *  watches is the microphone, and each line is the sound heard since the
 *  one before. So is `speak`: it reads text aloud, writes a line as each
 *  word is spoken and one once all is, and stops speaking at once when
 *  its stdin closes. `capture-scroll` takes pictures of an area as it is
 *  scrolled, a line for each, until its stdin closes. `record-screen`
 *  records the screen until its stdin closes, and is told on it to pause
 *  and resume. */
export type HelperWatchCommand =
  | 'watch-audio'
  | 'capture-microphone'
  | 'speak'
  | 'capture-scroll'
  | 'record-screen';

export const HELPER_WATCHES: readonly HelperWatchCommand[] = [
  'watch-audio',
  'capture-microphone',
  'speak',
  'capture-scroll',
  'record-screen',
];

/** What each watch is sent, as its one line on stdin. */
export type HelperWatchRequests = {
  'watch-audio': Record<string, never>;
  /** The input device to hear, by its uid; null, or one that isn't
   *  connected, for the Mac's default input. */
  'capture-microphone': { device: string | null };
  /** Text read aloud by the voice with this identifier, or the Mac's own
   *  default where null, at `speed` times its usual pace. */
  speak: { text: string; voice: string | null; speed: number };
  /** Pictures of an area as it is scrolled (see ../capture/scroll.ts). */
  'capture-scroll': ScrollRequest;
  /** Records what `target` names through macOS's own recorder, with the
   *  pointer, and with the windows of the apps in `leaveOut` left out: the
   *  Mac's sound with `systemAudio`, the default microphone with
   *  `microphone`, and the camera in a round bubble with `camera`. Part n
   *  is written at `parts` + n + ".mov", from 1, a new one after each
   *  resume. It stops, writing out the part under way, when its stdin
   *  closes. It notes the pointer, each click and, with `keys`, each
   *  shortcut in `notes`, with when each part began (see
   *  ../capture/notes.ts). */
  'record-screen': RecordRequest;
};

export interface RecordRequest {
  target: CaptureShot;
  parts: string;
  leaveOut: string[];
  systemAudio: boolean;
  microphone: boolean;
  camera: boolean;
  notes: string;
  keys: boolean;
}

/** What a recording is told on its stdin after its request, a line each:
 *  to end the part under way, or to start the next. */
export type RecordMessage = { do: 'pause' } | { do: 'resume' };

/** What the helper can be told while it watches, by watch. */
export type HelperWatchMessages = {
  'watch-audio': never;
  'capture-microphone': never;
  speak: never;
  'capture-scroll': never;
  'record-screen': RecordMessage;
};

/** What a recording tells of: that macOS is recording, the size of the
 *  picture in pixels, the display's pixels per point, the app shown and
 *  whether shortcuts are noted (a helper before them doesn't say);
 *  each pause and resume, once done; and, last, that it stopped, why, how
 *  many parts it wrote and how long they last together in seconds. */
export type RecordLine =
  | {
      type: 'recording';
      width: number;
      height: number;
      scale: number;
      app: string | null;
      keys?: KeysNoted;
    }
  | { type: 'paused' }
  | { type: 'resumed' }
  | {
      type: 'stopped';
      why: Exclude<RecordingEnd, 'long' | 'stopping'>;
      parts: number;
      seconds: number;
    };

/** The slowest and fastest a voice is asked to read, as a share of its
 *  usual pace. */
export const SPEAK_SPEED_MIN = 0.5;
export const SPEAK_SPEED_MAX = 2.5;

/** What reading aloud tells of: the word being spoken, as where it starts
 *  in the text and how long it is, in UTF-16 units as JavaScript counts
 *  them; and, once, that all of it has been spoken. */
export type SpeakLine =
  | { type: 'speaking'; from: number; length: number }
  | { type: 'spoken' };

/** The sound a capture writes: 16 kHz, one channel, signed 16-bit samples,
 *  little-endian, as speech recognition wants it. */
export const CAPTURE_RATE = 16_000;
/** The most samples one line carries: a quarter of a second. The helper
 *  writes about a tenth of a second at a time. */
export const CAPTURE_CHUNK_MAX = CAPTURE_RATE / 4;

/** What a capture tells of, line by line. */
export type CaptureLine =
  /** The microphone is on: the uid and name of the device heard. */
  | { type: 'started'; device: string; name: string }
  /** Samples heard, in base64; `seq` counts lines from 0, so one lost
   *  between is noticed. */
  | { type: 'audio'; seq: number; samples: string };

/** What each watch tells of. */
export type HelperWatchStates = {
  'watch-audio': AudioState;
  'capture-microphone': CaptureLine;
  speak: SpeakLine;
  'capture-scroll': ScrollLine;
  'record-screen': RecordLine;
};

/** Whether macOS lets Offlane use the microphone: allowed, refused by the
 *  person, never asked, or kept from them by a profile. */
export type MicrophoneAccess =
  | 'allowed'
  | 'denied'
  | 'not-asked'
  | 'restricted';

export const MICROPHONE_ACCESS: readonly MicrophoneAccess[] = [
  'allowed',
  'denied',
  'not-asked',
  'restricted',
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

/** One word of a line, with its times in seconds from the start. */
export type HelperWord = { text: string; start: number; end: number };

/** A line of transcript, with its times in seconds from the start; with
 *  each of its words and their times where they were asked for. */
export type HelperSegment = {
  start: number;
  end: number;
  text: string;
  words?: HelperWord[];
};

/** How a sound device is joined to the Mac, as Core Audio says. */
export type AudioTransport =
  | 'built-in'
  | 'usb'
  | 'bluetooth'
  | 'hdmi'
  | 'displayport'
  | 'thunderbolt'
  | 'airplay'
  | 'virtual'
  | 'aggregate'
  | 'other';

export const AUDIO_TRANSPORTS: readonly AudioTransport[] = [
  'built-in',
  'usb',
  'bluetooth',
  'hdmi',
  'displayport',
  'thunderbolt',
  'airplay',
  'virtual',
  'aggregate',
  'other',
];

/** One side of a sound device, its input or its output: whether it is
 *  muted and its volume (0 to 1), each null where it can't be changed. */
export interface AudioSide {
  muted: boolean | null;
  volume: number | null;
}

/** A sound device, by the id Core Audio keeps for it across reconnects. */
export interface AudioDevice {
  uid: string;
  name: string;
  transport: AudioTransport;
  /** Worn on the head: headphones plugged into the Mac, or a set that
   *  says it is headphones or a headset, or one on Bluetooth. */
  headphones: boolean;
  /** Null for a device with no input, or no output. */
  input: AudioSide | null;
  output: AudioSide | null;
}

/** The Mac's sound devices, and those sound goes to and comes from now. */
export interface AudioState {
  devices: AudioDevice[];
  /** The uid of the default output, and of the default input; null for
   *  none. */
  output: string | null;
  input: string | null;
}

/** A change to one side of a device. */
export interface AudioChange {
  uid: string;
  side: 'input' | 'output';
  muted?: boolean;
  volume?: number;
}

/** One line the helper writes while watching. */
export type HelperWatchLine =
  | { type: 'devices'; value: AudioState }
  | CaptureLine
  | SpeakLine
  | ScrollLine
  | RecordLine
  | { type: 'error'; code: HelperErrorCode; message: string };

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

/** The kinds of code found in a picture: a QR code, the square and
 *  stacked codes some tickets and labels carry, and every kind of barcode
 *  in a line, which are told apart no further. */
export type CodeType = 'qr' | 'aztec' | 'data-matrix' | 'pdf417' | 'barcode';

export const CODE_TYPES: readonly CodeType[] = [
  'qr',
  'aztec',
  'data-matrix',
  'pdf417',
  'barcode',
];

/** A code found in a picture: what it says, as text, and where it is, as
 *  a recognized line's box is. A code holding only bytes that aren't text
 *  isn't listed. */
export type FoundCode = {
  type: CodeType;
  text: string;
  box: [number, number, number, number];
};

/** How good a voice sounds, as macOS ranks them. */
export type VoiceQuality = 'default' | 'enhanced' | 'premium';

export const VOICE_QUALITIES: readonly VoiceQuality[] = [
  'default',
  'enhanced',
  'premium',
];

/** A voice on this Mac that can read text aloud. */
export type Voice = {
  id: string;
  name: string;
  /** Its language, as a BCP 47 tag: "en-GB", "hi-IN". */
  language: string;
  quality: VoiceQuality;
};

/** What each command is sent. */
export type HelperRequests = {
  capabilities: Record<string, never>;
  'recognize-text': {
    images: string[];
    languages: string[] | 'auto';
    fast?: boolean;
  };
  /** The QR codes and barcodes in one picture. */
  'read-codes': { image: string };
  /** A QR code saying `text`, as its UTF-8 bytes, with medium error
   *  correction. */
  'make-qr': { text: string };
  /** The voices that can read aloud, novelty voices left out. */
  voices: Record<string, never>;
  'lift-subject': { image: string; out: string; crop: boolean };
  /** `vocabulary`: words and names the speech is likely to hold, spelled
   *  as the person spells them. `words`: each line comes with its words
   *  and their times. */
  transcribe: {
    audio: string;
    language: string;
    vocabulary?: string[];
    words?: boolean;
  };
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
  /** The sound devices as they are now. */
  'audio-devices': Record<string, never>;
  /** Each change made, in order, then `output` made the default output. */
  'audio-set': { changes: AudioChange[]; output?: string };
  /** Whether Offlane may use the microphone; with `ask`, macOS asks the
   *  person first if they never were. Asked only as the person turns on
   *  something that needs it. */
  'microphone-access': { ask: boolean };
  /** Whether any app is using a microphone now, as it does in a call.
   *  Needs no permission, and hears nothing. */
  'microphone-in-use': Record<string, never>;
  /** What macOS says of one permission in the helper; with `ask`, macOS
   *  is asked for it first. Only Permission Check asks this, and the core
   *  sends `ask` only where the app's Info.plist has the reason. */
  'permission-probe': { permission: ProbePermission; ask: boolean };
  /** How long a journey takes, asked of Apple Maps: from `from`, or from
   *  where the Mac is for null, which macOS asks the person to allow the
   *  first time. */
  'travel-time': { mode: TravelMode; from: string | null; to: string };
  /** Has the person pick an area of one display, by dragging, or a window,
   *  by clicking it, over a dimmed screen; Esc picks nothing. The windows of
   *  the apps whose bundle ids are in `leaveOut`, or start with one and a
   *  dot, are never offered. */
  'capture-pick': { mode: 'area' | 'window'; leaveOut: string[] };
  /** Takes a picture of what `target` names, written at `out` as PNG at
   *  the display's own sharpness, without the pointer, and with the
   *  windows of the apps in `leaveOut` left out. */
  'capture-take': { target: CaptureShot; out: string; leaveOut: string[] };
  /** The parts of a recording, in order, joined into one file at `out`
   *  without making the picture or sound again. */
  'join-recording': { parts: string[]; out: string };
  /** Whether Offlane may use the person's calendars; with `ask`, macOS
   *  asks the person first, if they never were or allowed adding only.
   *  Sent only when the person asks for it. */
  'calendar-access': { ask: boolean };
  /** The person's calendars. Never asks. */
  'calendar-list': Record<string, never>;
  /** Every event from `from` to `to` (ms since 1970) in the calendars
   *  with these ids, or in all of them for null. Never asks. */
  'calendar-events': { from: number; to: number; calendars: string[] | null };
  /** Adds one event, to the calendar with this id, or to the one macOS
   *  adds new events to for null. Never asks. */
  'calendar-add': {
    title: string;
    location: string | null;
    when: EventWhen;
    calendar: string | null;
  };
  /** Takes back an event Offlane added, by the id EventKit gave it. Never
   *  asks. */
  'calendar-remove': { id: string };
  /** Whether Offlane may use the person's reminders; with `ask`, macOS
   *  asks the person first if they never were. Sent only as the person
   *  adds their first reminder, or asks for it. */
  'reminder-access': { ask: boolean };
  /** The person's lists, and the one macOS adds new reminders to. Never
   *  asks. */
  'reminder-lists': Record<string, never>;
  /** Adds one reminder, to the list with this id, or to the one macOS
   *  adds new reminders to for null. Never asks. */
  'reminder-add': {
    title: string;
    notes: string | null;
    link: string | null;
    list: string | null;
    due: ReminderDue | null;
    repeat: ReminderRepeat | null;
  };
  /** Takes back a reminder Offlane added, by the id EventKit gave it.
   *  Never asks. */
  'reminder-remove': { id: string };
  /** The reminders not done that are due before `before`, late ones too,
   *  and those ticked off from `doneFrom` to `doneTo`. Never asks. */
  'reminder-day': { before: number; doneFrom: number; doneTo: number };
  /** Ticks a reminder off, or back on. Never asks. */
  'reminder-done': { id: string; done: boolean };
  /** Changes when a reminder is due. Never asks. */
  'reminder-move': { id: string; due: ReminderDue };
};

/** What a capture takes: an area of a display, in points from its top
 *  left; a window, with or without its shadow; or the whole display the
 *  pointer is on. */
export type CaptureShot =
  | { kind: 'area'; display: number; rect: Rect }
  | { kind: 'window'; window: number; shadow: boolean }
  | { kind: 'screen' };

/** What was picked: an area, with the size of its display in points, or a
 *  window by the number macOS gives it; null where the person pressed Esc. */
export type CapturePicked =
  | {
      kind: 'area';
      display: number;
      rect: Rect;
      bounds: { width: number; height: number };
    }
  | { kind: 'window'; window: number }
  | null;

/** What each command answers with, in its result line. */
export type HelperResults = {
  capabilities: Capabilities;
  'recognize-text': {
    pages: { lines: RecognizedLine[]; language: string | null }[];
  };
  /** In the order Vision found them, each once. */
  'read-codes': { codes: FoundCode[] };
  /** The code as a black and white PNG, in base64, `size` pixels a side,
   *  with a quiet border of four modules. */
  'make-qr': { png: string; size: number };
  voices: { voices: Voice[] };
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
  'audio-devices': AudioState;
  /** The devices once changed, and the uid of each device whose change
   *  macOS didn't make (the output's, if it couldn't be made the
   *  default). */
  'audio-set': { state: AudioState; failed: string[] };
  /** Whether it is allowed now, once asked if it was to be. */
  'microphone-access': { access: MicrophoneAccess };
  'microphone-in-use': { inUse: boolean };
  /** The helper as it ran, the state before, what asking answered and
   *  how long that took in ms, and the state after. Without `ask` the
   *  answer and time are null; with it, the answer is null where none
   *  came within the check's limit, and the time is how long was waited. */
  'permission-probe': {
    process: {
      pid: number;
      path: string | null;
      id: string | null;
      team: string | null;
    };
    before: ProbeStatus;
    answer: ProbeStatus | null;
    ms: number | null;
    after: ProbeStatus;
  };
  /** A journey, or why there is none; Maps that can't be reached is an
   *  error line instead. */
  'travel-time': TravelAnswer;
  'capture-pick': { picked: CapturePicked };
  /** The picture's size in pixels, the display's pixels per point, and the
   *  name of the app it shows, where one does. */
  'capture-take': {
    width: number;
    height: number;
    scale: number;
    app: string | null;
  };
  /** How long the file made lasts. */
  'join-recording': { seconds: number };
  'calendar-access': { access: CalendarAccess };
  'calendar-list': { calendars: CalendarInfo[] };
  /** In the order they start. `truncated` where there were more than one
   *  answer can hold. */
  'calendar-events': { events: HelperEvent[]; truncated: boolean };
  /** The id EventKit gave the event, and the calendar it went to. */
  'calendar-add': { id: string; calendar: string };
  /** Whether it was there to take back. */
  'calendar-remove': { removed: boolean };
  'reminder-access': { access: ReminderAccess };
  /** `default` is null where macOS has no list to add to. */
  'reminder-lists': { lists: ReminderList[]; default: string | null };
  /** The id EventKit gave the reminder, and the list it went to. */
  'reminder-add': { id: string; list: string };
  'reminder-remove': { removed: boolean };
  /** `truncated` where there were more than one answer holds. */
  'reminder-day': {
    due: HelperReminder[];
    done: HelperReminder[];
    truncated: boolean;
  };
  /** Whether the reminder was there to change. */
  'reminder-done': { changed: boolean };
  'reminder-move': { changed: boolean };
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
  /** Whether no request of this command has been answered since the core
   *  started: the first may wait for macOS to get its models ready. */
  cold?: boolean;
};

/** What the first text recognition since the core started may take beyond
 *  the others: macOS loads Vision's models for it, which took more than
 *  three minutes on a large page right after Offlane started, where the
 *  same page read again took seconds. */
export const COLD_TEXT_EXTRA_MS = 7 * 60_000;

/**
 * How long the helper may take to answer a request before it is stopped.
 * Most commands get 30 seconds. A transcript takes about as long as the
 * audio at worst, with room to spare, and as long as possible when the
 * length isn't known; text generation scales with what it reads and
 * writes; recognition with the number of pictures, and the first more;
 * and fetching a language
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
    case 'read-codes':
    case 'lift-subject':
      // As text recognition, the first cut-out or code read after macOS or
      // the app is updated waits for Vision to get ready: well past half a
      // minute.
      return capped(6 * BASE_TIMEOUT_MS);
    case 'recognize-text': {
      const { images } = request as HelperRequests['recognize-text'];
      // The first request after macOS or the app is updated can take more
      // than a minute while Vision gets ready (67 s seen on an M1, longer
      // on a busy Mac). The first since the core started gets longer
      // still, as it may be the one that waits.
      return capped(
        6 * BASE_TIMEOUT_MS +
          images.length * 15_000 +
          (hints.cold ? COLD_TEXT_EXTRA_MS : 0),
      );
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
    case 'travel-time': {
      // From here, macOS may first ask the person to allow Location, and
      // they may take a while to answer.
      const { from } = request as HelperRequests['travel-time'];
      return from === null ? 4 * BASE_TIMEOUT_MS : BASE_TIMEOUT_MS;
    }
    case 'microphone-access': {
      // The person may take a while to answer macOS.
      const { ask } = request as HelperRequests['microphone-access'];
      return ask ? 10 * BASE_TIMEOUT_MS : BASE_TIMEOUT_MS;
    }
    case 'calendar-access': {
      // The person may take a while to answer macOS, as with the
      // microphone.
      const { ask } = request as HelperRequests['calendar-access'];
      return ask ? 10 * BASE_TIMEOUT_MS : BASE_TIMEOUT_MS;
    }
    case 'reminder-access': {
      // The person may take a while to answer macOS, as with Calendar.
      const { ask } = request as HelperRequests['reminder-access'];
      return ask ? 10 * BASE_TIMEOUT_MS : BASE_TIMEOUT_MS;
    }
    case 'calendar-events':
      // The first read after the Mac starts waits for Calendar's own store.
      return 2 * BASE_TIMEOUT_MS;
    case 'capture-pick':
      // The person picks at their own pace.
      return 20 * BASE_TIMEOUT_MS;
    case 'join-recording': {
      // Joining copies what was recorded, far faster than it plays; an
      // hour's length unknown.
      const seconds = hints.inputSeconds;
      if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) {
        return capped(2 * BASE_TIMEOUT_MS + 3600 * 1000);
      }
      return capped(2 * BASE_TIMEOUT_MS + seconds * 1000);
    }
    case 'permission-probe': {
      // The person may take a while to answer macOS, as with the
      // microphone.
      const { ask } = request as HelperRequests['permission-probe'];
      return ask ? 10 * BASE_TIMEOUT_MS : BASE_TIMEOUT_MS;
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
