// SPDX-License-Identifier: GPL-3.0-or-later
// The few figures the speed bench gives for each query: the middle time and
// the time 95 in 100 runs stay under. Pure, so they are tested on known
// numbers.

/** The values, lowest first, leaving the given list as it was. */
const sorted = (values: readonly number[]) => [...values].sort((a, b) => a - b);

/** The middle value; the mean of the two middle ones for an even count.
 *  Null for no values. */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const list = sorted(values);
  const half = Math.floor(list.length / 2);
  return list.length % 2 === 1
    ? (list[half] as number)
    : ((list[half - 1] as number) + (list[half] as number)) / 2;
}

/**
 * The value `share` (0–100) of the runs stay at or under, by the nearest
 * rank: an actual time taken, never one made up between two. Null for no
 * values.
 */
export function percentile(
  values: readonly number[],
  share: number,
): number | null {
  if (values.length === 0) return null;
  if (!(share > 0 && share <= 100)) {
    throw new Error('A percentile is above 0 and at most 100.');
  }
  const list = sorted(values);
  const rank = Math.ceil((share / 100) * list.length);
  return list[Math.min(list.length, Math.max(1, rank)) - 1] as number;
}

/** What is shown for one measure: its middle, 95th percentile and count. */
export interface Spread {
  median: number | null;
  p95: number | null;
  count: number;
}

export function spread(values: readonly number[]): Spread {
  return {
    median: median(values),
    p95: percentile(values, 95),
    count: values.length,
  };
}
