// SPDX-License-Identifier: GPL-3.0-or-later
// Screen recordings: an area, a window or a screen recorded by the Mac
// helper through macOS's own recorder, with the Mac's sound, the microphone
// and a camera bubble as choices, kept in the capture folder as other
// captures are. What may be asked for, what a recording under way looks like
// to a face, and every decision about one that needs no disk or screen: how
// long it has run, when the disk is too full, and what to do with the parts
// of one that a core that stopped left behind.
//
// A pause ends the part being written and a resume starts the next, as
// macOS's recorder can't pause; the parts are joined into one file when the
// recording ends. Each part is whole on disk as soon as it ends, and the
// one being written plays as far as it got, so a recording outlives a core
// that stops half-way.
//
// Pure: no Electron, Node or React here.
import { captureSaveName } from './card';
import { appNameOf, type Capture, isCaptureId, MAX_SCALE } from './types';

/** Told to those holding the launcher scope as a recording starts, pauses,
 *  resumes and ends: the state a face draws its bar from. */
export const RECORDING_TOPIC = 'capture:recording';

/** What can be recorded: an area the person picks, a window they click, or
 *  the screen the pointer is on. */
export type RecordTarget = 'area' | 'window' | 'screen';

export const RECORD_TARGETS: readonly RecordTarget[] = [
  'area',
  'window',
  'screen',
];

export const isRecordTarget = (value: unknown): value is RecordTarget =>
  typeof value === 'string' &&
  (RECORD_TARGETS as readonly string[]).includes(value);

/** What the person chose to record besides the screen: the Mac's own
 *  sound, the microphone, and the camera in a round bubble in a corner;
 *  and whether to note shortcuts, to show them afterwards. The pointer and
 *  clicks are always noted, which needs no permission; keys are noted only
 *  where this was chosen before recording, and only where macOS already
 *  lets Offlane listen to them: it is never asked for. */
export interface RecordOptions {
  systemAudio: boolean;
  microphone: boolean;
  camera: boolean;
  shortcuts: boolean;
}

export const DEFAULT_RECORD_OPTIONS: RecordOptions = {
  systemAudio: true,
  microphone: false,
  camera: false,
  shortcuts: false,
};

/** Options as stored or sent, each field checked; what is missing or wrong
 *  is the default's. */
export function recordOptionsOf(raw: unknown): RecordOptions {
  const given = isObject(raw) ? raw : {};
  const pick = (name: keyof RecordOptions) =>
    typeof given[name] === 'boolean'
      ? (given[name] as boolean)
      : DEFAULT_RECORD_OPTIONS[name];
  return {
    systemAudio: pick('systemAudio'),
    microphone: pick('microphone'),
    camera: pick('camera'),
    shortcuts: pick('shortcuts'),
  };
}

/** The longest a recording runs: it is ended, and kept, past this. */
export const MAX_RECORDING_MS = 3 * 60 * 60_000;

/** The most parts one recording is written in: one more than the pauses
 *  it may have. */
export const MAX_PARTS = 100;

/** How often the disk and the length are looked at while recording. */
export const RECORDING_TICK_MS = 10_000;

/** Free space needed to start: a few minutes of a busy Retina screen. */
export const START_FREE_BYTES = 1024 ** 3;
/** Below this while recording, the bar says the disk is nearly full. */
export const LOW_FREE_BYTES = 1024 ** 3;
/** Below this, the recording is ended and kept, so the disk never fills. */
export const STOP_FREE_BYTES = 300 * 1024 ** 2;

/** What the disk's free space means: room to go on, nearly full, or time
 *  to stop. Unknown space is room, as a disk that can't be asked mustn't
 *  end a recording; macOS's recorder ends it on a full disk itself. */
export function diskVerdict(freeBytes: number | null): 'room' | 'low' | 'stop' {
  if (freeBytes === null || !Number.isFinite(freeBytes)) return 'room';
  if (freeBytes < STOP_FREE_BYTES) return 'stop';
  if (freeBytes < LOW_FREE_BYTES) return 'low';
  return 'room';
}

/** Whether there is room to start a recording. */
export const roomToStart = (freeBytes: number | null) =>
  freeBytes === null ||
  !Number.isFinite(freeBytes) ||
  freeBytes >= START_FREE_BYTES;

/** Why a recording ended: the person stopped it (or macOS's own menu
 *  did), what was recorded went away (a display unplugged, a window
 *  closed), the disk was nearly full, it reached its longest, the core was
 *  stopping, or the helper failed. Whatever was recorded is kept. */
