// SPDX-License-Identifier: GPL-3.0-or-later
// How one item's form grows without breaking. Each kind has a chain of small
// steps, form 1 to 2 to 3, never deleted, and a file is brought up to date
// in memory as it is read: nothing is converted at the first start after an
// update, and forms can be mixed in one folder. When an item is written
// again, only what this Offlane changed is changed: fields and choices a
// later Offlane added are kept as they were. No Electron, Node or React
// imports.
import {
  type Envelope,
  envelopeFields,
  type Fields,
  isFields,
  readEnvelope,
} from './envelope';
import type { Kind } from './kinds';

/** One step of a kind's chain: a value in one form, made into the next. It
 *  may only add, as a field is never renamed, removed or given a new
 *  meaning; whatever it leaves out is kept from before. */
export type FormStep = (value: Readonly<Fields>) => Fields;

/** A kind's forms, as this Offlane knows them. */
export interface FormChain {
  kind: Kind;
  /** The form this Offlane writes. */
  current: number;
  /** The oldest form a reader must know to use what this Offlane writes. */
  needs: number;
  /** `steps[n]` makes a value in form n into form n + 1, for every n from 1
   *  up to `current - 1`. */
  steps: Readonly<Record<number, FormStep>>;
}

/** Every kind is still in its first form, so no chain has a step yet. */
const FIRST = { current: 1, needs: 1, steps: {} } as const;

/** Each kind's chain, as this Offlane knows it. A step added here is never
 *  deleted, and a new kind can't be added without its own chain. */
export const CHAINS: Readonly<Record<Kind, FormChain>> = {
  quicklink: { kind: 'quicklink', ...FIRST },
  scheme: { kind: 'scheme', ...FIRST },
  layout: { kind: 'layout', ...FIRST },
  session: { kind: 'session', ...FIRST },
  choice: { kind: 'choice', ...FIRST },
  snippet: { kind: 'snippet', ...FIRST },
  recipe: { kind: 'recipe', ...FIRST },
  rule: { kind: 'rule', ...FIRST },
  pad: { kind: 'pad', ...FIRST },
  padPicture: { kind: 'padPicture', ...FIRST },
  signature: { kind: 'signature', ...FIRST },
  history: { kind: 'history', ...FIRST },
};

/** Whether a chain is whole: a step for each form below its own, and needs
 *  that it meets itself. A test checks every kind's. */
export function chainProblem(chain: Omit<FormChain, 'kind'>): string | null {
  if (!Number.isSafeInteger(chain.current) || chain.current < 1) {
    return 'The form must be a whole number from 1';
  }
  if (!Number.isSafeInteger(chain.needs) || chain.needs < 1) {
    return 'What it needs must be a whole number from 1';
  }
  if (chain.needs > chain.current) return 'It needs more than it is';
  for (let form = 1; form < chain.current; form += 1) {
    if (typeof chain.steps[form] !== 'function') {
      return `No step from form ${form}`;
    }
  }
  return null;
}

/**
 * A value brought up to `chain.current` from the form it was written in.
 * A value already in that form or a later one is given back as it is: a
 * later form only adds what this Offlane doesn't know.
 */
export function upgrade(
  value: Fields,
  from: number,
  chain: Pick<FormChain, 'current' | 'steps'>,
): Fields {
  let now: Fields = value;
  for (let form = from; form < chain.current; form += 1) {
    const step = chain.steps[form];
    if (!step) throw new Error(`No step from form ${form}`);
    // Whatever a step leaves out is kept, so a step can't lose a field, and
    // a field already there wins over what a step gives, so a step can't
    // change one: it would be written back as it was on the disk under the
    // newer form's number, and read later as meaning the other.
    now = { ...step(now), ...now };
  }
  return now;
}

/** An item as it was read, kept beside what it was read from so that it
 *  can be written back changing only what changed. */
export interface ReadItem {
  envelope: Envelope<Fields>;
  /** The value in this Offlane's form, before its owner checks it field by
   *  field. */
  value: Fields;
  /** The file's keys beside the envelope, kept as they were. */
  extra: Fields;
}

/** What reading one item's file comes to. */
export type ItemRead =
  | { status: 'ok'; item: ReadItem }
  | { status: 'newer'; needs: number }
  | { status: 'bad' };

/**
 * One item's file, read and brought up to date. The value still has to be
 * checked field by field by the part that owns its kind, as anything in the
 * folder is untrusted; that part treats a field it doesn't know as absent.
 */
