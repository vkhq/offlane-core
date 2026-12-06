// SPDX-License-Identifier: GPL-3.0-or-later
// How long a tool run took, as one of a few fixed ranges. The exact time
// could tell one run from another, and so hint at the file it worked on;
// a range can't. No Electron, Node or React imports, so the app's pages
// and the unit tests load it.

/** The ranges, shortest first. */
export const DURATIONS = [
  '<1s',
  '1-5s',
  '5-30s',
  '30s-2m',
  '2-10m',
  '10m+',
] as const;

export type Duration = (typeof DURATIONS)[number];

/** Where each range but the last ends, in milliseconds. */
const ENDS = [1_000, 5_000, 30_000, 120_000, 600_000] as const;

/**
 * The range a run of so many milliseconds falls in. A time that isn't a
 * number, or is below nothing (a clock set back mid-run), counts as the
 * shortest, so an answer is always one of the ranges.
 */
export function durationBucket(ms: number): Duration {
  if (typeof ms !== 'number' || !(ms > 0)) return DURATIONS[0];
  const index = ENDS.findIndex((end) => ms < end);
  return DURATIONS[index === -1 ? ENDS.length : index];
}
