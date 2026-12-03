// SPDX-License-Identifier: GPL-3.0-or-later
// How long a client waits before trying the core again after losing it. The
// core restarts onto each new version and after a crash, so a client simply
// tries again: soon at first, then less often, and never in step with every
// other client that lost it at the same moment. Pure, so the waits can be
// tested without a clock.

/** The first wait, and the longest. */
export const RECONNECT_MIN_MS = 100;
export const RECONNECT_MAX_MS = 2_000;

export type BackoffLimits = { minMs: number; maxMs: number };

/**
 * The wait before try `attempt` (0 for the first try after losing the core).
 * The ceiling doubles from the shortest wait up to the longest; the wait is
 * somewhere in the upper half of it, chosen by `random` (0 to 1), so clients
 * that lost the core together don't all come back at once. Never shorter
 * than the shortest wait or longer than the longest.
 */
export function backoffDelay(
  attempt: number,
  random: number,
  limits: BackoffLimits = { minMs: RECONNECT_MIN_MS, maxMs: RECONNECT_MAX_MS },
): number {
  const { minMs, maxMs } = limits;
  const tries = Number.isFinite(attempt) ? Math.max(0, Math.floor(attempt)) : 0;
  // Capped before it is raised, so a long outage can't overflow the power.
  const ceiling = Math.min(maxMs, minMs * 2 ** Math.min(tries, 30));
  const share = Number.isFinite(random) ? Math.min(1, Math.max(0, random)) : 1;
  const wait = ceiling / 2 + (ceiling / 2) * share;
  return Math.round(Math.min(maxMs, Math.max(minMs, wait)));
}

/** Counts the tries since the core was last reached, and gives each wait. */
export class Backoff {
  readonly #limits: BackoffLimits;
  readonly #random: () => number;
  #attempt = 0;

  constructor(
    limits: Partial<BackoffLimits> = {},
    random: () => number = Math.random,
  ) {
    const minMs = limits.minMs ?? RECONNECT_MIN_MS;
    this.#limits = {
      minMs,
      maxMs: Math.max(minMs, limits.maxMs ?? RECONNECT_MAX_MS),
    };
    this.#random = random;
  }

  /** The wait before the next try. */
  next(): number {
    const wait = backoffDelay(this.#attempt, this.#random(), this.#limits);
    this.#attempt += 1;
    return wait;
  }

  /** The core was reached: the next loss starts from the shortest wait. */
  reset(): void {
    this.#attempt = 0;
  }
}
