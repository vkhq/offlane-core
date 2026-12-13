// SPDX-License-Identifier: GPL-3.0-or-later
// Screenshot in 5 Seconds: how long to wait, and what the picture is called.

/** Waited when no time is typed: long enough to open a menu. */
export const DEFAULT_SCREENSHOT_WAIT = 5;
/** The longest wait taken: past a minute, a timer is what is wanted. */
export const MAX_SCREENSHOT_WAIT = 60;

/** The wait for a phrase's seconds: the typed number where it is within a
 *  minute, else the default. */
export function screenshotWait(seconds: number | undefined): number {
  return seconds !== undefined &&
    Number.isInteger(seconds) &&
    seconds >= 1 &&
    seconds <= MAX_SCREENSHOT_WAIT
    ? seconds
    : DEFAULT_SCREENSHOT_WAIT;
}

/** Whether the typed seconds are more than is taken, so the row can say
 *  that the default is used instead. */
export const waitTooLong = (seconds: number | undefined): boolean =>
  seconds !== undefined && seconds > MAX_SCREENSHOT_WAIT;

const two = (n: number) => String(n).padStart(2, '0');

/** A picture's name as macOS gives its own, in local time: "Screenshot
 *  2026-12-13 at 11.14.05.png", or with " (2)" and on where that is taken. */
export function screenshotName(at: Date, copy = 1): string {
  const day = `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const time = `${two(at.getHours())}.${two(at.getMinutes())}.${two(at.getSeconds())}`;
  return `Screenshot ${day} at ${time}${copy > 1 ? ` (${copy})` : ''}.png`;
}

/** `screencapture`'s arguments: the whole screen after `wait` seconds, as
 *  PNG, into `file`, which must be a full path. */
export function screencaptureArgs(wait: number, file: string): string[] {
  if (!file.startsWith('/')) throw new Error('Not a full path');
  return ['-T', String(screenshotWait(wait)), '-t', 'png', file];
}

/** The row's title for a wait. */
export const screenshotTitle = (wait: number): string =>
  `Screenshot in ${wait} Second${wait === 1 ? '' : 's'}`;
