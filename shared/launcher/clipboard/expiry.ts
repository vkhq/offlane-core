// SPDX-License-Identifier: GPL-3.0-or-later
// Clipboard expiry's decisions: after how long the clipboard can be emptied,
// and how long is left to wait. No Electron, Node or React imports, so the
// core, the app's pages and the unit tests all load it.

/** After how many minutes the clipboard is emptied, as Settings › Launcher
 *  offers; 0 is never. */
export const EXPIRY_MINUTES = [0, 1, 5, 15, 60] as const;
export type ExpiryMinutes = (typeof EXPIRY_MINUTES)[number];

export const isExpiryMinutes = (value: unknown): value is ExpiryMinutes =>
  EXPIRY_MINUTES.includes(value as ExpiryMinutes);

/** How long after a try that couldn't be made the next one is. */
export const EXPIRY_RETRY_MS = 60_000;

/** What clipboard expiry knows when it decides. */
export interface ExpiryState {
  /** The setting: after how many minutes, 0 for never. */
  minutes: ExpiryMinutes;
  /** When the last copy was seen; null if there is nothing to empty. */
  seenAt: number | null;
  /** Emptying came due and couldn't be done then. */
  late: boolean;
}

/**
 * How long to wait before the clipboard is emptied, from `now`: 0 once it
 * is due, and null if nothing is to be waited for. One that is late is
 * tried again in a minute. A clock that was moved back never makes the
 * wait longer than the setting.
 */
export function expiryWait(
  { minutes, seenAt, late }: ExpiryState,
  now: number,
): number | null {
  if (seenAt === null) return null;
  if (late) return EXPIRY_RETRY_MS;
  if (minutes === 0) return null;
  const whole = minutes * 60_000;
  return Math.min(whole, Math.max(0, seenAt + whole - now));
}
