// SPDX-License-Identifier: GPL-3.0-or-later
// Speak to Type's rules: which key it listens for and how that key becomes
// a rule for the input monitor, how holding and tapping it start and stop
// listening, how the sound heard is kept, how loud it is shown, and what
// its HUD and Settings say. The launcher's service
// (src/launcher/features/speakToType.ts) carries these out; the Mac helper
// only hears the microphone.
//
// Held, the key listens until it comes up. Tapped (let go within
// SPEAK_TAP_MS), it listens until it is pressed again. ⎋ cancels either.
//
// No Electron, Node or React imports, so the core, the app's pages and the
// unit tests all load it.
import { CAPTURE_CHUNK_MAX, CAPTURE_RATE } from '../helper/protocol';
import type { MicrophoneAccess } from '../helper/protocol';
import type { Modifier } from '../input/rules';
import { formatAccelerator, isValidAccelerator } from './hotkey';
import type { OverlayView } from './overlay';

// ---- The key

/** ⌥Space, unless the launcher opens with it. */
export const SPEAK_KEY_DEFAULT = 'Alt+Space';
/** What it listens for instead while ⌥Space opens the launcher. */
export const SPEAK_KEY_FALLBACK = 'Alt+Shift+Space';

/** Each key an accelerator may end in, by macOS's virtual key code, which
 *  names a place on the keyboard whatever its layout. F21 to F24 have none
 *  on a Mac, so can't be chosen. */
const KEY_CODES: Record<string, number> = {
  A: 0,
  S: 1,
  D: 2,
  F: 3,
  H: 4,
  G: 5,
  Z: 6,
  X: 7,
  C: 8,
  V: 9,
  B: 11,
  Q: 12,
  W: 13,
  E: 14,
  R: 15,
  Y: 16,
  T: 17,
  '1': 18,
  '2': 19,
  '3': 20,
  '4': 21,
  '6': 22,
  '5': 23,
  '=': 24,
  '9': 25,
  '7': 26,
  '-': 27,
  '8': 28,
  '0': 29,
  ']': 30,
  O: 31,
  U: 32,
  '[': 33,
  I: 34,
  P: 35,
  Return: 36,
  L: 37,
  J: 38,
  "'": 39,
  K: 40,
  ';': 41,
  '\\': 42,
  ',': 43,
  '/': 44,
  N: 45,
  M: 46,
  '.': 47,
  Tab: 48,
  Space: 49,
  '`': 50,
  Backspace: 51,
  F17: 64,
  F18: 79,
  F19: 80,
  F20: 90,
  F5: 96,
  F6: 97,
  F7: 98,
  F3: 99,
  F8: 100,
  F9: 101,
  F11: 103,
  F13: 105,
  F16: 106,
  F14: 107,
  F10: 109,
  F12: 111,
  F15: 113,
  Home: 115,
  PageUp: 116,
  Delete: 117,
  F4: 118,
  End: 119,
  F2: 120,
  PageDown: 121,
  F1: 122,
  Left: 123,
  Right: 124,
  Down: 125,
  Up: 126,
};

/** ⎋, which cancels while it listens. */
export const ESCAPE_KEY_CODE = 53;

const MODIFIER_NAMES: Record<string, Modifier> = {
  Command: 'cmd',
  Control: 'ctrl',
  Alt: 'opt',
  Shift: 'shift',
};

/** A key as the input monitor matches it. */
export interface SpeakStroke {
  key: number;
  mods: Modifier[];
}

/** The key and modifiers an accelerator names, or null for one that can't
 *  be Speak to Type's key: not a hotkey the launcher would take, or a key
 *  a Mac doesn't have. */
export function speakStrokeOf(accelerator: unknown): SpeakStroke | null {
  if (!isValidAccelerator(accelerator)) return null;
  const parts = accelerator.split('+');
  const key = KEY_CODES[parts.pop() ?? ''];
  if (key === undefined) return null;
  return { key, mods: parts.map((part) => MODIFIER_NAMES[part]) };
}

/** Whether a key can be chosen for Speak to Type. */
export const isSpeakKey = (value: unknown): value is string =>
  speakStrokeOf(value) !== null;

/** The key it listens for: the one chosen, or else ⌥Space, unless the
 *  launcher opens with that, as it does until the person picks another. */
