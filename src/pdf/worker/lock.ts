// Saves a copy of a PDF that asks for a password, and may limit what it allows.
//
// The copy is encrypted with AES-256, the strongest a PDF can have. Its
// password is the one the person chose, and is never empty. With limits,
// a second password (the owner's, which lifts them) is made at random and
// never kept, so nobody can lift them; without limits it is the same as
// the first. A PDF that already had limits for whoever opened it keeps
// them, so a copy never allows more than the file did.
//
// Before the copy is given its name it is opened again and must ask for a
// password, refuse a wrong one, open with the right one, allow only what
// it should, and have every page it had, each the same size.
//
// No Electron import, so tests load it under plain Node.
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import type { Limits } from '../../../shared/pdf/jobs';
import {
  CHECKED,
  LIMITS_KEPT,
  NO_NEW_PASSWORD,
  keptLimits,
  limitsAny,
  permissionBits,
} from '../../../shared/pdf/lock';
import type { PdfJobResult } from '../messages';
import { type JobWork, WorkFailure } from './context';
import { type EngineDocument, openPdf } from './engine';
import { openWhole } from './room';
import { type Size, sizeOf, verifySaved } from './verify';
import {
  NOT_SAVED,
  SAVE_OPTIONS,
  isOutOfMemory,
  stopIfCancelled,
  tooBigInstead,
  writeBytesChecked,
} from './write';

type PdfDocument = NonNullable<ReturnType<EngineDocument['asPDF']>>;

/** What the new file is called in the job's folder; main names it for the
 *  person. */
const RESULT = 'locked.pdf';

/** A password nobody chose, long enough that it can't be guessed. */
export const randomPassword = () => randomBytes(24).toString('base64url');

/**
 * How the copy is written: as every PDF is, and encrypted. Given as an
 * object, never as a string, so nothing in a password (a comma, a quote)
 * could be read as another option.
 */
export function lockOptions(
  password: string,
  owner: string,
  limits: Limits,
): Record<string, string | number | boolean> {
  return {
    ...SAVE_OPTIONS,
    encrypt: 'aes-256',
    'user-password': password,
    'owner-password': owner,
    permissions: permissionBits(limits),
  };
}

/** What a PDF allows whoever opened it. */
export const allowedIn = (pdf: PdfDocument | EngineDocument): Limits => ({
  print: pdf.hasPermission('print'),
  copy: pdf.hasPermission('copy'),
  edit: pdf.hasPermission('edit'),
});

/** Each page's size as seen, in order. */
export function pageSizes(pdf: PdfDocument, signal: AbortSignal): Size[] {
  const sizes: Size[] = [];
  const count = pdf.countPages();
  for (let index = 0; index < count; index++) {
    if (index % 100 === 0) stopIfCancelled(signal);
    const page = pdf.loadPage(index);
    try {
      sizes.push(sizeOf(page.getBounds()));
    } finally {
      page.destroy();
    }
  }
  return sizes;
}

/** A password that isn't `password`, to see that the file turns it away. */
function wrongFor(password: string): string {
  let wrong = randomPassword();
  while (wrong === password) wrong = randomPassword();
  return wrong;
}

/** What a locked copy must be, beside its pages. */
export interface LockExpected {
  sizes: readonly Size[];
  password: string;
  limits: Limits;
}

/**
 * Opens `file` afresh and throws, with words for the person, unless it is
 * locked as it should be: it asks for a password, turns a wrong one away,
 * opens with `password`, is encrypted with AES-256, allows only what
 * `limits` allows, and has the pages it should.
 */
export async function verifyLocked(
  file: string,
  expected: LockExpected,
): Promise<void> {
  let document;
  try {
    document = await openPdf(await readFile(file));
  } catch (error) {
    if (isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  }
  try {
    const encryption = document.getMetaData('encryption') ?? '';
    const locked =
      document.needsPassword() &&
      /AES/i.test(encryption) &&
      /256/.test(encryption) &&
      document.authenticatePassword(wrongFor(expected.password)) === 0 &&
      document.authenticatePassword(expected.password) !== 0;
    if (!locked) throw new WorkFailure(NOT_SAVED);
    const allowed = allowedIn(document);
    if (
      allowed.print !== expected.limits.print ||
      allowed.copy !== expected.limits.copy ||
      allowed.edit !== expected.limits.edit
    ) {
      throw new WorkFailure(NOT_SAVED);
    }
  } catch (error) {
    if (error instanceof WorkFailure || isOutOfMemory(error)) throw error;
    throw new WorkFailure(NOT_SAVED);
  } finally {
    document.destroy();
  }
  // The pages, as every saved PDF is checked.
  await verifySaved(file, {
    sizes: expected.sizes,
    password: expected.password,
  });
}

export const runLock: JobWork<'lock'> = async (
  job,
  { dir, secrets, signal, progress },
): Promise<PdfJobResult> => {
  const password = secrets.set ?? '';
  // Checked before it came, and again here: a copy that opens with nothing
  // would be locked in name only.
  if (password === '') throw new WorkFailure(NO_NEW_PASSWORD);
  try {
    stopIfCancelled(signal);
    const pdf = await openWhole(job.input, secrets.open?.[0] ?? '');
    let bytes: Uint8Array;
    let sizes: Size[];
    let limits: Limits;
    try {
      limits = keptLimits(job.limits, allowedIn(pdf));
      sizes = pageSizes(pdf, signal);
      progress(20);
      stopIfCancelled(signal);
      const owner = limitsAny(limits) ? randomPassword() : password;
      const buffer = pdf.saveToBuffer(lockOptions(password, owner, limits));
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
    const expected: LockExpected = { sizes, password, limits };
    await writeBytesChecked(
      bytes,
      file,
      (written) => verifyLocked(written, expected),
      signal,
    );
    progress(100);
    const tightened =
      limits.print !== job.limits.print ||
      limits.copy !== job.limits.copy ||
      limits.edit !== job.limits.edit;
    return {
      files: [file],
      note: tightened ? `${CHECKED} ${LIMITS_KEPT}` : CHECKED,
    };
  } catch (error) {
    throw tooBigInstead(error);
  }
};
