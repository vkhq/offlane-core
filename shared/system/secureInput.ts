// SPDX-License-Identifier: GPL-3.0-or-later
// Why Don't My Shortcuts Work: while an app has a password field in front
// of the keyboard, macOS lets no other app see keys, so their shortcuts
// stop. `ioreg` says which process asked for that, as a property list; only
// that one number is ever taken from it, as the rest names the person's
// accounts. The number is of the app that asked, so the app is found by
// going up from it to the first app. Pure: no Electron, Node or React, so
// the core and the unit tests load it.
import type { ProcessInfo } from './processes';

/** What says who holds the keyboard. */
export const IOREG_FILE = '/usr/sbin/ioreg';
export const IOREG_ARGS: readonly string[] = ['-n', 'Root', '-d1', '-a'];

/** How long it may take, and the most it may print. */
export const SECURE_INPUT_LIMIT_MS = 5000;
export const SECURE_INPUT_MAX_BYTES = 4 * 1024 * 1024;

/** The settings offered when nothing holds the keyboard. */
export const KEYBOARD_SETTING =
  'x-apple.systempreferences:com.apple.Keyboard-Settings.extension';
export const ACCESSIBILITY_SETTING =
  'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility';

/** The one key read, and the number that follows it. */
const HOLDER =
  /<key>kCGSSessionSecureInputPID<\/key>\s*<integer>\s*(\d{1,10})\s*<\/integer>/g;

/**
 * The process holding the keyboard for a password, from what `ioreg -a`
 * printed: the first number given for it that is a process's. Null where
 * none is: then the key isn't there at all.
 */
export function readSecureInputPid(plist: string): number | null {
  for (const found of plist.matchAll(HOLDER)) {
    const pid = Number(found[1]);
    if (Number.isSafeInteger(pid) && pid > 0) return pid;
  }
  return null;
}

/** The most steps taken up from a process to its app, so a loop in what
 *  `ps` said can't hold anything up. */
const MAX_STEPS = 32;

/**
 * The process to name and to quit for a number: the app it is, or the
 * first app above it; else the process itself. Null where no process has
 * the number now.
 */
export function holderOf(
  pid: number,
  all: readonly ProcessInfo[],
): ProcessInfo | null {
  const byPid = new Map(all.map((one) => [one.pid, one]));
  const own = byPid.get(pid);
  if (!own) return null;
  let at: ProcessInfo | undefined = own;
  for (let step = 0; at && step < MAX_STEPS; step += 1) {
    if (at.isApp) return at;
    if (at.ppid === at.pid || at.ppid <= 1) break;
    at = byPid.get(at.ppid);
  }
  return own;
}