export function speakKeyOf(
  chosen: string | null,
  launcherHotkey: string,
): string {
  if (chosen !== null) return chosen;
  return launcherHotkey === SPEAK_KEY_DEFAULT
    ? SPEAK_KEY_FALLBACK
    : SPEAK_KEY_DEFAULT;
}

/** Whether `value` can be a microphone's uid, as Core Audio keeps it. */
export function isMicrophoneUid(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 512 &&
    // oxlint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f]/.test(value)
  );
}

// ---- Holding and tapping

/** A press let go within this is a tap: it listens until the next press. */
export const SPEAK_TAP_MS = 300;
/** Less heard than this is taken as a slip, and nothing is done with it. */
export const SPEAK_LEAST_MS = 300;
/** The longest it listens at once. */
export const SPEAK_MOST_MS = 5 * 60_000;

/**
 * Where listening is: `idle`; `held`, listening while the key is down;
 * `latched`, listening after a tap, until the key goes down again; or
 * `closing`, done, waiting for the key that ended it to come up.
 */
export type SpeakMachine =
  | { phase: 'idle' }
  | { phase: 'held'; downAt: number }
  | { phase: 'latched' }
  | { phase: 'closing' };

export type SpeakEvent =
  | { type: 'down'; at: number }
  | { type: 'up'; at: number }
  /** ⎋, Secure Input, the microphone failing or the person turning it
   *  off: what was heard is thrown away. */
  | { type: 'cancel' }
  /** It has listened as long as it may. */
  | { type: 'full' };

/** What to do as the machine moves. */
export type SpeakAction = 'none' | 'start' | 'finish' | 'cancel';

export const SPEAK_IDLE: SpeakMachine = { phase: 'idle' };

/** Whether it is listening. */
export const isListening = (machine: SpeakMachine): boolean =>
  machine.phase === 'held' || machine.phase === 'latched';

/** Where an event leaves the machine, and what is to be done. */
export function speakStep(
  machine: SpeakMachine,
  event: SpeakEvent,
): { machine: SpeakMachine; action: SpeakAction } {
  const stay = { machine, action: 'none' as const };
  switch (event.type) {
    case 'down':
      if (machine.phase === 'latched') {
        return { machine: { phase: 'closing' }, action: 'finish' };
      }
      // A new press while closing means the key's last coming up was
      // missed (the monitor stopped between, say): it starts afresh.
      if (machine.phase === 'idle' || machine.phase === 'closing') {
        return {
          machine: { phase: 'held', downAt: event.at },
          action: 'start',
        };
      }
      return stay;
    case 'up':
      if (machine.phase === 'held') {
        // A clock that went back counts as a tap, never as a hold.
        const held = event.at - machine.downAt;
        return held >= 0 && held >= SPEAK_TAP_MS
          ? { machine: SPEAK_IDLE, action: 'finish' }
          : { machine: { phase: 'latched' }, action: 'none' };
      }
      if (machine.phase === 'closing') {
        return { machine: SPEAK_IDLE, action: 'none' };
      }
      return stay;
    case 'cancel':
      return isListening(machine)
        ? {
            // Held, its coming up is still to come, and does nothing.
            machine:
              machine.phase === 'held' ? { phase: 'closing' } : SPEAK_IDLE,
            action: 'cancel',
          }
        : stay;
    case 'full':
      if (machine.phase === 'held') {
        return { machine: { phase: 'closing' }, action: 'finish' };
      }
      if (machine.phase === 'latched') {
        return { machine: SPEAK_IDLE, action: 'finish' };
      }
      return stay;
  }
}

// ---- What is heard

/** The most samples kept for one go. */
export const SPEAK_MOST_SAMPLES = (SPEAK_MOST_MS / 1000) * CAPTURE_RATE;
/** The most lines that may be missing between two, filled with silence;
 *  more than that is a capture gone wrong. */
export const SPEAK_MOST_MISSING = 20;

export type KeptChunk = 'kept' | 'full' | 'refused';

/**
 * The sound heard in one go, chunk by chunk, as the helper sends it: in
 * order, with any line missing between two filled with silence so times
 * stay right, and no more than SPEAK_MOST_SAMPLES.
 */
export class CaptureBuffer {
  private chunks: Int16Array[] = [];
  private length = 0;
  private next = 0;
  private last: Int16Array | null = null;
  /** How many lines were missing, filled with silence. */
  missing = 0;

