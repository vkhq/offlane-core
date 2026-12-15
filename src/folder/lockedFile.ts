// SPDX-License-Identifier: GPL-3.0-or-later
// One locked file in the Offlane folder: one item's bytes, sealed with the
// folder's key (see key.ts) by AES-256-GCM, so that a file changed by one
// bit isn't opened.
//
// The file's start says, readable without the key, the form of what it
// holds and the oldest form a reader must know to use it, then how it was
// sealed. Those two numbers come first and stay where they are whatever the
// sealing, so an Offlane that knows neither the sealing nor the form can
// still tell that a newer one wrote it. All of the start is sealed in with
// the rest, so none of it can be changed.
//
// Each file is tied to its kind and id, which aren't written in it but are
// given when it is opened, from the place it was found in. So a file can't
// be put in the place of another, and two can't be swapped, by anyone
// without the key.
//
// What is sealed is the caller's bytes as they are. No Electron import, so
// unit tests can load it.
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

import type { LockedFileProblem } from '../../shared/folder/password';
import { FOLDER_KEY_BYTES } from './key';

/** How every locked file starts. */
const MAGIC = Buffer.from('OFFLANE-LOCKED\n');
/** How it is sealed: raised only if that ever has to change. */
const SEALING = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Magic, form, oldest form, sealing. The same for every sealing. */
const NUMBERS_BYTES = MAGIC.length + 4 + 4 + 1;
/** And the IV, for this sealing. */
const HEAD_BYTES = NUMBERS_BYTES + IV_BYTES;

/** The largest locked file that is opened: a day of History, with its
 *  pictures made smaller, or a Pad picture, is far less. */
export const MAX_LOCKED_BYTES = 64 * 1024 * 1024;
/** The most a kind or an id may come to, in UTF-8. */
const MAX_NAME_BYTES = 255;
/** The largest form a file may say it has. */
const MAX_FORM = 0xffff_ffff;

/** Which item a locked file is: what it is tied to. */
export type LockedName = { kind: string; id: string };

/** What the start of a locked file says, read without the key. */
export type LockedNumbers = {
  /** The form of what it holds. */
  format: number;
  /** The oldest form a reader must know to use it. */
  needs: number;
};

export type PeekedLocked =
  | ({ ok: true; sealing: number } & LockedNumbers)
  | { ok: false; problem: LockedFileProblem };

export type OpenedLocked =
  | ({ ok: true; content: Buffer } & LockedNumbers)
  | { ok: false; problem: LockedFileProblem };

const isForm = (value: number): boolean =>
  Number.isInteger(value) && value >= 1 && value <= MAX_FORM;

/** A kind or an id as bytes; null for one that can't name a file. */
function nameBytes(name: unknown): Buffer | null {
  if (typeof name !== 'string' || name.length === 0) return null;
  const bytes = Buffer.from(name, 'utf8');
  return bytes.length <= MAX_NAME_BYTES ? bytes : null;
}

/** The bytes a file is tied to: its whole start, then its kind and id, each
 *  after its length, so that no two pairs give the same bytes. */
function tiedTo(head: Buffer, kind: Buffer, id: Buffer): Buffer {
  const length = (bytes: Buffer) => Buffer.of(bytes.length >> 8, bytes.length);
  return Buffer.concat([head, length(kind), kind, length(id), id]);
}

/**
 * Seals `content` as the locked file of one item, with the folder's `key`.
 * Throws only for what the caller got wrong: a key, a name or a form that
 * isn't one, or more than a locked file may hold.
 */
