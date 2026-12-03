// SPDX-License-Identifier: GPL-3.0-or-later
// Access keys: made from 32 random bytes, kept only as their SHA-256, and
// compared in constant time, so neither the file on disk nor how long a
// refusal takes tells anyone a key. A key is never logged, thrown or written
// anywhere: these functions take it and give back only a hash or a yes/no.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

import { isKeyShaped, keyPrefix } from '../../shared/core/grants';

/** A new access key, shown to the person once. */
export function newKey(): string {
  return `${keyPrefix}${randomBytes(32).toString('base64url')}`;
}

/** A new grant's id: not secret, but not guessable from another's. */
export function newGrantId(): string {
  return `grt_${randomBytes(8).toString('hex')}`;
}

/** A key's SHA-256, in hex: what is kept in its place. */
export function hashKey(key: string): string {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

const hexHash = /^[0-9a-f]{64}$/;

/** Whether a value is a hash as `hashKey` makes them. */
export const isKeyHash = (value: unknown): value is string =>
  typeof value === 'string' && hexHash.test(value);

/** Whether two hashes are the same, in a time that doesn't depend on where
 *  they differ. Anything that isn't a hash matches nothing. */
export function sameHash(a: string, b: string): boolean {
  if (!isKeyHash(a) || !isKeyHash(b)) return false;
  return timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

/** The hash of `key` when it is shaped like one of ours, else null, so junk
 *  sent as a key is never even hashed. */
export function hashIfKey(key: unknown): string | null {
  return isKeyShaped(key) ? hashKey(key) : null;
}