  /** `kept` is told of each run of samples as it is kept, silence filled
   *  in included, so what writes the words hears what this holds. */
  constructor(
    private readonly most = SPEAK_MOST_SAMPLES,
    private readonly kept?: (samples: Int16Array) => void,
  ) {}

  get samples(): number {
    return this.length;
  }

  get ms(): number {
    return (this.length / CAPTURE_RATE) * 1000;
  }

  get full(): boolean {
    return this.length >= this.most;
  }

  /** The chunk heard last, for the level. */
  latest(): Int16Array | null {
    return this.last;
  }

  /** Keeps a chunk, the `seq`th line of the capture: refused if it comes
   *  again or out of order, is empty or too long, or too many are missing
   *  before it. */
  push(seq: number, samples: Int16Array): KeptChunk {
    if (!Number.isSafeInteger(seq) || seq < this.next) return 'refused';
    if (samples.length === 0 || samples.length > CAPTURE_CHUNK_MAX) {
      return 'refused';
    }
    const gap = seq - this.next;
    if (gap > SPEAK_MOST_MISSING) return 'refused';
    this.next = seq + 1;
    if (this.full) return 'full';
    if (gap > 0) {
      this.missing += gap;
      this.add(new Int16Array(gap * samples.length));
    }
    this.add(samples);
    this.last = samples;
    return this.full ? 'full' : 'kept';
  }

  private add(samples: Int16Array): void {
    const room = this.most - this.length;
    if (room <= 0) return;
    const kept = samples.length > room ? samples.subarray(0, room) : samples;
    this.chunks.push(kept);
    this.length += kept.length;
    this.kept?.(kept);
  }

  /** Everything heard, as one run of samples. */
  take(): Int16Array {
    const all = new Int16Array(this.length);
    let at = 0;
    for (const chunk of this.chunks) {
      all.set(chunk, at);
      at += chunk.length;
    }
    return all;
  }
}

/** The quietest level shown; anything below is silence. */
export const LEVEL_FLOOR_DB = -60;
/** How fast the level falls, in hundredths of the meter a second; it
 *  rises at once. */
export const LEVEL_FALL_PER_SECOND = 150;

/** How loud a chunk is, in decibels below full scale (its RMS); the floor
 *  for silence. */
export function chunkDb(samples: Int16Array): number {
  if (samples.length === 0) return LEVEL_FLOOR_DB;
  let sum = 0;
  for (const sample of samples) sum += sample * sample;
  const rms = Math.sqrt(sum / samples.length) / 32768;
  if (rms <= 0) return LEVEL_FLOOR_DB;
  return Math.max(LEVEL_FLOOR_DB, Math.min(0, 20 * Math.log10(rms)));
}

/** A level in decibels on the meter, from 0 to 100. */
export function meterOfDb(db: number): number {
  if (!Number.isFinite(db)) return 0;
  const share = (db - LEVEL_FLOOR_DB) / -LEVEL_FLOOR_DB;
  return Math.round(Math.min(1, Math.max(0, share)) * 100);
}

/** The meter `ms` after it showed `shown`, now that `heard` is heard: up
 *  at once, down slowly, so a word doesn't flicker it. */
export function meterStep(shown: number, heard: number, ms: number): number {
  if (heard >= shown) return heard;
  const fall = (Math.max(0, ms) / 1000) * LEVEL_FALL_PER_SECOND;
  return Math.max(heard, Math.round(shown - fall));
}

/** What one go heard, for what types it. */
export interface SpeakCapture {
  /** 16 kHz mono samples. */
  samples: Int16Array;
  rate: typeof CAPTURE_RATE;
  ms: number;
  /** The bundle id of the app in front as the key went down. */
  app: string;
  /** The uid of the microphone heard, if it said. */
  device: string | null;
  /** When the key went down, in milliseconds since 1970. */
  at: number;
}

// ---- What the person sees

/** The HUD's id: there is only ever one. */
export const SPEAK_HUD_ID = 'speak-to-type';
/** How long a note that it couldn't listen stays. */
export const SPEAK_NOTE_MS = 3000;

