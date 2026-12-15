// SPDX-License-Identifier: GPL-3.0-or-later
// This Mac's id, as the Offlane folder names the Mac that uses it. It is made
// at random, kept outside the folder in a small file of the core's own, and
// tied to the machine: the file also holds a fingerprint of the Mac's own
// hardware id. Migration Assistant, or a backup put back on another Mac,
// copies the file with everything else; the new Mac then finds a
// fingerprint that isn't its own, and makes an id of its own, so two Macs
// never take each other for the one using the folder.
//
// The fingerprint is a keyed hash of the hardware id, never the id itself.
// Where the hardware id can't be read now, the id kept is used as it is,
// as a Mac whose id changed on a passing failure would find its own folder
// in use by "another Mac".
//
// No Electron import, so unit tests load it.
import { execFile } from 'node:child_process';
import { createHmac, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import path from 'node:path';

/** The file, in the core's folder for its notes on the Offlane folder. */
export const THIS_MAC_FILE = 'this-mac.json';

const VERSION = 1;
const MAX_FILE_BYTES = 4 * 1024;

/** A Mac's id: a random UUID. */
export const isMacId = (id: unknown): id is string =>
  typeof id === 'string' &&
  /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id);

/** The fingerprint kept of a hardware id. */
export const machineFingerprint = (hardware: string): string =>
  createHmac('sha256', 'offlane this mac')
    .update(hardware)
    .digest('base64url')
    .slice(0, 32);

/** On a Mac, its hardware UUID; null anywhere else, or if it can't be read.
 *  ioreg asks nothing of the person, so it is safe at login. */
export function macHardwareId(): Promise<string | null> {
  if (process.platform !== 'darwin') return Promise.resolve(null);
  return new Promise((resolve) => {
    execFile(
      '/usr/sbin/ioreg',
      ['-rd1', '-c', 'IOPlatformExpertDevice'],
      { timeout: 5_000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(null);
        const found = /"IOPlatformUUID" = "([0-9A-Fa-f-]{36})"/.exec(
          String(stdout),
        );
        resolve(found ? found[1].toUpperCase() : null);
      },
    );
  });
}

/** The file's bytes, or null if there is none or it can't be ours. */
async function readSmall(file: string): Promise<string | null> {
  let handle;
  try {
    // A link in the file's place is never followed.
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > MAX_FILE_BYTES) return null;
    const bytes = await handle.readFile();
    return bytes.length > MAX_FILE_BYTES ? null : bytes.toString('utf8');
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

/** Writes the file whole, readable by this user alone. */
async function writeWhole(dir: string, file: string, text: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    const handle = await open(
      temp,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(text, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, file);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

/**
 * This Mac's id, kept in `dir` (the core's own folder for its notes on the
 * Offlane folder, never the Offlane folder itself, and always given). Made
 * the first time, and made again when the file was copied from another
 * Mac. `hardware` gives the Mac's hardware id; tests pass their own.
 */
export async function thisMacId(
  dir: string,
  hardware: () => Promise<string | null> = macHardwareId,
): Promise<string> {
  const file = path.join(dir, THIS_MAC_FILE);
  const text = await readSmall(file);
  let kept: { id: string; machine: string | null } | null = null;
  if (text !== null) {
    try {
      const found = JSON.parse(text) as Record<string, unknown> | null;
      if (
        found &&
        typeof found === 'object' &&
        found.v === VERSION &&
        isMacId(found.id) &&
        (found.machine === null || typeof found.machine === 'string')
      ) {
        kept = { id: found.id, machine: found.machine };
      }
    } catch {
      // Not whole: a new id is made below, as it would be for no file.
    }
  }
  const machine = await hardware()
    .then((id) => (id ? machineFingerprint(id) : null))
    .catch(() => null);
  if (kept && (machine === null || kept.machine === machine)) return kept.id;
  // Kept without a fingerprint, as when the hardware id couldn't be read
  // before: this is the same Mac, and its fingerprint is added.
  const id = kept && kept.machine === null ? kept.id : randomUUID();
  await writeWhole(
    dir,
    file,
    `${JSON.stringify({ v: VERSION, id, machine })}\n`,
  );
  return id;
}
