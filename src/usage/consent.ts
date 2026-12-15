// SPDX-License-Identifier: GPL-3.0-or-later
// Whether the person said yes to sharing anonymous usage data, and whether
// they were asked. Sharing is off until they turn it on, and the answer is
// the only thing kept while it is off: turning it off deletes everything
// else in the usage folder, whatever it is, so nothing waits there to be
// sent later and the old install id is gone for good.
//
// The answer is written before anything is deleted and after the id is
// made, so a crash part way leaves sharing off, and `tidyUsage` at the next
// start finishes the clearing.
import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';

import { writeTextAtomic } from '../files';
import { HELD_CHANGE, isAsideOf, openKept } from '../storage/kept';
import { newInstallId } from './install';

/** The usage folder's name in the core's data folder. */
export const USAGE_FOLDER = 'usage';

/** The file's name in the usage folder. */
export const CONSENT_FILE = 'consent.json';

export type Consent = {
  /** The person turned sharing on. */
  on: boolean;
  /** The question was answered, either way, and isn't put again. */
  asked: boolean;
};

/** How a new install starts, and what an unreadable answer counts as. */
export const NO_CONSENT: Consent = { on: false, asked: false };

/** Where the usage folder is under the core's data folder. */
export const usageDir = (dataRoot: string): string =>
  path.join(dataRoot, USAGE_FOLDER);

/** The answer a file's text holds. Only a literal `true` counts as yes:
 *  anything missing, damaged or of another type is no. */
export function parseConsent(text: string): Consent {
  try {
    return consentOf(JSON.parse(text));
  } catch {
    return { ...NO_CONSENT };
  }
}

/** The answer a file's contents hold, as parseConsent. */
function consentOf(raw: unknown): Consent {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { ...NO_CONSENT };
  }
  const { on, asked } = raw as Record<string, unknown>;
  // Saying yes answers the question, whatever the file says of `asked`.
  return { on: on === true, asked: on === true || asked === true };
}

/** What a file in a newer form counts as: no, and not asked again, as the
 *  answer can't be kept until Offlane is updated. */
const NEWER_CONSENT: Consent = { on: false, asked: true };

/** The answer kept in `dir`; no, and not asked, where there is none. One
 *  that can't be read is set aside; one in a newer form is left as it is. */
export async function readConsent(dir: string): Promise<Consent> {
  const opened = await openKept(path.join(dir, CONSENT_FILE));
  if (opened.state === 'held') return { ...NEWER_CONSENT };
  if (opened.state !== 'read') return { ...NO_CONSENT };
  return consentOf(opened.value);
}

/** Whether the answer in `dir` is to be left as it is. */
const consentHeld = async (dir: string) =>
  (await openKept(path.join(dir, CONSENT_FILE))).state === 'held';

/** Keeps the answer, unless the file is to be left as it is. */
async function writeConsent(dir: string, consent: Consent): Promise<void> {
  if (await consentHeld(dir)) return;
  await mkdir(dir, { recursive: true });
  await writeTextAtomic(
    path.join(dir, CONSENT_FILE),
    JSON.stringify({ on: consent.on, asked: consent.asked }),
  );
}

/** Deletes everything in `dir` except the answer and any copy of it set
 *  aside as it couldn't be read, which both stay: the install id, events
 *  waiting to be sent, the list of those sent, and whatever else a newer
 *  version or a crash left there, as clearing is the person's to ask.
 *  Each is tried even if one fails, and the first failure is thrown. */
export async function clearUsageData(dir: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  let failure: unknown = null;
  for (const name of names) {
    if (name === CONSENT_FILE || isAsideOf(name, CONSENT_FILE)) continue;
    try {
      await rm(path.join(dir, name), { recursive: true, force: true });
    } catch (error) {
      failure ??= error;
    }
  }
  if (failure) throw failure;
}

/** Turns sharing on: makes a new install id, then keeps the yes. Gives the
 *  id, which is what the first event is sent under. */
export async function turnUsageOn(
  dir: string,
  make?: () => string,
): Promise<{ consent: Consent; installId: string }> {
  // Nothing is sent on an answer that couldn't be kept.
  if (await consentHeld(dir)) throw new Error(HELD_CHANGE);
  const installId = await newInstallId(dir, make);
  const consent: Consent = { on: true, asked: true };
  await writeConsent(dir, consent);
  return { consent, installId };
}

/** Turns sharing off: keeps the no, then deletes everything else. */
export async function turnUsageOff(dir: string): Promise<Consent> {
  const consent: Consent = { on: false, asked: true };
  await writeConsent(dir, consent);
  await clearUsageData(dir);
  return consent;
}

/** Notes that the question was answered without sharing being turned on,
 *  so it isn't put again. Leaves sharing as it is. */
export async function markUsageAsked(dir: string): Promise<Consent> {
  const before = await readConsent(dir);
  if (before.asked) return before;
  const consent: Consent = { on: before.on, asked: true };
  await writeConsent(dir, consent);
  return consent;
}

/** At start: the answer, with anything that shouldn't be there while
 *  sharing is off deleted (a turning off that a crash cut short). A
 *  deletion that fails is tried again at the next start; it never stops
 *  the core starting, and nothing is sent while the answer is no. */
export async function tidyUsage(dir: string): Promise<Consent> {
  const consent = await readConsent(dir);
  if (!consent.on) await clearUsageData(dir).catch(() => {});
  return consent;
}

/** Erase All: the whole folder goes, the answer with it, so the app is as
 *  it was when new and the question is put again. */
export async function eraseUsage(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true });
}
