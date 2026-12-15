// SPDX-License-Identifier: GPL-3.0-or-later
// What keeping the search lists and the Offlane folder in step decides,
// without touching the disk. The working copy is in the middle: a change
// goes to it, then to the search lists at once and to the folder a moment
// later, and what is taken in from the folder goes to the working copy and
// only then to the lists. So the lists are never made from the folder.
//
// Each kind counts the changes made to its working copy. This Mac keeps a
// catalogue of the count each kind had when it was last in step with the
// folder, and of which items both sides held then. At start, a kind whose
// count and items are the same as in the catalogue has nothing to compare.
// The catalogue is this Mac's own and can be thrown away: without it,
// every kind is compared once, and it is made again.
//
// No Electron, Node or React imports.

/** The catalogue's form. */
export const CATALOGUE_VERSION = 1;

/** The most kinds a catalogue holds: far more than there are. */
const MAX_KINDS = 64;

/** A digest of a list of ids, in hex. */
const DIGEST = /^[0-9a-f]{64}$/;

/** What the catalogue holds of one kind, from when it was last in step. */
export interface InStep {
  /** The kind's count of changes then. */
  count: number;
  /** A digest of the ids its working copy and the folder both held. */
  ids: string;
}

/** This Mac's catalogue of one Offlane folder. */
export interface Catalogue {
  /** The folder's id: a catalogue is only ever of the folder it names. */
  folder: string;
  kinds: Record<string, InStep>;
}

const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * The catalogue as it was read, checked as anything on the disk is; null
 * for one that is damaged, of another form, or of no folder. A kind it
 * names that this Offlane doesn't know is left out: it is never compared
 * by it, so it can do no harm.
 */
export function readCatalogue(
  raw: unknown,
  isKind: (kind: string) => boolean,
): Catalogue | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { v, folder, kinds } = raw as Record<string, unknown>;
  if (v !== CATALOGUE_VERSION) return null;
  if (typeof folder !== 'string' || folder.length === 0 || folder.length > 64) {
    return null;
  }
  if (typeof kinds !== 'object' || kinds === null || Array.isArray(kinds)) {
    return null;
  }
  const entries = Object.entries(kinds);
  if (entries.length > MAX_KINDS) return null;
  const read: Record<string, InStep> = {};
  for (const [kind, entry] of entries) {
    if (!isKind(kind) || typeof entry !== 'object' || entry === null) continue;
    const { count, ids } = entry as Record<string, unknown>;
    if (!isCount(count) || typeof ids !== 'string' || !DIGEST.test(ids)) {
      continue;
    }
    read[kind] = { count, ids };
  }
  return { folder, kinds: read };
}

/** The catalogue as it is written. */
export function catalogueFile(catalogue: Catalogue): Record<string, unknown> {
  return {
    v: CATALOGUE_VERSION,
    folder: catalogue.folder,
    kinds: catalogue.kinds,
  };
}

/**
 * Whether a comparison can pass a kind by: its count of changes is the one
 * last saved, its working copy holds the items it held then, and the folder
 * holds exactly those too. A kind that doesn't count its changes, or that
 * the catalogue doesn't hold, is always compared.
 */
export function passesBy(state: {
  recorded: InStep | undefined;
  count: number | null;
  working: string;
  support: string;
}): boolean {
  const { recorded, count, working, support } = state;
  if (!recorded || count === null) return false;
  return (
    recorded.count === count && recorded.ids === working && support === working
  );
}

/** How many ids one side has and the other hasn't, both ways. */
export function differences(
  listed: ReadonlySet<string>,
  working: ReadonlySet<string>,
): number {
  let count = 0;
  for (const id of listed) if (!working.has(id)) count += 1;
  for (const id of working) if (!listed.has(id)) count += 1;
  return count;
}

/**
 * Of what points at things (aliases, pins, ranking), by the thing's id,
 * only what points at a thing that is here: the rest is kept where it is
 * stored, and only left out of what is shown. The app may not be installed
 * yet, or the thing may need a newer Offlane.
 */
export function shownOnly<T>(
  pointers: Readonly<Record<string, T>>,
  isHere: (id: string) => boolean,
): Record<string, T> {
  // Made from entries, so an id such as `__proto__` is an entry like any
  // other and never the object's prototype.
  return Object.fromEntries(
    Object.entries(pointers).filter(([id]) => isHere(id)),
  );
}

/** As shownOnly, for a list of ids in order, such as pins. */
export function shownInOrder(
  ids: readonly string[],
  isHere: (id: string) => boolean,
): string[] {
  return ids.filter((id) => isHere(id));
}
