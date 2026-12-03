// Saves a copy of a locked PDF that opens without its password.
//
// The PDF is opened with the password given, which unlocks it if it needs
// one, and is tried as its owner password too. The copy is written with no
// encryption at all, so it has neither a password nor limits. Its limits
// go only when the owner password was given, or the person said the PDF
// is theirs to change; otherwise a copy of a locked PDF keeps them, written
// with no password to open it and an owner password nobody keeps, and a PDF
// that only had limits is left as it was, saying why.
//
// Nothing is guessed: the one password given is the only one tried.
//
// Before the copy is given its name it is opened again and must need no
// password, allow what it should, and have every page it had, each the
// same size.
//
// No Electron import, so tests load it under plain Node.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Limits } from '../../../shared/pdf/jobs';
import { limitsAny, permissionBits } from '../../../shared/pdf/lock';
import {
  CHECKED_NO_LIMITS,
  CHECKED_OPENS,
  LIMITS_STAYED,
  NEEDS_OWNER,
  NOTHING_TO_REMOVE,
  NOT_OWNER,
} from '../../../shared/pdf/unlock';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { openPdf } from './engine';
import { allowedIn, pageSizes, randomPassword } from './lock';
import { openWhole } from './room';
import { type Size, verifySaved } from './verify';
import {
  NOT_SAVED,
  SAVE_OPTIONS,
  isOutOfMemory,
  stopIfCancelled,
  tooBigInstead,
  writeBytesChecked,
} from './write';

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'unlocked.pdf';

/** What the engine says of a PDF with no encryption. */
const NOT_ENCRYPTED = 'None';

/** The bit `authenticatePassword` sets when the owner password was given. */
const OWNER = 4;

/**
 * How the copy is written: as every PDF is, and with no encryption, or,
 * to keep `kept`, encrypted with no password to open it and an owner
 * password nobody holds. Given as an object, so nothing in a password can
 * be read as another option.
 */
export function unlockOptions(
  kept: Limits | null,
): Record<string, string | number | boolean> {
  if (!kept) return { ...SAVE_OPTIONS, encrypt: 'none' };
  return {
    ...SAVE_OPTIONS,
    encrypt: 'aes-256',
    'user-password': '',
    'owner-password': randomPassword(),
    permissions: permissionBits(kept),
  };
}

/** What an unlocked copy must be, beside its pages. */
export interface UnlockExpected {
  sizes: readonly Size[];
  /** The limits it keeps, or null for none at all. */
  kept: Limits | null;
}

/**
 * Opens `file` afresh and throws, with words for the person, unless it
 * opens without a password, allows what it should (everything, unless
 * `kept`), is not encrypted when it keeps nothing, and has the pages it
 * should.
 */
export async function verifyUnlocked(
  file: string,
  expected: UnlockExpected,
): Promise<void> {
  let document;
  try {
    document = await openPdf(await readFile(file));
  } catch (error) {
    if (isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  }
  try {
    if (document.needsPassword()) throw new WorkFailure(NOT_SAVED);
    const encryption = document.getMetaData('encryption') ?? '';
    if (!expected.kept && encryption !== NOT_ENCRYPTED) {
      throw new WorkFailure(NOT_SAVED);
    }
    const allowed = allowedIn(document);
    const should = expected.kept ?? { print: true, copy: true, edit: true };
    if (
      allowed.print !== should.print ||
      allowed.copy !== should.copy ||
      allowed.edit !== should.edit
    ) {
      throw new WorkFailure(NOT_SAVED);
    }
  } catch (error) {
    if (error instanceof WorkFailure || isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  } finally {
    document.destroy();
  }
  await verifySaved(file, { sizes: expected.sizes, password: '' });
}

export const runUnlock: JobWork<'unlock'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.open?.[0] ?? '';
  try {
    stopIfCancelled(signal);
    const pdf = await openWhole(job.input, password);
    let bytes: Uint8Array;
    let sizes: Size[];
    let kept: Limits | null;
    let asked: boolean;
    try {
      if (pdf.getMetaData('encryption') === NOT_ENCRYPTED) {
        throw new WorkFailure(NOTHING_TO_REMOVE);
      }
      // Still true once unlocked: it says whether a password was needed.
      asked = pdf.needsPassword();
      // Given the owner password, the engine allows everything from here.
      const owner =
        password !== '' && (pdf.authenticatePassword(password) & OWNER) !== 0;
      const had = allowedIn(pdf);
      const lifts = owner || job.mine === true || !limitsAny(had);
      if (!lifts && !asked) {
        // Only limits, and they stay: there is nothing it may remove.
        throw new WorkFailure(password === '' ? NEEDS_OWNER : NOT_OWNER);
      }
      kept = lifts ? null : had;
      sizes = pageSizes(pdf, signal);
      progress(20);
      stopIfCancelled(signal);
      const buffer = pdf.saveToBuffer(unlockOptions(kept));
      try {
        // A copy of the engine's bytes, as its memory may move once
        // anything else runs in it.
        bytes = buffer.asUint8Array().slice();
      } finally {
        buffer.destroy();
      }
    } finally {
      pdf.destroy();
    }
    progress(60);
    const file = path.join(dir, RESULT);
    const expected: UnlockExpected = { sizes, kept };
    await writeBytesChecked(
      bytes,
      file,
      (written) => verifyUnlocked(written, expected),
      signal,
    );
    progress(100);
    return {
      files: [file],
      note: kept
        ? `${CHECKED_OPENS} ${LIMITS_STAYED}`
        : asked
          ? CHECKED_OPENS
          : CHECKED_NO_LIMITS,
    };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
