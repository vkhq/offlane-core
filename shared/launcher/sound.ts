// SPDX-License-Identifier: GPL-3.0-or-later
// Sound: Next Output, the speakers' volume once headphones go, and Mute All
// Microphones. Only the rules are here: what is kept, which output comes
// next, what muting and unmuting change so that every device ends exactly
// as it was, when headphones have gone, and what the overlays say. The Mac
// helper lists the devices and makes the changes. No Electron, Node or
// React imports, so every face and the unit tests load it.
import type { AudioChange, AudioDevice, AudioState } from '../helper/protocol';
import type { OverlayView } from './overlay';

export const NEXT_OUTPUT_COMMAND = {
  id: 'command:next-output',
  title: 'Next Output',
  keywords: ['sound', 'audio', 'speakers', 'headphones', 'switch', 'cycle'],
} as const;

export const SOUND_OUTPUTS_COMMAND = {
  id: 'command:sound-outputs',
  title: 'Sound Outputs',
  keywords: ['next output', 'cycle', 'headphones', 'speakers', 'volume'],
} as const;

export const MUTE_MICS_COMMAND = {
  id: 'command:mute-microphones',
  title: 'Mute All Microphones',
  keywords: ['mic', 'microphone', 'input', 'silence', 'kill switch', 'privacy'],
} as const;

export const UNMUTE_MICS_COMMAND = {
  id: 'command:unmute-microphones',
  title: 'Unmute All Microphones',
  keywords: ['mic', 'microphone', 'input', 'turn on'],
} as const;

/** An output chosen for Next Output, by its uid, with its name for when
 *  it isn't connected. */
export interface KeptOutput {
  uid: string;
  name: string;
}

/** How an input was before it was muted, to put it back so: by its mute,
 *  or by its volume where it has no mute. */
export type SavedInput =
  | { uid: string; name: string; how: 'mute'; muted: boolean }
  | { uid: string; name: string; how: 'volume'; volume: number };

/** The speakers' volume once headphones go, in percent. */
export const SPEAKER_VOLUMES = [0, 10, 25, 50] as const;

export type SpeakerVolume = (typeof SPEAKER_VOLUMES)[number];

/** Each, as the form names it. */
export const SPEAKER_VOLUME_TITLES: Record<SpeakerVolume, string> = {
  0: 'Mute',
  10: '10%',
  25: '25%',
  50: '50%',
};

export interface SoundKept {
  /** The outputs Next Output goes through, in order; with none, every
   *  output connected. */
  cycle: KeptOutput[];
  /** The speakers' volume once headphones go; null leaves it as it is. */
  speakerVolume: SpeakerVolume | null;
  /** Whether every microphone is to be muted. */
  micsMuted: boolean;
  /** How each input muted was before. While unmuted, those not put back
   *  yet, as they weren't connected: each is put back once it is. */
  saved: SavedInput[];
}

export const SOUND_OFF: SoundKept = {
  cycle: [],
  speakerVolume: null,
  micsMuted: false,
  saved: [],
};

/** The most outputs chosen, and inputs kept; more than any Mac has. */
const MOST = 64;
const MAX_UID = 512;
const MAX_NAME = 256;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

const isVolume = (value: unknown): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1;

function readOutput(value: unknown): KeptOutput | null {
  if (!isRecord(value)) return null;
  const { uid, name } = value;
  return isText(uid, MAX_UID) && isText(name, MAX_NAME) ? { uid, name } : null;
}

function readSaved(value: unknown): SavedInput | null {
  if (!isRecord(value)) return null;
  const { uid, name, how, muted, volume } = value;
  if (!isText(uid, MAX_UID) || !isText(name, MAX_NAME)) return null;
  if (how === 'mute' && typeof muted === 'boolean') {
    return { uid, name, how, muted };
  }
  if (how === 'volume' && isVolume(volume)) return { uid, name, how, volume };
  return null;
}

