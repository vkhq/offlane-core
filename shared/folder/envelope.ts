// SPDX-License-Identifier: GPL-3.0-or-later
// What every item's file in the support folder says about itself: its kind
// and id, the form it was written in, the oldest form a reader must know to
// use it, and when it changed. A locked file says the same at its start,
// readable without the password, with how it was sealed. Every file is read
// as untrusted: someone may have been given the folder, or changed it. No
// Electron, Node or React imports.
import { isItemId, isKind, type Kind } from './kinds';

/** One item's file, as it is kept. */
export interface Envelope<T> {
  kind: Kind;
  id: string;
  /** The form it was written in. */
  format: number;
  /** The oldest form a reader must know to use it. */
  needs: number;
  /** When it last changed (ms). */
  changed: number;
  value: T;
}

/** A readable item's file: the envelope, and any keys a later Offlane added
 *  beside it, which are kept. */
export type Fields = Record<string, unknown>;

/** The largest readable item file that is read. */
export const MAX_ITEM_BYTES = 4 * 1024 * 1024;

/** How deeply an item file's objects and arrays may be nested, counting the
 *  file's own object. Offlane's items are a few levels deep; a file nested
 *  far deeper could be read but not written again, as making its text runs
 *  out of stack. */
export const MAX_DEPTH = 64;

/** Whether a parsed value is nested no deeper than `MAX_DEPTH`. Walked
 *  without recursion, so that a deep file can't run out of stack here. */
export function withinDepth(root: unknown): boolean {
  const stack: [unknown, number][] = [[root, 1]];
  while (stack.length > 0) {
    const [value, depth] = stack.pop()!;
    if (typeof value !== 'object' || value === null) continue;
    if (depth > MAX_DEPTH) return false;
    for (const each of Object.values(value)) stack.push([each, depth + 1]);
  }
  return true;
}

/** The keys of an envelope this Offlane knows. */
const ENVELOPE_KEYS = new Set([
  'kind',
  'id',
  'format',
  'needs',
  'changed',
  'value',
]);

export const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A form's number: a whole number from 1. */
export const isForm = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;

const isTime = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** What reading an item's file comes to. */
export type EnvelopeRead =
  | { status: 'ok'; envelope: Envelope<Fields>; extra: Fields }
  /** Written for a later Offlane: left whole, counted, and not listed. */
  | { status: 'newer'; needs: number }
  /** Not a sound file, or not the item its place says it is. Left as it is,
   *  never taken for a deleted item. */
  | { status: 'bad' };

/**
 * An item's file read as untrusted. It must be the item its place in the
 * folder names, so that one file can't be put in another's place; `known`
 * is the newest form of its kind this Offlane knows. Keys beside the
 * envelope that this Offlane doesn't know are given back in `extra`, to be
 * written again as they were.
 */
export function readEnvelope(
  raw: unknown,
  expected: { kind: Kind; id: string },
  known: number,
): EnvelopeRead {
  if (!isFields(raw)) return { status: 'bad' };
  const { kind, id, format, needs, changed, value } = raw;
  if (!isKind(kind) || kind !== expected.kind) return { status: 'bad' };
  if (!isItemId(kind, id) || id !== expected.id) return { status: 'bad' };
  if (!isForm(format) || !isForm(needs) || needs > format) {
    return { status: 'bad' };
  }
  // A form this Offlane can't use is said so before the rest is looked at,
  // as a later form may have changed what the rest looks like.
  if (needs > known) return { status: 'newer', needs };
  if (!isTime(changed) || !isFields(value)) return { status: 'bad' };
  if (!withinDepth(raw)) return { status: 'bad' };
  return {
    status: 'ok',
    envelope: { kind, id, format, needs, changed, value },
    extra: Object.fromEntries(
      Object.entries(raw).filter(([key]) => !ENVELOPE_KEYS.has(key)),
    ),
  };
}

/** A readable item's file read from its text: one that is too big or isn't
 *  whole JSON, as a file cut short isn't, is not sound. */
export function readEnvelopeText(
  text: string,
  expected: { kind: Kind; id: string },
  known: number,
): EnvelopeRead {
  // Counted in UTF-16 units, each at least one byte, so a text over the
  // limit here is surely over it on the disk.
  if (text.length > MAX_ITEM_BYTES) return { status: 'bad' };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { status: 'bad' };
  }
  return readEnvelope(raw, expected, known);
}

