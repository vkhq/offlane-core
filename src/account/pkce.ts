// SPDX-License-Identifier: GPL-3.0-or-later
// The secrets a sign-in in the browser is tied to this process with, as
// OAuth's proof key for code exchange (RFC 7636) makes them. The verifier
// stays here; only its SHA-256, the challenge, goes out in the sign-in
// address. The code the browser hands back is worth nothing without the
// verifier, so a link that is seen or stolen on its way signs nobody in.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/** Where random bytes come from. Tests pass their own. */
export type RandomBytes = (size: number) => Uint8Array;

/** How many random bytes a verifier and a state are made of. As base64url
 *  they are 43 characters, the shortest verifier RFC 7636 allows. */
export const SECRET_BYTES = 32;

/** A new secret: a verifier, or the state that names one sign-in. */
export function randomSecret(random: RandomBytes = randomBytes): string {
  const bytes = random(SECRET_BYTES);
  // A source that gives too little would make a secret that can be guessed.
  if (bytes.length !== SECRET_BYTES)
    throw new Error('The random source gave the wrong number of bytes.');
  return Buffer.from(bytes).toString('base64url');
}

/** The challenge that goes out for a verifier (RFC 7636's S256). */
export function challengeOf(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

/** Whether two texts are the same, in a time that doesn't depend on where
 *  they differ. Both are hashed first, so texts of different lengths can
 *  be compared and the time says nothing of the length either. */
export function sameSecret(given: string, kept: string): boolean {
  const digest = (text: string) => createHash('sha256').update(text).digest();
  return timingSafeEqual(digest(given), digest(kept));
}
