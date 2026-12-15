// SPDX-License-Identifier: GPL-3.0-or-later
// Keys made from a password the person chose, for what is sealed with one:
// backup files, and the key of the Offlane folder. The keys come from scrypt,
// so that each guess at the password costs time and memory.
//
// A password gives two keys at once: one that seals, and one that gives a
// short check of the password itself, so that a wrong password and a
// damaged file are told apart. The check is no shortcut to guessing: it
// takes the same scrypt to try one.
//
// No Electron import, so unit tests can load it.
import { createHmac, scrypt } from 'node:crypto';

/** The length of each key, and of what seals with AES-256-GCM. */
export const PASSWORD_KEY_BYTES = 32;
/** The length of a password's check, as kept. */
export const PASSWORD_CHECK_BYTES = 16;
/** scrypt's block size. Its cost (rounds, as a power of two) is the
 *  caller's, as backups and the folder ask for different ones. */
const BLOCK = 8;

/** The two keys a password gives with a salt: one seals, one checks. */
export type PasswordKeys = { seal: Buffer; check: Buffer };

/**
 * The two keys `password` gives with `salt`, at a cost of 2^`cost` rounds.
 * The password is normalised first, so that the same password typed on
 * another keyboard, with its accents made another way, gives the same keys.
 * Rejects only when scrypt itself does, as for a cost it can't meet.
 */
export function keysFromPassword(
  password: string,
  salt: Uint8Array,
  cost: number,
): Promise<PasswordKeys> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      2 * PASSWORD_KEY_BYTES,
      { N: 2 ** cost, r: BLOCK, p: 1, maxmem: 256 * 2 ** cost * BLOCK },
      (error, key) => {
        if (error) reject(error);
        else {
          resolve({
            seal: key.subarray(0, PASSWORD_KEY_BYTES),
            check: key.subarray(PASSWORD_KEY_BYTES),
          });
        }
      },
    );
  });
}

/**
 * The check kept beside what a password seals. `label` says what it is a
 * check for, so that the check of one thing is never the check of another.
 */
export const passwordCheck = (check: Buffer, label: string): Buffer =>
  createHmac('sha256', check)
    .update(label)
    .digest()
    .subarray(0, PASSWORD_CHECK_BYTES);
