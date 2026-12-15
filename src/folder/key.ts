// SPDX-License-Identifier: GPL-3.0-or-later
// The Offlane folder's key, and the password that locks it.
//
// A random key is made with the folder, and every locked file in it is
// sealed with that key (see lockedFile.ts). The key itself is locked by the
// person's password, as a backup file is (see ../storage/passwordKeys.ts),
// at a higher cost than a backup's, as it guards everything in the folder
// for as long as the folder lasts. What locks it is a small JSON object,
// kept in the folder's own description by the part that writes that.
//
// Changing the password locks the same key again, so nothing else in the
// folder changes. A Mac that has the key already (kept in its Keychain the
// first time the password was typed there) can lock it with a new password
// without the old one, which is how a forgotten password is put right.
//
// The lock also holds a plain sum of most of it, which anyone could make
// again, so it protects nothing: it is there so that a lock damaged by the
// disk or by hand is said to be damaged, and not taken for a wrong password.
// What protects the key is the sealing, which covers every part of the lock
// and the folder's id. The sum leaves out the folder's id, so a lock from
// another folder is told too, and the password's check, as nothing made
// from the password is ever put through a quick hash. A check that was
// damaged is told instead by trying the sealing with the check the password
// gives: if that opens, the password was right and the check was changed.
// That costs no second scrypt, and tells nobody anything they couldn't try
// with the lock alone.
//
// The lock is tied to the folder's id, so a lock taken from another folder
// isn't taken for this one's. It also holds a fingerprint of the key, which
// a Mac can compare with the key it keeps without the password, to know the
// folder still has the key it knows. The fingerprint is made with the key
// itself, so it gives nothing of it away.
//
// No Electron import, so unit tests can load it.
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

import {
  type FolderKeyProblem,
  folderPasswordProblem,
} from '../../shared/folder/password';
import {
  keysFromPassword,
  PASSWORD_CHECK_BYTES,
  PASSWORD_KEY_BYTES,
  passwordCheck,
} from '../storage/passwordKeys';

/** The length of the folder's key, which seals with AES-256-GCM. */
export const FOLDER_KEY_BYTES = PASSWORD_KEY_BYTES;

/** How the key is locked: raised only if that ever has to change. */
const LOCK_FORMAT = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FINGERPRINT_BYTES = 16;
const SUM_BYTES = 16;

/** scrypt's cost: 2^17 rounds on 8 blocks, which is 128 MB and about half a
 *  second, four times a backup's, as the password is typed far less often
 *  and guards far more. */
export const FOLDER_KEY_COST = 17;
/** The costs a lock may ask for. Fewer than these is only for tests; more
 *  would only be a way to hold the Mac up with a folder made for it. */
const MIN_COST = 10;
const MAX_COST = 18;

/** The longest folder id a lock is tied to: ids are far shorter. */
const MAX_FOLDER_ID = 200;

/** What starts the bytes the lock is tied to, so they are never those of
 *  anything else that is sealed. */
const LOCK_LABEL = Buffer.from('offlane folder key\n');

/** The key, locked by a password, as the folder keeps it. Bytes are base64. */
export interface KeyLock {
  /** How it is locked. */
  format: number;
  /** scrypt's cost, as a power of two. */
  cost: number;
  salt: string;
  iv: string;
  /** The check of the password, to tell a wrong one from damage. */
  check: string;
  /** The key's fingerprint, made with the key itself. */
  fingerprint: string;
  /** The key, sealed, with its tag. */
  key: string;
  /** A plain sum of the rest, the check aside, to tell damage from a
   *  wrong password. */
  sum: string;
}

export type UnlockedKey =
  | { ok: true; key: Buffer }
  | { ok: false; problem: FolderKeyProblem };

/** A new key for a new folder. */
export const makeFolderKey = (): Buffer => randomBytes(FOLDER_KEY_BYTES);

/** The key's fingerprint: a keyed hash of nothing but a label, so it says
 *  which key this is to whoever has the key, and nothing to anyone else. */
const fingerprintOf = (key: Buffer): Buffer =>
  createHmac('sha256', key)
    .update('offlane folder key fingerprint')
    .digest()
    .subarray(0, FINGERPRINT_BYTES);