export function readItem(
  raw: unknown,
  expected: { kind: Kind; id: string },
  chain: FormChain,
): ItemRead {
  if (expected.kind !== chain.kind) return { status: 'bad' };
  const read = readEnvelope(raw, expected, chain.current);
  if (read.status !== 'ok') return read;
  const { envelope, extra } = read;
  let value: Fields;
  try {
    value = upgrade(envelope.value, envelope.format, chain);
  } catch {
    // A step that can't make sense of a file means the file isn't sound;
    // it is left as it is.
    return { status: 'bad' };
  }
  return { status: 'ok', item: { envelope, value, extra } };
}

/** Values compared as their JSON would be, keys in any order. */
export function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    return a.every((each, i) => sameValue(each, b[i]));
  }
  if (!isFields(a) || !isFields(b)) return false;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every(
    (key) => Object.hasOwn(b, key) && sameValue(a[key], b[key]),
  );
}

/** How deep a value's objects are merged when it is written again; below
 *  this, a changed object is written whole. */
const MAX_MERGE_DEPTH = 16;

/**
 * The value to write, from what was on the disk, what it was read as, and
 * what it is now. A field the reader gave and that hasn't changed is
 * written as it was on the disk, which keeps a choice this Offlane doesn't
 * know as it was even though it was shown as the default; a field this
 * Offlane doesn't know is kept; and an object both had is merged the same
 * way, field by field.
 */
export function mergeValue(
  onDisk: Readonly<Fields>,
  read: Readonly<Fields>,
  next: Readonly<Fields>,
  depth = 0,
): Fields {
  // Kept as pairs and made into an object at the end, so that a key such
  // as __proto__ from a file is a field like any other, never the new
  // object's prototype, and is kept as it was.
  const out: [string, unknown][] = [];
  // What was on the disk comes first, in its own order, so that a file
  // whose content didn't change is written byte for byte as it was.
  for (const [key, was] of Object.entries(onDisk)) {
    if (!Object.hasOwn(read, key)) {
      // A field the reader didn't give is one this Offlane doesn't know,
      // and is kept whatever the new value holds of that name.
      out.push([key, was]);
      continue;
    }
    if (!Object.hasOwn(next, key)) continue;
    const now = next[key];
    if (sameValue(now, read[key])) {
      out.push([key, was]);
    } else if (
      depth < MAX_MERGE_DEPTH &&
      isFields(was) &&
      isFields(read[key]) &&
      isFields(now)
    ) {
      out.push([key, mergeValue(was, read[key], now, depth + 1)]);
    } else {
      out.push([key, now]);
    }
  }
  for (const [key, now] of Object.entries(next)) {
    if (Object.hasOwn(onDisk, key)) continue;
    // A field the reader added as a default and that wasn't changed stays
    // absent, as its absence means the same.
    if (Object.hasOwn(read, key) && sameValue(now, read[key])) continue;
    out.push([key, now]);
  }
  return Object.fromEntries(out);
}

/**
 * The file to write for an item whose value is now `next.value`: a new one
 * where there was none (`before` is null), or the one read with only what
 * changed changed. `before.understood` is what the item's owner made of the
 * file when it was read, after checking it field by field, and must hold
 * every field the owner knows, with what it showed for it: a choice it
 * showed as its default is kept as the file had it unless the person
 * changed it, but a field it left out is taken for one it doesn't know and
 * is kept as the file had it whatever the new value holds, so a change the
 * person made to it would be lost. A file from a later form keeps its form and
 * what it needs, as its later fields are still in it; and null means it
 * must not be written, because this Offlane can't use the form it is in.
 */
export function itemToWrite(
  before: { item: ReadItem; understood: Readonly<Fields> } | null,
  next: { kind: Kind; id: string; value: Fields; changed: number },
  chain: FormChain,
): Fields | null {
  if (next.kind !== chain.kind) return null;
  if (!before) {
    return envelopeFields({
      kind: next.kind,
      id: next.id,
      format: chain.current,
      needs: chain.needs,
      changed: next.changed,
      value: next.value,
    });
  }
  const { envelope, extra } = before.item;
  if (envelope.kind !== next.kind || envelope.id !== next.id) return null;
  if (envelope.needs > chain.current) return null;
  return envelopeFields(
    {
      kind: envelope.kind,
      id: envelope.id,
      format: Math.max(envelope.format, chain.current),
      needs: Math.max(envelope.needs, chain.needs),
      changed: next.changed,
      value: mergeValue(envelope.value, before.understood, next.value),
    },
    extra,
  );
}

/**
 * A choice read from a file: one of `options`, or `fallback` where it is
 * one this Offlane doesn't know, such as a later colour or action. The
 * choice as it was is kept in the file all the same, as `mergeValue`
 * writes an unchanged field as it was.
 */
export function readChoice<T extends string>(
  value: unknown,
  options: readonly T[],
  fallback: T,
): T {
  return typeof value === 'string' &&
    (options as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}