export function lockFile(
  content: Uint8Array,
  key: Buffer,
  name: LockedName,
  numbers: LockedNumbers,
): Buffer {
  const kind = nameBytes(name.kind);
  const id = nameBytes(name.id);
  if (key.length !== FOLDER_KEY_BYTES) throw new Error('Not a folder key.');
  if (!kind || !id) throw new Error('Not a name a locked file can have.');
  const { format, needs } = numbers;
  if (!isForm(format) || !isForm(needs) || needs > format) {
    throw new Error('Not a form a locked file can have.');
  }
  if (content.byteLength > MAX_LOCKED_BYTES - HEAD_BYTES - TAG_BYTES) {
    throw new Error('Too much for one locked file.');
  }
  const head = Buffer.alloc(HEAD_BYTES);
  MAGIC.copy(head);
  let at = head.writeUInt32BE(format, MAGIC.length);
  at = head.writeUInt32BE(needs, at);
  at = head.writeUInt8(SEALING, at);
  randomBytes(IV_BYTES).copy(head, at);
  const cipher = createCipheriv(
    'aes-256-gcm',
    key,
    head.subarray(NUMBERS_BYTES),
  );
  cipher.setAAD(tiedTo(head, kind, id));
  return Buffer.concat([
    head,
    cipher.update(content),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
}

/**
 * What a locked file's start says, without the key: its form, the oldest
 * form a reader must know, and how it was sealed. Never throws. Nothing
 * here is to be trusted until the file is opened, as anyone may write it;
 * it is only what lets a folder say how many things need a newer Offlane.
 */
export function peekLocked(file: Uint8Array): PeekedLocked {
  const data = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (
    data.length < MAGIC.length ||
    !data.subarray(0, MAGIC.length).equals(MAGIC)
  ) {
    return { ok: false, problem: 'not-locked' };
  }
  if (data.length < NUMBERS_BYTES || data.length > MAX_LOCKED_BYTES) {
    return { ok: false, problem: 'damaged' };
  }
  const format = data.readUInt32BE(MAGIC.length);
  const needs = data.readUInt32BE(MAGIC.length + 4);
  const sealing = data.readUInt8(MAGIC.length + 8);
  if (!isForm(format) || !isForm(needs) || needs > format || sealing < 1) {
    return { ok: false, problem: 'damaged' };
  }
  return { ok: true, sealing, format, needs };
}

/**
 * Opens a locked file's bytes with the folder's `key`, as the item `name`
 * says, which comes from where the file was found and never from the file.
 * Never throws: every byte is untrusted. A file that was changed, cut
 * short, sealed with another key or moved from another item's place is
 * `damaged`; one sealed in a way this Offlane doesn't know is `newer`. The
 * form it holds is said, still to be checked by the caller against the
 * forms it knows.
 */
export function openLocked(
  file: Uint8Array,
  key: Buffer,
  name: LockedName,
): OpenedLocked {
  const peeked = peekLocked(file);
  if (!peeked.ok) return peeked;
  if (peeked.sealing !== SEALING) return { ok: false, problem: 'newer' };
  const damaged: OpenedLocked = { ok: false, problem: 'damaged' };
  const kind = nameBytes(name.kind);
  const id = nameBytes(name.id);
  const data = Buffer.from(file.buffer, file.byteOffset, file.byteLength);
  if (
    !kind ||
    !id ||
    key.length !== FOLDER_KEY_BYTES ||
    data.length < HEAD_BYTES + TAG_BYTES
  ) {
    return damaged;
  }
  const head = data.subarray(0, HEAD_BYTES);
  try {
    // The tag's length is said, so that a shorter tag could never be taken.
    const decipher = createDecipheriv(
      'aes-256-gcm',
      key,
      head.subarray(NUMBERS_BYTES),
      { authTagLength: TAG_BYTES },
    );
    decipher.setAAD(tiedTo(head, kind, id));
    decipher.setAuthTag(data.subarray(data.length - TAG_BYTES));
    const content = Buffer.concat([
      decipher.update(data.subarray(HEAD_BYTES, data.length - TAG_BYTES)),
      decipher.final(),
    ]);
    return { ok: true, content, format: peeked.format, needs: peeked.needs };
  } catch {
    return damaged;
  }
}