export type RecordingEnd =
  | 'asked'
  | 'screen'
  | 'disk'
  | 'long'
  | 'stopping'
  | 'failed';

export const RECORDING_ENDS: readonly RecordingEnd[] = [
  'asked',
  'screen',
  'disk',
  'long',
  'stopping',
  'failed',
];

/**
 * A recording as a face draws its bar: none under way, one being started
 * (the person is picking, or macOS is getting ready), one recording or
 * paused, or one being saved once it stopped. The time shown is `elapsed` ms as of `at` (ms since 1970), and
 * goes on from there while recording. `low` says the disk is nearly full.
 * `keys` says shortcuts were chosen and can't be noted, as macOS doesn't
 * let Offlane listen to the keyboard; `RECORD_WORDS.keys` says so.
 * `ended` is told once, as one ends: the capture kept, if any, and why.
 * A face that doesn't know a field draws without it.
 */
export type RecordingState =
  | { state: 'idle'; ended?: RecordingEnded }
  | { state: 'starting' }
  | { state: 'saving' }
  | {
      state: 'recording' | 'paused';
      id: string;
      elapsed: number;
      at: number;
      sound: RecordOptions;
      low?: true;
      keys?: 'refused';
    };

export interface RecordingEnded {
  why: RecordingEnd;
  /** The recording kept, by id; none where nothing was recorded. */
  capture?: string;
  /** In words for the person, where it ended by itself. */
  note?: string;
}

/** How long a recording has run at `now`: the time before its last start
 *  or resume, and the time since, when it isn't paused. */
export function elapsedAt(
  state: { state: 'recording' | 'paused'; elapsed: number; at: number },
  now: number,
): number {
  if (state.state === 'paused') return state.elapsed;
  return state.elapsed + Math.max(0, now - state.at);
}