/** An envelope as it is written, with the keys a later Offlane added kept
 *  after it. */
export function envelopeFields(
  envelope: Envelope<Fields>,
  extra: Fields = {},
): Fields {
  const kept = Object.fromEntries(
    Object.entries(extra).filter(([key]) => !ENVELOPE_KEYS.has(key)),
  );
  return {
    kind: envelope.kind,
    id: envelope.id,
    format: envelope.format,
    needs: envelope.needs,
    changed: envelope.changed,
    value: envelope.value,
    ...kept,
  };
}

// ---- A locked file's start

/** How a locked file starts, before the line that says what it is. */
const LOCKED_MAGIC = 'OFFLANE LOCKED\n';

/** The longest line a locked file's start may have. */
export const MAX_LOCKED_HEADER = 1024;

/** How a locked file was sealed, by number. 1 is AES-256-GCM with the
 *  folder's key, as backups are sealed. */
export const SEALS = [1] as const;

/** What a locked file says at its start, without the password. */
export interface LockedHeader {
  kind: Kind;
  id: string;
  format: number;
  needs: number;
  /** How the rest was sealed. */
  seal: number;
}

/**
 * A locked file's start: the bytes before the sealed part. Whoever seals
 * the rest uses these bytes as its additional data, so a file can't be
 * moved to another item's place, or said to be another form, without the
 * key.
 */
export function lockedHeader(header: LockedHeader): Uint8Array {
  const line = JSON.stringify({
    kind: header.kind,
    id: header.id,
    format: header.format,
    needs: header.needs,
    seal: header.seal,
  });
  return new TextEncoder().encode(`${LOCKED_MAGIC}${line}\n`);
}

/** What reading a locked file's start comes to. */
export type LockedRead =
  | {
      status: 'ok';
      header: LockedHeader;
      /** The bytes of the start, to be checked as the sealed part's
       *  additional data. */
      start: Uint8Array;
      /** The sealed part. */
      sealed: Uint8Array;
    }
  /** Written for a later Offlane, or sealed in a way this one doesn't
   *  know: left whole. */
  | { status: 'newer'; needs: number }
  | { status: 'bad' };

/**
 * A locked file's start read as untrusted, from its bytes. Like a readable
 * file, it must be the item its place names. Nothing past the start is
 * opened here.
 */
export function readLockedHeader(
  bytes: Uint8Array,
  expected: { kind: Kind; id: string },
  known: number,
): LockedRead {
  const magic = new TextEncoder().encode(LOCKED_MAGIC);
  if (bytes.length < magic.length) return { status: 'bad' };
  for (let i = 0; i < magic.length; i += 1) {
    if (bytes[i] !== magic[i]) return { status: 'bad' };
  }
  const limit = Math.min(bytes.length, magic.length + MAX_LOCKED_HEADER);
  let end = -1;
  for (let i = magic.length; i < limit; i += 1) {
    if (bytes[i] === 0x0a) {
      end = i;
      break;
    }
  }
  if (end < 0) return { status: 'bad' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        bytes.subarray(magic.length, end),
      ),
    );
  } catch {
    return { status: 'bad' };
  }
  if (!isFields(parsed)) return { status: 'bad' };
  const { kind, id, format, needs, seal } = parsed;
  if (!isKind(kind) || kind !== expected.kind) return { status: 'bad' };
  if (!isItemId(kind, id) || id !== expected.id) return { status: 'bad' };
  if (!isForm(format) || !isForm(needs) || needs > format) {
    return { status: 'bad' };
  }
  if (!isForm(seal)) return { status: 'bad' };
  if (needs > known) return { status: 'newer', needs };
  // A seal this Offlane doesn't know is a later Offlane's: what it holds
  // can't be told, so it is left whole as one would be.
  if (!(SEALS as readonly number[]).includes(seal)) {
    return { status: 'newer', needs };
  }
  const sealed = bytes.subarray(end + 1);
  if (sealed.length === 0) return { status: 'bad' };
  return {
    status: 'ok',
    header: { kind, id, format, needs, seal },
    start: bytes.subarray(0, end + 1),
    sealed,
  };
}
