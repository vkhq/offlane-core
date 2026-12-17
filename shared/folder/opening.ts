// SPDX-License-Identifier: GPL-3.0-or-later
// Opening an Offlane folder that is already in use, perhaps by another Mac,
// on a Mac that may have things of its own: what is decided, without
// touching the disk. Where this Mac and the folder both hold the same thing
// and the two differ, the person chooses once for the whole folder:
//
// - Keep Both (the default): nothing either side holds is lost. A thing
//   that can be had twice (a snippet, a recipe, a rule, a Pad page, a
//   signature) is: the folder's is taken in beside this Mac's, as a copy.
//   Aliases, pins and ranking are joined, the folder's first where both
//   name the same. Anything else can be had once only, so the folder's is
//   used here, as it is what the person chose to open, and this Mac's is
//   kept in the snapshot made before anything is taken in.
// - Use the Folder's: the folder's takes the place of this Mac's.
// - Use This Mac's: this Mac's takes the place of the folder's.
//
// Things only one side holds are kept whatever is chosen: they are taken
// in from the folder, or saved to it. History is a day's sessions joined
// with this Mac's whatever is chosen, as two Macs' days are never the same
// sessions. This Mac's own settings come from the folder only when the
// person sets this Mac up like the one that used it.
//
// The opening is noted on this Mac until every part has been taken in, so
// one stopped half-way carries on at the next start, with the same choice:
// a locked part waits for the folder's password, and is taken in then.
//
// No Electron, Node or React imports: the app's pages read the choices.
import { isKind, KINDS, type Kind } from './kinds';
import { SCRIPTS } from './layout';
import { isOneFile, ONE_FILES, type OneFile } from './oneFiles';
import { contentsName, isPart, type Part } from './saving';

/** What is done where this Mac and the folder hold the same thing, and the
 *  two differ. */
export const CLASH_CHOICES = ['both', 'folder', 'mac'] as const;
export type ClashChoice = (typeof CLASH_CHOICES)[number];

export const isClashChoice = (value: unknown): value is ClashChoice =>
  typeof value === 'string' &&
  (CLASH_CHOICES as readonly string[]).includes(value);

/** The default: nothing is lost. */
export const DEFAULT_CLASH: ClashChoice = 'both';

/** What a face shows for each choice, in Title Case. */
export const CLASH_LABELS: Readonly<Record<ClashChoice, string>> = {
  both: 'Keep Both',
  folder: 'Use the Folder’s',
  mac: 'Use This Mac’s',
};

/** What a face says of each choice. */
export const CLASH_WORDS: Readonly<Record<ClashChoice, string>> = {
  both: 'Where both have the same thing, the folder’s is added beside this Mac’s, or used here where there can be only one.',
  folder: 'Where both have the same thing, the folder’s is used.',
  mac: 'Where both have the same thing, this Mac’s is kept, and saved to the folder.',
};

/** Kinds whose clashing item is kept twice with Keep Both: each item is
 *  the person's own and stands alone, and a random id can be given to the
 *  copy. A kind whose id means something (a day of History, a work list
 *  named by its name, a choice) or that others point at (Pad's pictures,
 *  quicklinks with aliases) is never copied. */
export const COPIED_KINDS: ReadonlySet<Kind> = new Set<Kind>([
  'snippet',
  'recipe',
  'rule',
  'pad',
  'signature',
]);

/** Parts that are one file whose two sides are joined with Keep Both. */
export const JOINED_FILES: ReadonlySet<OneFile> = new Set<OneFile>([
  'shortcuts',
  'learnt',
]);

/** What is done with one thing both sides hold, where the two differ. */
export type ClashAction =
  /** This Mac's is saved to the folder, as for any change made here. */
  | 'write'
  /** The folder's takes the place of this Mac's. */
  | 'take-in'
  /** The folder's is taken in as a copy, with a new id, beside this
   *  Mac's, which is then saved to the folder. */
  | 'copy'
  /** The two are joined into one, the folder's first where both name the
   *  same. */
  | 'join';

/**
 * What is done with one thing of `part` that this Mac and the folder both
 * hold, and that differs between them, as `choice` says. History keeps its
 * own rule, as a day joins both sides' sessions whatever is chosen; this
 * Mac's own settings are this Mac's, and come from the folder only when the
 * person sets this Mac up like the one that used it (`setUpLike`).
 */
export function decideClash(
  part: Part,
  choice: ClashChoice,
  setUpLike = false,
): ClashAction {
  if (part === 'history') return 'write';
  if (part === 'thisMac') return setUpLike ? 'take-in' : 'write';
  switch (choice) {
    case 'mac':
      return 'write';
    case 'folder':
      return 'take-in';
    case 'both':
      if (isKind(part) && COPIED_KINDS.has(part)) return 'copy';
      if (isOneFile(part) && JOINED_FILES.has(part)) return 'join';
      return 'take-in';
  }
}

/** Every part an opening takes in, in the order the folder's owner takes
 *  them: the kinds, then the parts that are one file. */
