// SPDX-License-Identifier: GPL-3.0-or-later
// One kind saved in two forms for a while, for the rare change to a kind
// that can't be made by adding: one kind split into two, say. The new form
// is a kind of its own, in a folder of its own, beside the old one. For a
// year of releases Offlane writes both, the old one marked with the item of
// the new form it was written from, and reads the new one. If an older
// Offlane changed the old one later, that change is taken in. After the
// last release named, the old folder is no longer written or read, and is
// left as it is. No Electron, Node or React imports: the app's pages load
// it.
import { compareVersions } from '../launcher/diskImages';
import type { Fields } from './envelope';
import { CHAINS, itemToWrite, type ReadItem } from './forms';
import { isKind, KINDS, type Kind } from './kinds';

/** One kind and the old form still written beside it. */
export interface FormPair {
  /** The kind in its new form: the one Offlane reads and its owner joins
   *  the folder as. */
  kind: Kind;
  /** The kind in its old form, written beside it for older Offlanes. */
  older: Kind;
  /** The last Offlane, by its app version, that still writes the old form:
   *  a year of releases after the new form came. */
  until: string;
  /** An item's value in the new form, made into the old one. Gives only
   *  the fields the old form has; whatever else an old file holds is kept
   *  as it was. */
  toOlder(value: Readonly<Fields>): Fields;
  /** An old file's value, made into the new form, still to be checked
   *  field by field by the kind's owner. */
  fromOlder(value: Readonly<Fields>): Fields;
}

/** Every kind saved in two forms. There are none yet: every kind is in its
 *  first form. */
export const PAIRS: readonly FormPair[] = [];

/** The key beside an old form's envelope that says which item of the new
 *  form it was written from, and when that item had changed. An older
 *  Offlane keeps it as it was, as it keeps every key it doesn't know, so a
 *  change it makes shows as an old file changed after it was written. */
export const PAIR_MARK = 'pairedWith';

/** What the mark says. */
export interface PairMark {
  kind: Kind;
  id: string;
  changed: number;
}

const APP_VERSION = /^\d+(\.\d+){0,3}$/;

/** What is wrong with a list of pairs, if anything. A test checks PAIRS. */
export function pairProblems(pairs: readonly FormPair[]): string[] {
  const problems: string[] = [];
  const seen = new Set<Kind>();
  for (const pair of pairs) {
    const name = `${pair.kind}/${pair.older}`;
    if (!isKind(pair.kind) || !isKind(pair.older)) {
      problems.push(`${name}: not kinds`);
      continue;
    }
    if (pair.kind === pair.older) problems.push(`${name}: the same kind`);
    // What is private is never written readable in the other form.
    if (KINDS[pair.kind].locked !== KINDS[pair.older].locked) {
      problems.push(`${name}: one is locked and the other isn't`);
    }
    for (const kind of [pair.kind, pair.older]) {
      if (seen.has(kind)) problems.push(`${name}: ${kind} is in two pairs`);
      seen.add(kind);
    }
    if (!APP_VERSION.test(pair.until)) {
      problems.push(`${name}: not an app version to stop at`);
    }
  }
  return problems;
}

/** The pair whose new form is `kind`, while Offlane `appVersion` still
 *  writes its old form; null where there is none. */
export function activePair(
  pairs: readonly FormPair[],
  kind: Kind,
  appVersion: string,
): FormPair | null {
  const pair = pairs.find((each) => each.kind === kind);
  if (!pair) return null;
  return compareVersions(appVersion, pair.until) <= 0 ? pair : null;
}

const isFields = (value: unknown): value is Fields =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The mark beside an old file's envelope, read as untrusted; null where
 *  there is none, or it isn't for `expected`. */
export function readPairMark(
  extra: Readonly<Fields>,
  expected: { kind: Kind; id: string },
): PairMark | null {
  const mark = extra[PAIR_MARK];
  if (!isFields(mark)) return null;
  const { kind, id, changed } = mark;
  if (kind !== expected.kind || id !== expected.id) return null;
  if (
    typeof changed !== 'number' ||
    !Number.isSafeInteger(changed) ||
    changed < 0
  ) {
    return null;
  }
  return { kind: expected.kind, id: expected.id, changed };
}

/**
 * Whether an old file's value is to be taken in: it was changed after it
 * was last written from the new form (an older Offlane changed it, or made
 * it), and later than this Offlane's own copy changed, if it has one. A
 * change made here since then wins, as it does for any file.
 */
export function olderWins(
  older: { changed: number; mark: PairMark | null },
  working: { changed: number } | null,
): boolean {
  const changedLater = !older.mark || older.changed > older.mark.changed;
  if (!changedLater) return false;
  return working === null || older.changed > working.changed;
}

/**
 * The old file to write for an item of the new form as it is now: a new
 * one where there was none, or the one read with only the fields the old
 * form has changed, and every other field and key kept as it was. Marked
 * with the item it was written from. Null where it must not be written, as
 * the old file is in a form this Offlane can't use.
 */
export function olderToWrite(
  pair: FormPair,
  now: { id: string; value: Readonly<Fields>; changed: number },
  read: ReadItem | null,
): Fields | null {
  const value = pair.toOlder(now.value);
  // Only the fields the old form has were understood; any other field of
  // the old file is taken as one this Offlane doesn't know, and kept.
  const understood = read
    ? Object.fromEntries(
        Object.entries(read.value).filter(([key]) => Object.hasOwn(value, key)),
      )
    : null;
  const fields = itemToWrite(
    read && understood ? { item: read, understood } : null,
    { kind: pair.older, id: now.id, value, changed: now.changed },
    CHAINS[pair.older],
  );
  if (!fields) return null;
  const mark: PairMark = { kind: pair.kind, id: now.id, changed: now.changed };
  return { ...fields, [PAIR_MARK]: mark };
}