/** The HUD while it listens, with how loud it is (0 to 100). */
export function listeningHud(
  phase: 'held' | 'latched',
  key: string,
  level: number,
): OverlayView {
  const shown = formatAccelerator(key);
  return {
    type: 'overlay',
    id: SPEAK_HUD_ID,
    place: { at: 'bottom' },
    content: {
      kind: 'hud',
      title: 'Listening',
      detail:
        phase === 'held'
          ? `Let go of ${shown} to finish, or press ⎋ to cancel`
          : `Press ${shown} to finish, or ⎋ to cancel`,
      tone: 'plain',
      progress: Math.min(100, Math.max(0, level)),
    },
    clickThrough: true,
  };
}

/** Why it didn't listen, or stopped. */
export type SpeakRefusal =
  | 'secure-input'
  | 'microphone-not-allowed'
  | 'not-available'
  | 'microphone-failed'
  | 'microphone-stopped'
  | 'no-engine';

const REFUSALS: Record<SpeakRefusal, { title: string; detail: string }> = {
  'secure-input': {
    title: 'Not While a Password Is Typed',
    detail: 'Speak to Type stays off in password fields.',
  },
  'microphone-not-allowed': {
    title: 'Microphone Not Allowed',
    detail:
      'Allow Offlane in System Settings › Privacy & Security › Microphone.',
  },
  'not-available': {
    title: 'Speak to Type Isn’t Available',
    detail: 'This Mac can’t hear the microphone for Offlane.',
  },
  'microphone-failed': {
    title: 'The Microphone Didn’t Start',
    detail: 'Check it’s connected, then try again.',
  },
  'microphone-stopped': {
    title: 'The Microphone Stopped',
    detail: 'What was said wasn’t kept.',
  },
  'no-engine': {
    title: 'No Speech Engine',
    detail: 'Download Whisper in Settings › Engines.',
  },
};

/** A note, for a moment, that it couldn't listen or stopped. */
export function refusalHud(why: SpeakRefusal): OverlayView {
  return {
    type: 'overlay',
    id: SPEAK_HUD_ID,
    place: { at: 'bottom' },
    content: { kind: 'hud', ...REFUSALS[why], tone: 'warning' },
    clickThrough: true,
    ms: SPEAK_NOTE_MS,
  };
}

/** What Speak to Type needs that macOS doesn't allow yet. */
export type SpeakNeed = 'input-monitoring' | 'accessibility' | 'microphone';

/** What Settings shows of Speak to Type. */
export interface SpeakToTypeStatus {
  /** Whether this Mac has what it needs: the input monitor and the
   *  helper's microphone. */
  available: boolean;
  /** The key it listens for, as accelerator text and as shown. */
  key: string;
  keyLabel: string;
  /** What macOS hasn't allowed yet, each with its own pane to open. */
  missing: SpeakNeed[];
  /** The engine that writes what is heard ("macOS", "Whisper Base"); null
   *  while none can, and nothing is listened for. */
  engine: string | null;
  /** Why the key can't be listened for, in words. */
  problem?: string;
}

export interface SpeakFacts {
  tap: boolean;
  helper: boolean;
  access: { listen: boolean; post: boolean };
  /** Null until it is known. */
  microphone: MicrophoneAccess | null;
  key: string;
  launcherHotkey: string;
  /** The input monitor refused the key: another feature has it. */
  taken: boolean;
  /** The engine that would write what is heard; null for none. */
  engine: string | null;
}

/** Settings' line for Speak to Type, from what is known now. */
export function speakStatus(facts: SpeakFacts): SpeakToTypeStatus {
  const keyLabel = formatAccelerator(facts.key);
  const missing: SpeakNeed[] = [];
  // Where there is no tap, no permission would make it work: none is
  // named, and it isn't available.
  if (facts.tap && !facts.access.listen) missing.push('input-monitoring');
  // The key is kept from the app it is pressed in, which needs this too.
  if (facts.tap && !facts.access.post) missing.push('accessibility');
  if (
    facts.helper &&
    facts.microphone !== null &&
    facts.microphone !== 'allowed'
  ) {
    missing.push('microphone');
  }
  const problem =
    facts.key === facts.launcherHotkey
      ? `${keyLabel} opens the launcher. Choose another key.`
      : facts.taken
        ? `${keyLabel} is used by another feature. Choose another key.`
        : undefined;
  return {
    available: facts.tap && facts.helper,
    key: facts.key,
    keyLabel,
    missing,
    engine: facts.engine,
    ...(problem !== undefined && { problem }),
  };
}
