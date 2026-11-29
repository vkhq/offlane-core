// Frecency: a score that rises each time an item is used and fades with
// time, so items used often and lately rank higher. Each item keeps one
// [score, time] pair, decayed exactly on read: no buckets, no history.
// No Electron, Node or React imports, so main, the launcher page and the
// unit tests all load it.
import { normalize } from './normalize';

/** [score as of `time`, time in ms]. */
export type Entry = [score: number, time: number];

/** Item id → its entry. */
export type FrecencyTable = Record<string, Entry>;

const DAY = 24 * 60 * 60 * 1000;

/** How long a use takes to count half as much: a week for frecency. */
export const FRECENCY_HALF_LIFE = 7 * DAY;

/** The same for query affinity, which learns more slowly: two weeks. */
export const AFFINITY_HALF_LIFE = 14 * DAY;

/** Entries worth less than this are dropped. */
export const PRUNE_BELOW = 0.01;

/** The most entries a table keeps. */
export const MAX_ENTRIES = 2000;

/** The longest query prefix affinity learns from. */
const MAX_PREFIX = 4;

/** An entry's score at `now`: halved for every half-life since it was set. */
export function valueAt(
  entry: Entry,
  now: number,
  halfLife = FRECENCY_HALF_LIFE,
): number {
  const [score, time] = entry;
  // A time in the future (a clock set back) counts as now, never more.
  const elapsed = Math.max(0, now - time);
  return score * 2 ** (-elapsed / halfLife);
}

/** An entry after a use at `now` worth `weight` (1 for the main action). */
export function bump(
  entry: Entry | undefined,
  now: number,
  weight = 1,
  halfLife = FRECENCY_HALF_LIFE,
): Entry {
  const before = entry ? valueAt(entry, now, halfLife) : 0;
  return [before + weight, now];
}

/**
 * The table without entries worth under 0.01 at `now`, and at most the
 * 2,000 worth most. A new object: the one passed is left as it was.
 */
export function prune(
  table: FrecencyTable,
  now: number,
  halfLife = FRECENCY_HALF_LIFE,
  max = MAX_ENTRIES,
): FrecencyTable {
  const kept = Object.entries(table)
    .map(([id, entry]) => ({ id, entry, value: valueAt(entry, now, halfLife) }))
    .filter(({ value }) => value >= PRUNE_BELOW)
    .sort((a, b) => b.value - a.value)
    .slice(0, max);
  return Object.fromEntries(kept.map(({ id, entry }) => [id, entry]));
}

/**
 * The prefixes of a query that affinity learns from: its normalised text's
 * first 1 to 4 characters. "Compress" gives c, co, com, comp; so typing "c"
 * learns, over time, that it usually means Compress Video.
 */
export function affinityKeys(query: string): string[] {
  const text = normalize(query);
  const keys: string[] = [];
  for (let length = 1; length <= Math.min(MAX_PREFIX, text.length); length++) {
    keys.push(text.slice(0, length));
  }
  return keys;
}

/** Whether a value read from disk is a usable entry. */
export function isEntry(value: unknown): value is Entry {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value.every((part) => typeof part === 'number' && Number.isFinite(part)) &&
    value[0] >= 0
  );
}