/** The time a bar shows, as "4:05" or "1:02:09". */
export function recordingClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, '0');
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, '0')}:${seconds}`
    : `${minutes}:${seconds}`;
}

// ---- Parts on disk

/** A part's file in the capture folder: the recording's id, and its
 *  number from 1. */
export const recordingPartName = (id: string, part: number) =>
  `${id}.part${part}.mov`;

/** What the helper is given to name parts by: it adds the number and
 *  ".mov". */
export const recordingPartStem = (id: string) => `${id}.part`;

const PART = /^([0-9a-f-]{36})\.part([1-9][0-9]{0,2})\.mov$/;

/** The recording and part a file in the capture folder is, or null. */
export function partOf(name: string): { id: string; part: number } | null {
  const found = PART.exec(name);
  if (!found) return null;
  const part = Number(found[2]);
  return part <= MAX_PARTS ? { id: found[1], part } : null;
}

/** A recording that was started and not yet kept: its id, when it began,
 *  and, once macOS started recording, its size and the app it shows. Kept
 *  in the capture list, so its parts are never swept as leftovers, and a
 *  core that stopped finishes it at its next start. */
export interface PendingRecording {
  id: string;
  at: number;
  width?: number;
  height?: number;
  scale?: number;
  app?: string;
}

/** A pending recording as kept, checked: null for one that doesn't fit,
 *  whose parts are then swept as leftovers. */
export function checkPending(raw: unknown): PendingRecording | null {
  if (!isObject(raw)) return null;
  const { id, at, width, height, scale, app } = raw;
  if (!isCaptureId(id)) return null;
  if (!Number.isSafeInteger(at) || (at as number) < 0) return null;
  const pending: PendingRecording = { id, at: at as number };
  const sized =
    Number.isSafeInteger(width) &&
    Number.isSafeInteger(height) &&
    (width as number) >= 1 &&
    (height as number) >= 1 &&
    (width as number) <= 32_768 * MAX_SCALE &&
    (height as number) <= 32_768 * MAX_SCALE &&
    typeof scale === 'number' &&
    scale >= 1 &&
    scale <= MAX_SCALE;
  if (sized) {
    pending.width = width as number;
    pending.height = height as number;
    pending.scale = scale as number;
  }
  const name = appNameOf(app);
  if (name) pending.app = name;
  return pending;
}

/** A part found on disk: its number, size and when it last changed. */
export interface PartOnDisk {
  part: number;
  bytes: number;
  changed: number;
}

/** How long a part must be still before a core finishes a recording it
 *  didn't see end: the helper of a core that stopped writes its last part
 *  out as it ends. */
export const SETTLE_MS = 15_000;

/**
 * What to do with an unfinished recording found at start: wait while a part
 * may still be written; drop it where nothing was recorded; keep its one
 * part as it is; or join its parts, in order. Empty parts (macOS had
 * written nothing yet) are left out.
 */
export function recoveryOf(
  parts: readonly PartOnDisk[],
  now: number,
):
  | { kind: 'wait'; ms: number }
  | { kind: 'drop' }
  | { kind: 'keep'; part: number }
  | { kind: 'join'; parts: number[] } {
  const newest = Math.max(-Infinity, ...parts.map(({ changed }) => changed));
  // A part's time is finer than the clock's, so one just written can look
  // a moment ahead. One far ahead is of a clock set back since: waiting
  // for it would never end.
  const age = now - newest;
  if (parts.length > 0 && age < SETTLE_MS && age > -SETTLE_MS) {
    return { kind: 'wait', ms: Math.min(SETTLE_MS, SETTLE_MS - age) };
  }
  const kept = parts
    .filter(({ bytes }) => bytes > 0)
    .map(({ part }) => part)
    .sort((a, b) => a - b);
  if (kept.length === 0) return { kind: 'drop' };
  if (kept.length === 1) return { kind: 'keep', part: kept[0] };
  return { kind: 'join', parts: kept };
}

/** A recording's name where it is saved or dragged to, as a picture's:
 *  "Recording 2026-12-13 at 14.05.32.mov". */
export const recordingSaveName = (at: number): string =>
  captureSaveName(at)
    .replace(/^Capture /, 'Recording ')
    .replace(/\.png$/, '.mov');

// ---- The launcher

/** The launcher's commands, each of which can be given a hotkey. */
export const RECORD_COMMANDS = [
  {
    id: 'command:record-area',
    title: 'Record Area',
    keywords: ['screen recording', 'record screen', 'video', 'region'],
  },
  {
    id: 'command:record-window',
    title: 'Record Window',
    keywords: ['screen recording', 'record screen', 'video', 'app'],
  },
  {
    id: 'command:record-screen',
    title: 'Record Screen',
    keywords: ['screen recording', 'video', 'whole screen', 'display'],
  },
  {
    id: 'command:pause-recording',
    title: 'Pause or Resume Recording',
    keywords: ['screen recording', 'pause', 'resume', 'continue'],
  },
  {
    id: 'command:stop-recording',
    title: 'Stop Recording',
    keywords: ['screen recording', 'stop', 'end', 'finish'],
  },
] as const;

export type RecordCommandId = (typeof RECORD_COMMANDS)[number]['id'];

/** What a launcher command does, or null for one that isn't a
 *  recording's. */
export function recordCommandOf(
  commandId: string,
): RecordTarget | 'pause' | 'stop' | null {
  switch (commandId) {
    case 'command:record-area':
      return 'area';
    case 'command:record-window':
      return 'window';
    case 'command:record-screen':
      return 'screen';
    case 'command:pause-recording':
      return 'pause';
    case 'command:stop-recording':
      return 'stop';
    default:
      return null;
  }
}

/** Whether a capture is a recording, which goes to What's Next? as it ends
 *  rather than to a card. */
export const isRecording = (capture: Pick<Capture, 'kind'>) =>
  capture.kind === 'recording';

/** What the person is told of a recording. Short, with no path or key. */
export const RECORD_WORDS = {
  allow: 'Allow Offlane in Screen Recording, then try again',
  allowMicrophone: 'Allow Offlane in Microphone, then try again',
  allowCamera: 'Allow Offlane in Camera, then try again',
  busy: 'A recording is under way already',
  none: 'No recording is under way',
  noRoom: 'The disk is too full to record',
  tooOld: 'Recording the screen needs macOS 15 or later',
  failed: 'The recording couldn’t be started',
  pauses: `A recording can be paused at most ${MAX_PARTS - 1} times`,
  keys: 'Shortcuts aren’t being noted. Allow Offlane in Accessibility to show them next time',
  ended: {
    asked: 'Recording Stopped',
    screen: 'What was being recorded went away. The recording so far is kept',
    disk: 'The disk is nearly full. The recording so far is kept',
    long: 'Recordings stop after three hours. This one is kept',
    stopping: 'Offlane stopped. The recording so far is kept',
    failed: 'The recording stopped unexpectedly. What was recorded is kept',
  } satisfies Record<RecordingEnd, string>,
  nothing: 'Nothing was recorded',
} as const;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