const checkOf = (check: Buffer): Buffer =>
  passwordCheck(check, 'offlane folder password check');

const isFolderId = (id: unknown): id is string =>
  typeof id === 'string' && id.length > 0 && id.length <= MAX_FOLDER_ID;

/** The bytes the sealed key is tied to: every other part of the lock, and
 *  the folder's id last, as the rest are all of a fixed length. */
const tiedTo = (
  format: number,
  cost: number,
  salt: Buffer,
  iv: Buffer,
  check: Buffer,
  fingerprint: Buffer,
  folderId: string,
): Buffer =>
  Buffer.concat([
    LOCK_LABEL,
    Buffer.of(format, cost),
    salt,
    iv,
    check,
    fingerprint,
    Buffer.from(folderId, 'utf8'),
  ]);

/** The plain sum of a lock's parts, the folder's id and the password's
 *  check aside: everything in it is random, or made from the key alone. */
const sumOf = (
  cost: number,
  salt: Buffer,
  iv: Buffer,
  fingerprint: Buffer,
  sealed: Buffer,
): Buffer =>
  createHash('sha256')
    .update(LOCK_LABEL)
    .update(Buffer.of(LOCK_FORMAT, cost))
    .update(salt)
    .update(iv)
    .update(fingerprint)
    .update(sealed)
    .digest()
    .subarray(0, SUM_BYTES);

/**
 * Locks `key` with `password`, for the folder whose id is `folderId`. Used
 * when the password is first set and each time it is changed: the key stays
 * the same. `cost` is for tests, which have no time for the real one.
 */
