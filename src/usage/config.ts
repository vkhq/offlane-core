// SPDX-License-Identifier: GPL-3.0-or-later
// Where usage sharing sends to: a Google Analytics measurement id and its
// API secret, written into the signed app's resources when it is built and
// kept out of the source. A build without the file (one made from source,
// a development run, a test) has nowhere to send, so sharing isn't
// available in it at all.
//
// Nothing here throws or logs: a failure's text could hold the file's
// contents, the secret among them, so every failure is only "not there".
// No Electron import: the folder is passed in.
import { readFile } from 'node:fs/promises';
import path from 'node:path';

/** The file's name in the app's resources folder. */
export const USAGE_CONFIG_FILE = 'usage.json';

/** The only version of the file this core reads. */
export const USAGE_CONFIG_VERSION = 1;

/** Which property a build sends to: the real one, or the one kept for
 *  trial builds so they stay out of the real numbers. */
export const USAGE_ENVS = ['prod', 'dev'] as const;

export type UsageEnv = (typeof USAGE_ENVS)[number];

export type UsageConfig = {
  measurementId: string;
  apiSecret: string;
  env: UsageEnv;
};

// A file far larger than the few lines it should be is not ours.
const MAX_BYTES = 4096;

// A web stream's id, as Google Analytics writes them.
const MEASUREMENT_ID = /^G-[A-Z0-9]{1,32}$/;

// The secret is opaque to us, but it goes in an address, so anything with
// spaces, control characters or beyond a sane length is refused.
const API_SECRET = /^[\x21-\x7e]{1,128}$/;

const isEnv = (value: unknown): value is UsageEnv =>
  (USAGE_ENVS as readonly unknown[]).includes(value);

/** The file's text as a config, or null for anything but a whole, valid
 *  one. Never throws: a parser's complaint quotes the text it was given. */
export function parseUsageConfig(text: string): UsageConfig | null {
  if (text.length > MAX_BYTES) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const { v, measurementId, apiSecret, env } = raw as Record<string, unknown>;
  if (v !== USAGE_CONFIG_VERSION) return null;
  if (typeof measurementId !== 'string' || !MEASUREMENT_ID.test(measurementId))
    return null;
  if (typeof apiSecret !== 'string' || !API_SECRET.test(apiSecret)) return null;
  if (!isEnv(env)) return null;
  return { measurementId, apiSecret, env };
}

/** The config in `resourcesPath`, or null where there is none to use:
 *  no file, one that can't be read, or one that isn't valid. */
export async function readUsageConfig(
  resourcesPath: string,
): Promise<UsageConfig | null> {
  let text: string;
  try {
    text = await readFile(path.join(resourcesPath, USAGE_CONFIG_FILE), 'utf8');
  } catch {
    return null;
  }
  return parseUsageConfig(text);
}
