// SPDX-License-Identifier: GPL-3.0-or-later
// Bluetooth off while the Mac sleeps: as it goes to sleep, Bluetooth is
// turned off if it was on; as it wakes, it is turned back on, but only if it
// was this that turned it off. What to do at each is decided here; only the
// core's native part can do it. No Electron, Node or React imports, so the
// launcher page, the core and the unit tests all load it.

/** Whether macOS lets Offlane use Bluetooth. 'unknown' when it can't say,
 *  or can't be asked on this Mac. */
export type BluetoothAccess = 'granted' | 'denied' | 'unasked' | 'unknown';

const ACCESS: readonly BluetoothAccess[] = [
  'granted',
  'denied',
  'unasked',
  'unknown',
];

/** What the native part said, made safe: anything else is 'unknown'. */
export const readBluetoothAccess = (value: unknown): BluetoothAccess =>
  ACCESS.find((one) => one === value) ?? 'unknown';

/** Bluetooth's power as the native part read it: on, off, or null where it
 *  can't be read. */
export const readBluetoothPower = (value: unknown): boolean | null =>
  typeof value === 'boolean' ? value : null;

/**
 * Whether to turn Bluetooth off as the Mac goes to sleep: only while this is
 * turned on, macOS allows it, and Bluetooth is on. One that is off, or can't
 * be read, is left alone, so nothing is noted to turn on at wake.
 */
export function offAtSleep(
  on: boolean,
  access: BluetoothAccess,
  power: boolean | null,
): boolean {
  return on && access === 'granted' && power === true;
}

/** What to do as the Mac wakes: turn Bluetooth back on, forget it, or try
 *  again in a moment because it can't be read yet. */
export type WakeStep = 'turn-on' | 'forget' | 'wait';

/**
 * What to do as the Mac wakes, or a moment after. Nothing is turned on that
 * this didn't turn off. One turned on meanwhile is the person's, and is
 * forgotten; so is one macOS no longer lets Offlane switch.
 */
export function stepAtWake(
  turnedOff: boolean,
  access: BluetoothAccess,
  power: boolean | null,
): WakeStep | null {
  if (!turnedOff) return null;
  if (access !== 'granted' || power === true) return 'forget';
  return power === false ? 'turn-on' : 'wait';
}

/** How long after waking each further try to turn Bluetooth back on waits,
 *  in milliseconds: its controller may take a moment to come back. */
export const WAKE_RETRIES_MS = [2_000, 5_000, 15_000] as const;

/** How it stands, for its row in Settings: what macOS hasn't allowed, and
 *  why it can't work on this Mac, if it can't. */
export interface BluetoothSleepStatus {
  /** The permissions it needs that macOS hasn't given. */
  missing: 'bluetooth'[];
  /** Why it can't work here, in a plain sentence. */
  problem?: string;
}

/** The sentence shown, and the error given, where this Mac can't switch
 *  Bluetooth. */
export const CANT_SWITCH = 'Bluetooth can’t be switched on this Mac';

/**
 * How it stands. `canSwitch` is whether the native part has the call that
 * switches Bluetooth; it may be missing in a macOS update. Only once it is
 * turned on is anything said: off, it needs nothing.
 */
export function bluetoothSleepStatus(
  on: boolean,
  access: BluetoothAccess,
  canSwitch: boolean,
): BluetoothSleepStatus {
  if (!on) return { missing: [] };
  if (!canSwitch || access === 'unknown') {
    return { missing: [], problem: CANT_SWITCH };
  }
  return { missing: access === 'granted' ? [] : ['bluetooth'] };
}