export async function lockFolderKey(
  key: Buffer,
  password: string,
  folderId: string,
  cost = FOLDER_KEY_COST,
): Promise<KeyLock> {
  if (key.length !== FOLDER_KEY_BYTES) throw new Error('Not a folder key.');
  if (!isFolderId(folderId)) throw new Error('Not a folder id.');
  // Checked here as well as where the password is asked for, as a key
  // locked by an empty password would leave every locked file open.
  if (typeof password !== 'string' || folderPasswordProblem(password)) {
    throw new Error('Not a password the folder can have.');
  }
  if (!Number.isInteger(cost) || cost < MIN_COST || cost > MAX_COST) {
    throw new Error('Not a cost a folder key is locked at.');
  }
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const keys = await keysFromPassword(password, salt, cost);
  const check = checkOf(keys.check);
  const fingerprint = fingerprintOf(key);
  const cipher = createCipheriv('aes-256-gcm', keys.seal, iv);
  cipher.setAAD(
    tiedTo(LOCK_FORMAT, cost, salt, iv, check, fingerprint, folderId),
  );
  const sealed = Buffer.concat([
    cipher.update(key),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  return {
    format: LOCK_FORMAT,
    cost,
    salt: salt.toString('base64'),
    iv: iv.toString('base64'),
    check: check.toString('base64'),
    fingerprint: fingerprint.toString('base64'),
    key: sealed.toString('base64'),
    sum: sumOf(cost, salt, iv, fingerprint, sealed).toString('base64'),
  };
}

/** Base64 of exactly `bytes` bytes, written as Offlane writes it; null for
 *  anything else, as Node would read past what isn't base64. */
function bytesOf(value: unknown, bytes: number): Buffer | null {
  if (typeof value !== 'string') return null;
  const decoded = Buffer.from(value, 'base64');
  if (decoded.length !== bytes || decoded.toString('base64') !== value) {
    return null;
  }
  return decoded;
}

type ReadLock =
  | {
      ok: true;
      cost: number;
      salt: Buffer;
      iv: Buffer;
      check: Buffer;
      fingerprint: Buffer;
      sealed: Buffer;
    }
  | { ok: false; problem: FolderKeyProblem };

/** A lock read as untrusted, field by field, without the password. */
function readLock(lock: unknown): ReadLock {
  const failed = (problem: FolderKeyProblem): ReadLock => ({
    ok: false,
    problem,
  });
  if (lock === undefined || lock === null) return failed('none');
  if (typeof lock !== 'object' || Array.isArray(lock)) {
    return failed('damaged');
  }
  const found = lock as Record<string, unknown>;
  const { format, cost } = found;
  if (!Number.isSafeInteger(format) || (format as number) < 1) {
    return failed('damaged');
  }
  if (format !== LOCK_FORMAT) return failed('newer');
  if (
    !Number.isInteger(cost) ||
    (cost as number) < MIN_COST ||
    (cost as number) > MAX_COST
  ) {
    return failed('damaged');
  }
  const salt = bytesOf(found.salt, SALT_BYTES);
  const iv = bytesOf(found.iv, IV_BYTES);
  const check = bytesOf(found.check, PASSWORD_CHECK_BYTES);
  const fingerprint = bytesOf(found.fingerprint, FINGERPRINT_BYTES);
  const sealed = bytesOf(found.key, FOLDER_KEY_BYTES + TAG_BYTES);
  const sum = bytesOf(found.sum, SUM_BYTES);
  if (!salt || !iv || !check || !fingerprint || !sealed || !sum) {
    return failed('damaged');
  }
  if (
    !timingSafeEqual(sumOf(cost as number, salt, iv, fingerprint, sealed), sum)
  ) {
    return failed('damaged');
  }
  return {
    ok: true,
    cost: cost as number,
    salt,
    iv,
    check,
    fingerprint,
    sealed,
  };
}

/**
 * Opens the lock found in the folder with `password`, for the folder whose
 * id is `folderId`. Never throws: everything read from the folder is
 * untrusted, and what is wrong is said by kind. A wrong password is told
 * from a lock that was changed, cut short or taken from another folder.
 */
export async function unlockFolderKey(
  lock: unknown,
  password: string,
  folderId: string,
): Promise<UnlockedKey> {
  const failed = (problem: FolderKeyProblem): UnlockedKey => ({
    ok: false,
    problem,
  });
  const read = readLock(lock);
  if (!read.ok) return read;
  if (!isFolderId(folderId)) return failed('damaged');
  let keys: Awaited<ReturnType<typeof keysFromPassword>>;
  try {
    keys = await keysFromPassword(password, read.salt, read.cost);
  } catch {
    return failed('damaged');
  }
  const check = checkOf(keys.check);
  if (!timingSafeEqual(check, read.check)) {
    // The lock's own check doesn't match. Either the password is wrong, or
    // the check was changed: the sealing, tied to the check the password
    // gives, opens only in the second case.
    return openSealed(keys.seal, read, check, folderId)
      ? failed('damaged')
      : failed('password');
  }
  const key = openSealed(keys.seal, read, read.check, folderId);
  // The fingerprint is sealed in with the rest, so only the password's
  // holder could have put a wrong one there; it is checked all the same, as
  // a key that isn't the one its fingerprint names would lock files nobody
  // else could open.
  if (!key || !timingSafeEqual(fingerprintOf(key), read.fingerprint)) {
    return failed('damaged');
  }
  return { ok: true, key };
}

/** The key sealed in `read`, opened with `seal` and tied to `check`, or null
 *  if the sealing doesn't open. Never throws. */
function openSealed(
  seal: Buffer,
  read: Extract<ReadLock, { ok: true }>,
  check: Buffer,
  folderId: string,
): Buffer | null {
  try {
    // The tag's length is said, so that a shorter tag could never be taken.
    const decipher = createDecipheriv('aes-256-gcm', seal, read.iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(
      tiedTo(
        LOCK_FORMAT,
        read.cost,
        read.salt,
        read.iv,
        check,
        read.fingerprint,
        folderId,
      ),
    );
    decipher.setAuthTag(read.sealed.subarray(FOLDER_KEY_BYTES));
    return Buffer.concat([
      decipher.update(read.sealed.subarray(0, FOLDER_KEY_BYTES)),
      decipher.final(),
    ]);
  } catch {
    return null;
  }
}

/**
 * Whether `key`, as this Mac keeps it, is the key the folder's lock holds,
 * told without the password. False for a lock that can't be read, or one
 * holding another key, as when the folder was made again elsewhere.
 */
export function keyFitsLock(key: Buffer, lock: unknown): boolean {
  if (key.length !== FOLDER_KEY_BYTES) return false;
  const read = readLock(lock);
  return read.ok && timingSafeEqual(fingerprintOf(key), read.fingerprint);
}
