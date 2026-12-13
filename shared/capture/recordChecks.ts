// SPDX-License-Identifier: GPL-3.0-or-later
// Checks of what goes to the Mac helper for a recording and of what it
// sends back, as ./checks.ts does for pictures: each returns a fresh copy
// holding only what the protocol names, or null. A line that fails its
// check ends the recording; what was written so far is still kept.
//
// Pure: no Electron, Node or React here.
import type {
  HelperRequests,
  HelperResults,
  RecordLine,
  RecordMessage,
  RecordRequest,
} from '../helper/protocol';
import { checkShot, leftOut } from './checks';
import { notesName } from './notes';
import { MAX_PARTS, partOf } from './recording';
import { appNameOf, MAX_SCALE } from './types';

type Json = Record<string, unknown>;

/** Keys exactly `names`, no more and no fewer. */
const only = (raw: Json, names: readonly string[]) => {
  const keys = Object.keys(raw);
  return keys.length === names.length && names.every((name) => name in raw);
};

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The longest a recording's parts last together, in seconds, believed:
 *  past its own limit, with room. */
const MAX_SECONDS = 4 * 60 * 60;

/** What a recording is sent: what to record, where its parts go (a stem
 *  the helper adds a number and ".mov" to, in the capture folder by its
 *  id), what to leave out, what sound to take, where to note the pointer,
 *  clicks and shortcuts (the recording's own notes, beside its parts) and
 *  whether to note keys at all. */
export function checkRecordRequest(
  raw: Json,
  checkPath: (value: unknown) => string | null,
): RecordRequest | null {
  const names = [
    'target',
    'parts',
    'leaveOut',
    'systemAudio',
    'microphone',
    'camera',
    'notes',
    'keys',
  ];
  if (!only(raw, names)) return null;
  const target = checkShot(raw.target);
  const parts = checkPath(raw.parts);
  const ids = leftOut(raw.leaveOut);
  if (!target || !parts || !ids) return null;
  // The stem is a recording's own: its first part's name must be one.
  const folder = parts.slice(0, parts.lastIndexOf('/') + 1);
  const first = partOf(`${parts.slice(folder.length)}1.mov`);
  if (!first) return null;
  // The notes are the same recording's, beside its parts.
  if (raw.notes !== `${folder}${notesName(first.id)}`) return null;
  const { systemAudio, microphone, camera, keys } = raw;
  if (
    typeof systemAudio !== 'boolean' ||
    typeof microphone !== 'boolean' ||
    typeof camera !== 'boolean' ||
    typeof keys !== 'boolean'
  ) {
    return null;
  }
  return {
    target,
    parts,
    leaveOut: ids,
    systemAudio,
    microphone,
    camera,
    notes: raw.notes,
    keys,
  };
}

/** What a recording may be told after its request. */
export function checkRecordMessage(raw: unknown): RecordMessage | null {
  if (!isObject(raw) || !only(raw, ['do'])) return null;
  return raw.do === 'pause' || raw.do === 'resume' ? { do: raw.do } : null;
}

const isSide = (value: unknown): value is number =>
  Number.isSafeInteger(value) &&
  (value as number) >= 1 &&
  (value as number) <= 32_768 * MAX_SCALE;

/** A line a recording writes, or null. */
export function recordLine(raw: Json): RecordLine | null {
  switch (raw.type) {
    case 'recording': {
      const names = ['type', 'width', 'height', 'scale', 'app'];
      // A helper from before shortcuts were noted doesn't say.
      if (!only(raw, 'keys' in raw ? [...names, 'keys'] : names)) return null;
      const { width, height, scale, app, keys } = raw;
      if (
        keys !== undefined &&
        keys !== 'on' &&
        keys !== 'off' &&
        keys !== 'refused'
      ) {
        return null;
      }
      if (!isSide(width) || !isSide(height)) return null;
      if (typeof scale !== 'number' || !(scale >= 1) || scale > MAX_SCALE) {
        return null;
      }
      if (app !== null && typeof app !== 'string') return null;
      return {
        type: 'recording',
        width,
        height,
        scale,
        app: appNameOf(app) ?? null,
        ...(keys !== undefined && { keys }),
      };
    }
    case 'paused':
    case 'resumed':
      return only(raw, ['type']) ? { type: raw.type } : null;
    case 'stopped': {
      if (!only(raw, ['type', 'why', 'parts', 'seconds'])) return null;
      const { why, parts, seconds } = raw;
      if (
        why !== 'asked' &&
        why !== 'screen' &&
        why !== 'disk' &&
        why !== 'failed'
      ) {
        return null;
      }
      if (
        !Number.isSafeInteger(parts) ||
        (parts as number) < 0 ||
        (parts as number) > MAX_PARTS
      ) {
        return null;
      }
      if (
        typeof seconds !== 'number' ||
        !(seconds >= 0) ||
        seconds > MAX_SECONDS
      ) {
        return null;
      }
      return { type: 'stopped', why, parts: parts as number, seconds };
    }
    default:
      return null;
  }
}

/** Parts to join: two or more of one recording's, in the capture folder,
 *  joined into that recording's own file beside them. */
export function checkJoinRequest(
  raw: Json,
  checkPath: (value: unknown) => string | null,
): HelperRequests['join-recording'] | null {
  if (!only(raw, ['parts', 'out'])) return null;
  const out = checkPath(raw.out);
  if (!out || !Array.isArray(raw.parts)) return null;
  if (raw.parts.length < 2 || raw.parts.length > MAX_PARTS) return null;
  const folder = out.slice(0, out.lastIndexOf('/') + 1);
  const name = out.slice(folder.length);
  const parts: string[] = [];
  for (const item of raw.parts) {
    const part = checkPath(item);
    if (!part || !part.startsWith(folder)) return null;
    const found = partOf(part.slice(folder.length));
    if (!found || name !== `${found.id}.mov`) return null;
    parts.push(part);
  }
  if (new Set(parts).size !== parts.length) return null;
  return { parts, out };
}

export function checkJoined(raw: Json): HelperResults['join-recording'] | null {
  if (!only(raw, ['seconds'])) return null;
  const { seconds } = raw;
  return typeof seconds === 'number' && seconds >= 0 && seconds <= MAX_SECONDS
    ? { seconds }
    : null;
}
