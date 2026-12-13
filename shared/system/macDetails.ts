// SPDX-License-Identifier: GPL-3.0-or-later
// Mac Details: which macOS, chip and memory the Mac has, read at once in
// the core, and its model and serial number, read from macOS's
// `system_profiler` only once that row is run. Only these are kept of what
// it prints: none of its other ids. Pure: what was read is passed in, so
// tests read fixed text. No Electron, Node or React imports.

/** Where macOS says its own version. */
export const SYSTEM_VERSION_FILE =
  '/System/Library/CoreServices/SystemVersion.plist';

/** What the details are read from, once asked for. */
export const HARDWARE_FILE = '/usr/sbin/system_profiler';
export const HARDWARE_ARGS = ['SPHardwareDataType', '-json'] as const;
export const HARDWARE_LIMIT_MS = 15_000;
export const HARDWARE_MAX_BYTES = 1024 * 1024;

/** macOS's version and build. */
export interface SystemVersion {
  version: string;
  build: string | null;
}

/** A plist's string for a key, if it reads as a version or a build. */
function plistString(text: string, key: string): string | null {
  const found = new RegExp(
    `<key>${key}</key>\\s*<string>([0-9A-Za-z.]{1,20})</string>`,
  ).exec(text);
  return found ? found[1] : null;
}

/** macOS's version, from SystemVersion.plist; null if it isn't there. */
export function readSystemVersion(text: string): SystemVersion | null {
  const version = plistString(text, 'ProductVersion');
  if (version === null || !/^\d+(?:\.\d+){0,2}$/.test(version)) return null;
  return { version, build: plistString(text, 'ProductBuildVersion') };
}

/** Memory as the Mac sells it: "16 GB", in powers of 1024. */
export function memoryText(bytes: number): string {
  const gb = bytes / 1024 ** 3;
  return gb >= 1
    ? `${Math.round(gb)} GB`
    : `${Math.round(bytes / 1024 ** 2)} MB`;
}

/** The details system_profiler gives, in the order shown. */
const HARDWARE_KEYS: readonly [key: string, label: string][] = [
  ['machine_name', 'Model'],
  ['machine_model', 'Model Identifier'],
  ['model_number', 'Model Number'],
  ['chip_type', 'Chip'],
  ['cpu_type', 'Processor'],
  ['physical_memory', 'Memory'],
  ['serial_number', 'Serial Number'],
];

/** A value system_profiler gives, if it reads as one: a few plain words. */
const plain = (value: unknown): string | null =>
  typeof value === 'string' && /^[\p{L}\p{N} ,.()/+-]{1,60}$/u.test(value)
    ? value
    : null;

/**
 * The Mac's details, from what `system_profiler SPHardwareDataType -json`
 * printed, a line each; empty where it isn't that.
 */
export function readHardware(text: string): { label: string; value: string }[] {
  let read: unknown;
  try {
    read = JSON.parse(text);
  } catch {
    return [];
  }
  const list = (read as { SPHardwareDataType?: unknown } | null)
    ?.SPHardwareDataType;
  const first: unknown = Array.isArray(list) ? list[0] : null;
  if (!first || typeof first !== 'object') return [];
  const found = first as Record<string, unknown>;
  return HARDWARE_KEYS.flatMap(([key, label]) => {
    const value = plain(found[key]);
    return value === null ? [] : [{ label, value }];
  });
}