export const ALL_PARTS: readonly Part[] = [
  ...(Object.keys(KINDS) as Kind[]),
  ...(Object.keys(ONE_FILES) as OneFile[]),
];

// ---- An incomplete copy

/** A part of the folder that holds fewer files than `contents.json` says
 *  it should: the folder was copied over cut short. */
export interface ShortPart {
  /** Its name in `contents.json`: its folder or its file, as a person
   *  looking in `support` sees it. */
  name: string;
  /** How many files it should hold. */
  should: number;
  /** How many it holds. */
  has: number;
}

/** The names `contents.json` may hold that this Offlane can count. A name
 *  a later Offlane added is passed by: this one can't tell what it holds. */
const KNOWN_NAMES: ReadonlySet<string> = new Set([
  ...ALL_PARTS.map(contentsName),
  SCRIPTS,
]);

/** The most parts said to be short: far more than there are. */
const MAX_SHORT = 64;

/**
 * The parts holding fewer files than `contents.json` (read as untrusted)
 * says they should, from what each holds now, by its name there. A part
 * not counted now is passed by, as is a count that is no whole number.
 */
export function shortParts(
  contents: unknown,
  has: ReadonlyMap<string, number>,
): ShortPart[] {
  if (typeof contents !== 'object' || contents === null) return [];
  const parts = (contents as Record<string, unknown>).parts;
  if (typeof parts !== 'object' || parts === null || Array.isArray(parts)) {
    return [];
  }
  const short: ShortPart[] = [];
  for (const [name, should] of Object.entries(parts)) {
    if (!KNOWN_NAMES.has(name) || !has.has(name)) continue;
    if (
      typeof should !== 'number' ||
      !Number.isSafeInteger(should) ||
      should < 0
    ) {
      continue;
    }
    const held = has.get(name) as number;
    if (held < should) short.push({ name, should, has: held });
    if (short.length >= MAX_SHORT) break;
  }
  return short.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** What to say of an incomplete copy; null where nothing is missing. */
export function shortWords(short: readonly ShortPart[]): string | null {
  if (short.length === 0) return null;
  const missing = short.reduce(
    (sum, each) => sum + (each.should - each.has),
    0,
  );
  return missing === 1
    ? 'This folder looks incomplete: 1 file is missing. Copy it over again from the other Mac if you can.'
    : `This folder looks incomplete: ${missing.toLocaleString('en-GB')} files are missing. Copy it over again from the other Mac if you can.`;
}

// ---- The note of an opening, on this Mac

/** An opening under way, as this Mac notes it until it is done. */
export interface Opening {
  /** The folder's id: a note of another folder's opening is never used. */
  folder: string;
  clash: ClashChoice;
  /** Whether this Mac is set up like the one that used the folder. */
  setUpLike: boolean;
  /** The parts not taken in yet. */
  left: Part[];
  /** Whether the folder is still to be named as this Mac's: the person
   *  chose to use it here, which is done once. Should another Mac take it
   *  over before the opening is done, it isn't taken back. */
  claim: boolean;
  /** What the folder lacked when it was opened; null until it is
   *  counted. */
  short: ShortPart[] | null;
}

/** The form the note is written in. */
const NOTE_FORM = 1;

/** The note to write for `opening`. */
export function openingNote(opening: Opening): Record<string, unknown> {
  return {
    v: NOTE_FORM,
    folder: opening.folder,
    clash: opening.clash,
    setUpLike: opening.setUpLike,
    claim: opening.claim,
    left: [...opening.left],
    short: opening.short && opening.short.map((each) => ({ ...each })),
  };
}

const FOLDER_ID = /^[0-9a-z-]{1,64}$/;

/** The note read as untrusted; null where it isn't one this Offlane
 *  wrote. What it can't read of `short` is left out. */
export function readOpeningNote(raw: unknown): Opening | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { v, folder, clash, setUpLike, claim, left, short } = raw as Record<
    string,
    unknown
  >;
  if (
    v !== NOTE_FORM ||
    typeof folder !== 'string' ||
    !FOLDER_ID.test(folder) ||
    !isClashChoice(clash) ||
    typeof setUpLike !== 'boolean' ||
    typeof claim !== 'boolean' ||
    !Array.isArray(left)
  ) {
    return null;
  }
  const parts = ALL_PARTS.filter((part) => left.includes(part));
  let found: ShortPart[] | null = null;
  if (Array.isArray(short)) {
    found = [];
    for (const each of short.slice(0, MAX_SHORT)) {
      if (typeof each !== 'object' || each === null) continue;
      const { name, should, has } = each as Record<string, unknown>;
      if (
        typeof name === 'string' &&
        KNOWN_NAMES.has(name) &&
        Number.isSafeInteger(should) &&
        Number.isSafeInteger(has) &&
        (has as number) >= 0 &&
        (has as number) < (should as number)
      ) {
        found.push({ name, should: should as number, has: has as number });
      }
    }
  }
  return {
    folder,
    clash,
    setUpLike,
    claim,
    left: parts.filter(isPart),
    short: found,
  };
}
