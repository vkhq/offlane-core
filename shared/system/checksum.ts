// SPDX-License-Identifier: GPL-3.0-or-later
// Checksum: a file's SHA-256, and whether it matches one the person typed
// after the phrase or copied. A hash is only ever 64 hexadecimal digits:
// what is copied is looked through for one only when it is short, and
// holds no more than one. What is said is decided here; the file is read
// in the core. No Electron, Node or React imports, so the core, the
// launcher page and the unit tests load it.

/** The terminal command it stands for. */
export const CHECKSUM_COMMAND = 'shasum -a 256';

/** A SHA-256 as it is typed: 64 hexadecimal digits, in either case. */
const HASH = /^[0-9a-f]{64}$/i;

/** The {hash} blank: a SHA-256, lowercased; null for anything else. */
export const readHash = (text: string): string | null =>
  HASH.test(text.trim()) ? text.trim().toLowerCase() : null;

/** Copied text longer than this is no hash to compare with. */
const MAX_COPIED = 400;

/**
 * The SHA-256 in what was copied, lowercased: the text alone, or as
 * `shasum` and download pages write it ("SHA256: …", "… file.dmg"). Null
 * where there is none, or more than one.
 */
export function hashIn(text: string): string | null {
  if (text.length > MAX_COPIED) return null;
  const found = text.match(/(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])/gi) ?? [];
  return found.length === 1 ? found[0].toLowerCase() : null;
}

/** A hash shortened to be said: its first and last eight digits. */
export const shortHash = (hash: string): string =>
  `${hash.slice(0, 8)}…${hash.slice(-8)}`;

/** What is said once a file's hash is known: whether it matches the one
 *  given, typed or copied, or, with none, that it was copied. */
export function checksumSaid(
  name: string,
  hash: string,
  given: { hash: string; from: 'typed' | 'copied' } | null,
): string {
  if (!given) return `SHA-256 of ${name} copied: ${shortHash(hash)}`;
  const which = given.from === 'typed' ? 'typed' : 'copied';
  return hash === given.hash
    ? `${name} matches the SHA-256 you ${which}`
    : `${name} doesn’t match the SHA-256 you ${which}. Its own is ${shortHash(hash)}`;
}
