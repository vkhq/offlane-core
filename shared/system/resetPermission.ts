// SPDX-License-Identifier: GPL-3.0-or-later
// Reset a Permission: makes an app ask again for the camera or the
// microphone, as `tccutil reset` does as the person's own user. The kind is
// one of a fixed few, and the app is one the launcher found installed,
// passed by its bundle id, checked, as an argument of its own. Screen
// Recording is kept by macOS for every user at once, so resetting it may
// need an administrator: its row opens its setting instead. No Electron,
// Node or React imports.

export const TCCUTIL_FILE = '/usr/bin/tccutil';
export const RESET_LIMIT_MS = 5000;
export const RESET_MAX_BYTES = 64 * 1024;

/** A permission a person may reset. */
export interface Permission {
  id: 'camera' | 'microphone' | 'screen';
  title: string;
  /** What tccutil calls it; none for one only its setting changes. */
  service?: string;
  /** Its part of Privacy & Security. */
  setting: string;
  /** The words in a phrase that name it. */
  words: RegExp;
}

const PRIVACY = 'x-apple.systempreferences:com.apple.preference.security?';

export const PERMISSIONS: readonly Permission[] = [
  {
    id: 'camera',
    title: 'Camera',
    service: 'Camera',
    setting: `${PRIVACY}Privacy_Camera`,
    words: /\b(?:camera|webcam)\b/i,
  },
  {
    id: 'microphone',
    title: 'Microphone',
    service: 'Microphone',
    setting: `${PRIVACY}Privacy_Microphone`,
    words: /\b(?:microphone|mic)\b/i,
  },
  {
    id: 'screen',
    title: 'Screen Recording',
    setting: `${PRIVACY}Privacy_ScreenCapture`,
    words: /\bscreen\b/i,
  },
];

/** The permission a phrase names, if it names one. */
export const permissionOf = (phrase: string): Permission | null =>
  PERMISSIONS.find(({ words }) => words.test(phrase)) ?? null;

/** A bundle id as it may be passed on: never starting with "-". */
export const isResettableId = (id: string): boolean =>
  /^[A-Za-z0-9][A-Za-z0-9.-]{0,254}$/.test(id);

/** tccutil's arguments: one app's, or every app's when there is none. */
export function resetArgs(permission: Permission, bundleId?: string): string[] {
  if (!permission.service) throw new Error('Only its setting changes it');
  if (bundleId === undefined) return ['reset', permission.service];
  if (!isResettableId(bundleId)) throw new Error('Not an app');
  return ['reset', permission.service, bundleId];
}

/** The terminal command a reset stands for, as the footer shows it. */
export const resetCommand = (
  permission: Permission,
  bundleId?: string,
): string => ['tccutil', ...resetArgs(permission, bundleId)].join(' ');

/** An installed app. */
export interface NamedApp {
  name: string;
  bundleId: string;
}

/** The most apps offered for a name. */
export const MAX_RESET_APPS = 5;

/** The apps whose names hold what was typed, those starting with it
 *  first. */
export function appsNamed(
  apps: readonly NamedApp[],
  typed: string,
): NamedApp[] {
  const want = typed.trim().toLowerCase();
  if (want === '') return [];
  return apps
    .filter(
      ({ name, bundleId }) =>
        isResettableId(bundleId) && name.toLowerCase().includes(want),
    )
    .toSorted(
      (a, b) =>
        Number(b.name.toLowerCase().startsWith(want)) -
          Number(a.name.toLowerCase().startsWith(want)) ||
        a.name.localeCompare(b.name),
    )
    .slice(0, MAX_RESET_APPS);
}

/** Every app whose permission can be reset alone, by name: what is offered
 *  when none was named, so that "every app" isn't the only choice. */
export function resettableApps(apps: readonly NamedApp[]): NamedApp[] {
  return apps
    .filter(({ bundleId }) => isResettableId(bundleId))
    .toSorted((a, b) => a.name.localeCompare(b.name));
}