/** A list read one by one, each uid once, cut at the most kept. */
function readList<T extends { uid: string }>(
  value: unknown,
  read: (one: unknown) => T | null,
): T[] {
  if (!Array.isArray(value)) return [];
  const list: T[] = [];
  for (const one of value) {
    const item = read(one);
    if (!item || list.some(({ uid }) => uid === item.uid)) continue;
    list.push(item);
    if (list.length === MOST) break;
  }
  return list;
}

/** What the launcher's file has, made safe to use. Unknown is off. */
export function readSound(value: unknown): SoundKept {
  if (!isRecord(value)) return { ...SOUND_OFF, cycle: [], saved: [] };
  const { cycle, speakerVolume, micsMuted, saved } = value;
  return {
    cycle: readList(cycle, readOutput),
    speakerVolume: (SPEAKER_VOLUMES as readonly unknown[]).includes(
      speakerVolume,
    )
      ? (speakerVolume as SpeakerVolume)
      : null,
    micsMuted: micsMuted === true,
    saved: readList(saved, readSaved),
  };
}

/** The outputs connected, as the helper listed them. */
export const outputsOf = (state: AudioState): AudioDevice[] =>
  state.devices.filter((device) => device.output !== null);

/** The microphones connected. */
export const inputsOf = (state: AudioState): AudioDevice[] =>
  state.devices.filter((device) => device.input !== null);

/**
 * The output Next Output goes to: the one after the default among those
 * chosen that are connected, in the order chosen, and the first of them
 * when the default isn't one. With none chosen, every output connected, by
 * name. Null when none is connected. With only one, that one, even if it
 * is the default already.
 */
export function nextOutput(
  cycle: readonly KeptOutput[],
  state: AudioState,
): AudioDevice | null {
  const outputs = outputsOf(state);
  const candidates =
    cycle.length > 0
      ? cycle
          .map(({ uid }) => outputs.find((device) => device.uid === uid))
          .filter((device): device is AudioDevice => device !== undefined)
      : [...outputs].sort((a, b) => a.name.localeCompare(b.name));
  if (candidates.length === 0) return null;
  const at = candidates.findIndex(({ uid }) => uid === state.output);
  return candidates[(at + 1) % candidates.length];
}

/** A volume as macOS's slider leaves it: anything this small is none. */
const SILENT = 0.001;

/** What muting every microphone comes to. */
export interface Muting {
  changes: AudioChange[];
  /** How each input muted was before, those kept already first. */
  saved: SavedInput[];
  /** The names of those that can be neither muted nor turned down. */
  cannot: string[];
}

/**
 * Mutes every microphone connected: by its mute where it has one, else by
 * its volume. One muted already is kept as it was first found, so that
 * muting again, or a device unmuted behind Offlane's back and muted again,
 * never takes the muted state for the one to put back. Only what isn't
 * muted now is changed.
 */
export function muteAll(
  state: AudioState,
  saved: readonly SavedInput[],
): Muting {
  const changes: AudioChange[] = [];
  const kept = [...saved];
  const cannot: string[] = [];
  for (const device of inputsOf(state)) {
    const input = device.input!;
    let how = kept.find(({ uid }) => uid === device.uid);
    if (!how) {
      if (input.muted !== null) {
        how = {
          uid: device.uid,
          name: device.name,
          how: 'mute',
          muted: input.muted,
        };
      } else if (input.volume !== null) {
        how = {
          uid: device.uid,
          name: device.name,
          how: 'volume',
          volume: input.volume,
        };
      } else {
        cannot.push(device.name);
        continue;
      }
      kept.push(how);
    }
    if (how.how === 'mute') {
      if (input.muted === null) cannot.push(device.name);
      else if (!input.muted) {
        changes.push({ uid: device.uid, side: 'input', muted: true });
      }
    } else if (input.volume === null) cannot.push(device.name);
    else if (input.volume > SILENT) {
      changes.push({ uid: device.uid, side: 'input', volume: 0 });
    }
  }
  return { changes, saved: kept, cannot };
}

/** What unmuting comes to. */
export interface Unmuting {
  changes: AudioChange[];
  /** Those not connected now, put back once they are. */
  left: SavedInput[];
}

