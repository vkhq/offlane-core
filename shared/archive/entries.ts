// SPDX-License-Identifier: GPL-3.0-or-later
// What is decided about an archive before and after the archive program
// runs: whether a name in it would land outside the folder it is extracted
// into, what the new folder is called, and what a failure is called. No
// Electron, Node or React import: the app's pages read the words too.

/**
 * Whether a name in an archive would land outside the folder the archive
 * is extracted into: an absolute one, or one that climbs out with "..".
 * An archive holding one is refused whole, before anything is written.
 */
export function escapes(entry: string): boolean {
  if (entry.startsWith('/')) return true;
  return entry.split('/').some((part) => part === '..');
}

/** Said of an archive that holds a name `escapes` refuses. */
export const ESCAPES =
  'This archive would put files outside its own folder, so Offlane won’t extract it.';

/** Said of an archive with nothing in it. */
export const EMPTY_ARCHIVE = 'This archive is empty.';

/** The `n`th name tried for a new folder: the name itself, then "name 2",
 *  "name 3", as Finder numbers them. */
export const numbered = (name: string, n: number): string =>
  n <= 1 ? name : `${name} ${n}`;

/** How many names are tried for a new folder before giving up. */
export const MAX_NUMBERED = 1000;

/** The first of `name`, "name 2", "name 3"… that `taken` doesn't say is in
 *  use; null when a thousand of them are. */
export function freeName(
  name: string,
  taken: (candidate: string) => boolean,
): string | null {
  for (let n = 1; n <= MAX_NUMBERED; n += 1) {
    const candidate = numbered(name, n);
    if (!taken(candidate)) return candidate;
  }
  return null;
}

/** As a disk that ignores case and accents' spelling sees a name. */
const folded = (name: string) => name.normalize('NFC').toLowerCase();

/** The first name given twice, as most disks see names; null if none is.
 *  Two things of one name can't both be at the top of an archive. */
export function sameName(names: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const name of names) {
    const key = folded(name);
    if (seen.has(key)) return name;
    seen.add(key);
  }
  return null;
}

/** Said when two things to archive have one name. */
export const SAME_NAME =
  'Two of these have the same name, so they can’t go in one archive.';

/** What went wrong, as the archive program's own lines tell it. */
export type ArchiveProblem =
  | 'password'
  | 'locked'
  | 'space'
  | 'unreadable'
  | 'format'
  | 'unsupported';

/** Each problem with what gives it away, the first that fits winning. */
const SIGNS: readonly [ArchiveProblem, RegExp][] = [
  [
    'password',
    /Incorrect passphrase|Passphrase required|Too many incorrect passphrases/i,
  ],
  ['locked', /encrypt|crypto/i],
  ['space', /No space left on device/i],
  ['unreadable', /Permission denied|Operation not permitted/i],
  ['format', /Unrecognized archive format|mtree specification/i],
  ['unsupported', /unsupported|not supported/i],
];

/** How much each problem matters when several are seen: a wrong password
 *  is said before whatever else it caused. */
const ORDER: readonly ArchiveProblem[] = SIGNS.map(([problem]) => problem);

/** The problem one line of the program's errors tells of, or null. */
export const problemIn = (line: string): ArchiveProblem | null =>
  SIGNS.find(([, sign]) => sign.test(line))?.[0] ?? null;

/** The problem that matters most of `seen` and one more line's. */
export function worse(
  seen: ArchiveProblem | null,
  line: string,
): ArchiveProblem | null {
  const found = problemIn(line);
  if (!found) return seen;
  if (!seen) return found;
  return ORDER.indexOf(found) < ORDER.indexOf(seen) ? found : seen;
}

/** Said of a locked archive when no password was typed: the page asks for
 *  one on seeing this, and runs again. */
export const NEEDS_PASSWORD = 'This archive needs its password.';
/** Said when the password typed didn't open it: the page asks again. */
export const WRONG_PASSWORD = 'That password didn’t open this archive.';

/**
 * A failure in words for the person, from the problem seen in the
 * program's lines: never the lines themselves, which name files and
 * folders. `typed` is whether the person gave a password.
 */
export function failureWords(
  problem: ArchiveProblem | null,
  { doing, typed = false }: { doing: 'create' | 'extract'; typed?: boolean },
): string {
  const extract = doing === 'extract';
  switch (problem) {
    case 'password':
      return typed ? WRONG_PASSWORD : NEEDS_PASSWORD;
    case 'locked':
      return 'This archive is locked in a way Offlane can’t open.';
    case 'space':
      return extract
        ? 'There isn’t enough free space to extract it.'
        : 'There isn’t enough free space to save it.';
    case 'unreadable':
      return extract
        ? 'Offlane isn’t allowed to read this archive.'
        : 'Offlane isn’t allowed to read everything chosen.';
    case 'format':
      return 'Offlane can’t read this file as an archive.';
    case 'unsupported':
      return 'This archive is packed in a way Offlane can’t read.';
    default:
      return extract
        ? 'Offlane couldn’t extract this archive.'
        : 'Offlane couldn’t make the archive.';
  }
}

/** Said when the folder beside an archive can't be made. */
export const CANT_SAVE_BESIDE =
  'Offlane isn’t allowed to save beside this archive.';
export const NO_FOLDER = 'Offlane couldn’t make a folder for what is in it.';
