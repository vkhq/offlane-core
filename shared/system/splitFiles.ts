// SPDX-License-Identifier: GPL-3.0-or-later
// Split and Join: a large file cut into parts written beside it, as
// "name.ext.part001", "name.ext.part002" and on, and joined back into
// "name.ext" from its first part. What is decided is here: the sizes
// offered, the parts' names, and whether every part of a file is there to
// be joined. Pure: no Electron, Node or React, so the core and the unit
// tests load it.
import { sizeText } from '../launcher/held';

/** The smallest file offered to be split. */
export const MIN_SPLIT_BYTES = 10_000_000;

/** The sizes of part offered, as Finder counts them. */
export const PART_SIZES: readonly { bytes: number; label: string }[] = [
  { bytes: 25_000_000, label: '25 MB' },
  { bytes: 100_000_000, label: '100 MB' },
  { bytes: 1_000_000_000, label: '1 GB' },
];

/** The most parts a file is split into: more would be no help. */
export const MAX_PARTS = 9999;

/** Room left on the disk beyond what the parts take. */
export const SPARE_BYTES = 64_000_000;

/** How a part's name ends: ".part001". */
const PART = /^(.+)\.part(\d{3,4})$/;

/** A part's name, from the file's and its place, counted from 1. */
export const partName = (name: string, place: number): string =>
  `${name}.part${String(place).padStart(3, '0')}`;

/** How many parts a size makes. */
export const partsOf = (size: number, partBytes: number): number =>
  Math.max(1, Math.ceil(size / partBytes));

/** A part's file name read back: the file it is of, and its place; null
 *  for a name that isn't a part's. */
export function partOf(name: string): { of: string; place: number } | null {
  const found = PART.exec(name);
  if (!found) return null;
  const place = Number(found[2]);
  return place > 0 ? { of: found[1], place } : null;
}

/** Whether a name is a file's first part. */
export const isFirstPart = (name: string): boolean => partOf(name)?.place === 1;

/** What a split into parts of a size would make, or why it can't. */
export type SplitPlan =
  | { kind: 'ok'; parts: number; names: string[] }
  | { kind: 'small' }
  | { kind: 'too-many' }
  | { kind: 'taken'; name: string };

/**
 * The parts a file of a size would be split into, beside it: none may be
 * there already, and a file no bigger than a part isn't split.
 */
export function splitPlan(
  name: string,
  size: number,
  partBytes: number,
  there: ReadonlySet<string>,
): SplitPlan {
  if (size <= partBytes) return { kind: 'small' };
  const parts = partsOf(size, partBytes);
  if (parts > MAX_PARTS) return { kind: 'too-many' };
  const names = Array.from({ length: parts }, (_, at) =>
    partName(name, at + 1),
  );
  const taken = names.find((one) => there.has(one));
  return taken ? { kind: 'taken', name: taken } : { kind: 'ok', parts, names };
}

/** What a join from a first part would make, or why it can't. */
export type JoinPlan =
  | { kind: 'ok'; target: string; parts: string[] }
  | { kind: 'missing'; target: string; place: number }
  | { kind: 'taken'; target: string };

/**
 * The parts to join, in order, from the names in their folder: every part
 * from the first to the last there, with none missing, and nothing there
 * already by the file's own name. Null for a name that isn't a first
 * part.
 */
export function joinPlan(
  first: string,
  there: readonly string[],
): JoinPlan | null {
  const own = partOf(first);
  if (!own || own.place !== 1) return null;
  const target = own.of;
  const places = new Map<number, string>();
  for (const name of there) {
    const part = partOf(name);
    if (part && part.of === target) places.set(part.place, name);
  }
  const last = Math.max(...places.keys());
  for (let place = 1; place <= last; place += 1) {
    if (!places.has(place)) return { kind: 'missing', target, place };
  }
  if (there.includes(target)) return { kind: 'taken', target };
  return {
    kind: 'ok',
    target,
    parts: Array.from({ length: last }, (_, at) => places.get(at + 1) ?? ''),
  };
}

/** A part's size, in words: "25 MB". */
export const partSizeText = (bytes: number): string => sizeText(bytes);

/** Whether a disk with `free` bytes has room for `size` more. */
export const roomFor = (size: number, free: number): boolean =>
  free >= size + SPARE_BYTES;
