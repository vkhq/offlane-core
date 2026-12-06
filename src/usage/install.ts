// SPDX-License-Identifier: GPL-3.0-or-later
// The install id: a random number that lets usage be counted per install
// without saying whose it is. It is made when the person turns sharing on,
// from nothing about them or their Mac, and deleted when they turn it off,
// so turning it on again later starts as a stranger.
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { writeTextAtomic } from '../files';

/** The file's name in the usage folder. */
export const INSTALL_FILE = 'install.json';

// A random (version 4) UUID, and nothing else: a file that was changed by
// hand must not put some other text into what is sent.
const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** Whether `value` is an id this file would have made. */
export const isInstallId = (value: unknown): value is string =>
  typeof value === 'string' && UUID_V4.test(value);

/** The id a file's text holds, or null if it holds none that is valid. */
export function parseInstallId(text: string): string | null {
  try {
    const id = (JSON.parse(text) as { id?: unknown } | null)?.id;
    return isInstallId(id) ? id : null;
  } catch {
    return null;
  }
}

/** The id kept in `dir`, or null if there is none. */
export async function readInstallId(dir: string): Promise<string | null> {
  try {
    return parseInstallId(await readFile(path.join(dir, INSTALL_FILE), 'utf8'));
  } catch {
    return null;
  }
}

/** Makes a new id and keeps it in `dir`, in place of any before it. */
export async function newInstallId(
  dir: string,
  make: () => string = randomUUID,
): Promise<string> {
  const id = make();
  if (!isInstallId(id)) throw new Error('Couldn’t make an install id.');
  await mkdir(dir, { recursive: true });
  await writeTextAtomic(path.join(dir, INSTALL_FILE), JSON.stringify({ id }));
  return id;
}

/** The id kept in `dir`, made now if there isn't a valid one. */
export async function ensureInstallId(
  dir: string,
  make: () => string = randomUUID,
): Promise<string> {
  return (await readInstallId(dir)) ?? newInstallId(dir, make);
}

/** Deletes the id. */
export async function removeInstallId(dir: string): Promise<void> {
  await rm(path.join(dir, INSTALL_FILE), { force: true });
}