/** Puts every microphone muted back as it was: its mute, or its volume.
 *  Those not connected now are left to be put back later. */
export function unmuteAll(
  state: AudioState,
  saved: readonly SavedInput[],
): Unmuting {
  const changes: AudioChange[] = [];
  const left: SavedInput[] = [];
  const inputs = inputsOf(state);
  for (const how of saved) {
    const device = inputs.find(({ uid }) => uid === how.uid);
    if (!device) {
      left.push(how);
      continue;
    }
    changes.push(
      how.how === 'mute'
        ? { uid: how.uid, side: 'input', muted: how.muted }
        : { uid: how.uid, side: 'input', volume: how.volume },
    );
  }
  return { changes, left };
}

/** The output sound went to, as last seen: which, and whether it was
 *  headphones then. */
export interface LastOutput {
  uid: string;
  headphones: boolean;
}

/** What a change of devices means for the speakers. */
export interface AfterHeadphones {
  /** The output sound goes to now; while there is none to tell by, the
   *  one before, as a moment without one changes nothing. */
  last: LastOutput | null;
  /** The output to set to the volume chosen, once headphones have gone. */
  speakers: AudioDevice | null;
}

/**
 * Whether headphones have just gone: sound went to them, it goes now to an
 * output that isn't headphones, and those headphones went with it, either
 * disconnected or, in the Mac's own socket, unplugged (the same device, no
 * longer headphones). Moving sound away from headphones still connected,
 * as Next Output does, is the person's choice and changes nothing. Not
 * knowing where it went before (`was` null, as when the watch has just
 * started) is never taken for it.
 */
export function afterHeadphones(
  was: LastOutput | null,
  state: AudioState,
): AfterHeadphones {
  const outputs = outputsOf(state);
  const now = outputs.find(({ uid }) => uid === state.output);
  if (!now) return { last: was, speakers: null };
  const last = { uid: now.uid, headphones: now.headphones };
  if (!was?.headphones || now.headphones) return { last, speakers: null };
  const before = outputs.find(({ uid }) => uid === was.uid);
  const gone = !before || !before.headphones;
  return { last, speakers: gone ? now : null };
}

/** The change that sets the speakers to `percent`. */
export const speakerChange = (
  device: AudioDevice,
  percent: SpeakerVolume,
): AudioChange => ({ uid: device.uid, side: 'output', volume: percent / 100 });

/** The overlays' ids: one for the output, one for the microphones. */
export const OUTPUT_OVERLAY_ID = 'sound-output';
export const MICS_OVERLAY_ID = 'sound-microphones';
/** How long each shows. */
export const SOUND_OVERLAY_MS = 1500;

/** The note that sound goes to `name` now. */
export function outputOverlay(name: string): OverlayView {
  return {
    type: 'overlay',
    id: OUTPUT_OVERLAY_ID,
    place: { at: 'bottom' },
    content: { kind: 'hud', title: name, detail: 'Sound Output' },
    clickThrough: true,
    ms: SOUND_OVERLAY_MS,
  };
}

/** The note that the microphones are muted, or on again. Any that can't
 *  be muted is named, as the person may be relying on it. */
export function micsOverlay(
  muted: boolean,
  cannot: readonly string[] = [],
): OverlayView {
  const detail = !muted
    ? 'Each is as it was before'
    : cannot.length === 0
      ? 'Any connected later is muted too'
      : cannot.length === 1
        ? `${cannot[0]} can’t be muted`
        : `${cannot.length} microphones can’t be muted`;
  return {
    type: 'overlay',
    id: MICS_OVERLAY_ID,
    place: { at: 'bottom' },
    content: {
      kind: 'hud',
      title: muted ? 'Microphones Muted' : 'Microphones On',
      detail,
      tone: muted && cannot.length === 0 ? 'done' : muted ? 'warning' : 'plain',
    },
    clickThrough: true,
    ms: SOUND_OVERLAY_MS,
  };
}
