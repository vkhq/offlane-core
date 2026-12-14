// SPDX-License-Identifier: GPL-3.0-or-later
// A backup as a file: what it holds as JSON, compressed, and sealed with a
// key made from the person's password. The key comes from scrypt, so that
// each guess at the password costs time and memory, and the sealing is
// AES-256-GCM, so that a file changed by one bit isn't opened. The file's
// start says how its key is made; it is sealed in with the rest, so it can't
// be changed either.
//
// A second key from the same password gives a short check of the password
// itself, so that a wrong password and a damaged file are told apart. It is
// no shortcut to guessing: it takes the same scrypt to try one.
//
// No Electron import, so unit tests can load it.
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
  scrypt,
  timingSafeEqual,
} from 'node:crypto';
import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import { MAX_BACKUP_BYTES } from '../../shared/launcher/backup';

const zip = promisify(gzip);
const unzip = promisify(gunzip);

/** How every backup file starts. */
const MAGIC = Buffer.from('OFFLANE-BACKUP\n');
/** The version of the file's layout, apart from that of what it holds. */
const FORMAT = 1;
const SALT_BYTES = 16;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const CHECK_BYTES = 16;
const KEY_BYTES = 32;
/** Magic, format, scrypt's cost as a power of two, salt, IV, check. */
const HEAD_BYTES = MAGIC.length + 2 + SALT_BYTES + IV_BYTES + CHECK_BYTES;

/** scrypt's cost: 2^15 rounds on 8 blocks, which is 32 MB and a moment. */
const COST = 15;
/** The costs a file may ask for: more would only be a way to hold the Mac
 *  up with a file made for it. */
const MIN_COST = 10;
const MAX_COST = 17;
const BLOCK = 8;

/** The most a backup may come to once it is decompressed. */
const MAX_UNZIPPED = 2 * MAX_BACKUP_BYTES;

/** Why a file couldn't be opened as a backup. */
export type BackupProblem =
  /** It isn't a backup file at all. */
  | 'not-backup'
  /** A newer Offlane made it. */
  | 'newer'
  /** The password isn't the one it was sealed with. */
  | 'password'
  /** It is a backup, and the password is right, but it was changed or cut
   *  short since it was made. */
  | 'damaged';

/** What to say for each. Never anything of the file or the password. */
export const BACKUP_PROBLEMS: Record<BackupProblem, string> = {
  'not-backup': 'That file isn’t an Offlane backup',
  newer: 'That backup was made by a newer version of Offlane',
  password: 'That isn’t the backup’s password',
  damaged: 'That backup is damaged, and can’t be read',
};

export type OpenedBackup =
  | { ok: true; value: unknown }
  | { ok: false; problem: BackupProblem };

/** The two keys a password gives with this salt: one seals, one checks. */
function keysOf(
  password: string,
  salt: Buffer,
  cost: number,
): Promise<{ seal: Buffer; check: Buffer }> {
  return new Promise((resolve, reject) => {
    scrypt(
      password.normalize('NFKC'),
      salt,
      2 * KEY_BYTES,
      { N: 2 ** cost, r: BLOCK, p: 1, maxmem: 256 * 2 ** cost * BLOCK },
      (error, key) => {
        if (error) reject(error);
        else {
          resolve({
            seal: key.subarray(0, KEY_BYTES),
            check: key.subarray(KEY_BYTES),
          });
        }
      },
    );
  });
}

const checkOf = (key: Buffer) =>
  createHmac('sha256', key)
    .update('offlane backup password check')
    .digest()
    .subarray(0, CHECK_BYTES);

/**
 * Seals `value` as a backup file's bytes, with `password`. `cost` is for
 * tests, which have no time for the real one.
 */
export async function sealBackup(
  value: unknown,
  password: string,
  cost = COST,
): Promise<Buffer> {
  const salt = randomBytes(SALT_BYTES);
  const iv = randomBytes(IV_BYTES);
  const keys = await keysOf(password, salt, cost);
  const head = Buffer.concat([
    MAGIC,
    Buffer.of(FORMAT, cost),
    salt,
    iv,
    checkOf(keys.check),
  ]);
  const cipher = createCipheriv('aes-256-gcm', keys.seal, iv);
  cipher.setAAD(head);
  const body = Buffer.concat([
    cipher.update(await zip(JSON.stringify(value))),
    cipher.final(),
  ]);
  return Buffer.concat([head, body, cipher.getAuthTag()]);
}

/**
 * Opens a backup file's bytes with `password`. Never throws: every byte is
 * untrusted, and what is wrong with them is said by kind. What it gives
 * back is whatever JSON was sealed, still to be checked.
 */
export async function openBackup(
  file: Uint8Array,
  password: string,
): Promise<OpenedBackup> {
  const failed = (problem: BackupProblem): OpenedBackup => ({
    ok: false,
    problem,
  });
  const data = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (
    data.length < MAGIC.length + 2 ||
    !data.subarray(0, MAGIC.length).equals(MAGIC)
  ) {
    return failed('not-backup');
  }
  if (data[MAGIC.length] !== FORMAT) return failed('newer');
  const cost = data[MAGIC.length + 1];
  if (
    data.length < HEAD_BYTES + TAG_BYTES ||
    cost < MIN_COST ||
    cost > MAX_COST
  ) {
    return failed('damaged');
  }
  const head = data.subarray(0, HEAD_BYTES);
  let at = MAGIC.length + 2;
  const salt = head.subarray(at, (at += SALT_BYTES));
  const iv = head.subarray(at, (at += IV_BYTES));
  const check = head.subarray(at);
  let keys: Awaited<ReturnType<typeof keysOf>>;
  try {
    keys = await keysOf(password, salt, cost);
  } catch {
    return failed('damaged');
  }
  if (!timingSafeEqual(checkOf(keys.check), check)) return failed('password');
  try {
    // The tag's length is said, though the file always gives 16 bytes, so
    // that a shorter tag could never be taken.
    const decipher = createDecipheriv('aes-256-gcm', keys.seal, iv, {
      authTagLength: TAG_BYTES,
    });
    decipher.setAAD(head);
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const zipped = Buffer.concat([
      decipher.update(data.subarray(HEAD_BYTES, data.length - TAG_BYTES)),
      decipher.final(),
    ]);
    const json = await unzip(zipped, { maxOutputLength: MAX_UNZIPPED });
    return { ok: true, value: JSON.parse(json.toString('utf8')) as unknown };
  } catch {
    return failed('damaged');
  }
}
