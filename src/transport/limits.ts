// SPDX-License-Identifier: GPL-3.0-or-later
// How much any one client may ask of the core, so that no program on the
// Mac, and no AI app talked into it, can wear the core down for everyone
// else. Limits that need only one connection's own state (its frames, its
// calls at once, its time to say hello) are kept where that state is; the
// ones here span connections: a grant's connections and calls together,
// and the failed hellos of one process. Everything here is decided by plain
// functions of the counts and the time, so each limit is tested on its own.

import type { Principal } from '../../shared/core/principal';
import type { ToolJobStatus } from '../../shared/tools';

/** Connections one grant may have open at once. */
export const MAX_GRANT_CONNECTIONS = 8;

/** Failed hellos one process may make in `FAILED_HELLO_WINDOW_MS`. */
export const MAX_FAILED_HELLOS = 3;

/** The time over which failed hellos are counted. */
export const FAILED_HELLO_WINDOW_MS = 60_000;

/** How long a process that failed too often is turned away. */
export const HELLO_REFUSED_MS = 60_000;

/** Calls a grant may make each second, across all its connections. */
export const GRANT_CALLS_PER_SECOND = 30;

/** Calls a grant may make at once after a quiet spell. */
export const GRANT_CALL_BURST = 60;

/** Jobs a grant may have queued or running at once. */
export const MAX_GRANT_JOBS = 8;

/** The most text, in UTF-8 bytes, one call gives back to a grant. */
export const MAX_GRANT_TEXT_BYTES = 200 * 1024;

/**
 * Processes whose failed hellos are remembered at once. Past this the
 * oldest that aren't being turned away are let go, so a flood of short-lived
 * processes can't grow the table without end.
 */
const MAX_TRACKED_PEERS = 1_024;

/** Grants whose call allowance is remembered while they have no connection. */
const MAX_IDLE_BUCKETS = 256;

/** How often a grant calling too fast is written to the audit log. */
export const TOO_FAST_NOTED_EVERY_MS = 1_000;

/** The time, in milliseconds, from a clock that never goes back. */
export type Clock = () => number;

const monotonic: Clock = () => performance.now();

/**
 * A token bucket: it holds up to `burst` calls, refills at `perSecond`, and
 * each call takes one. It starts full, so a client that has been quiet may
 * make a short burst, but never more than `perSecond` on average.
 */
export class TokenBucket {
  readonly #perMs: number;
  readonly #burst: number;
  readonly #now: Clock;
  #tokens: number;
  #at: number;

  constructor(perSecond: number, burst: number, now: Clock = monotonic) {
    this.#perMs = perSecond / 1_000;
    this.#burst = burst;
    this.#now = now;
    this.#tokens = burst;
    this.#at = now();
  }

  #refill() {
    const now = this.#now();
    // A clock that seems to go back gives nothing, rather than a negative
    // refill that would lock the client out.
    const elapsed = Math.max(0, now - this.#at);
    this.#tokens = Math.min(this.#burst, this.#tokens + elapsed * this.#perMs);
    this.#at = now;
  }

  /** Takes one call's token. False, taking nothing, when there is none. */
  take(): boolean {
    this.#refill();
    if (this.#tokens < 1) return false;
    this.#tokens -= 1;
    return true;
  }

  /** Whether it has refilled completely, so forgetting it changes nothing. */
  get full(): boolean {
    this.#refill();
    return this.#tokens >= this.#burst;
  }
}

type FailedHellos = {
  /** When each failure still inside the window happened. */
  failures: number[];
  /** Until when the process is turned away, or 0. */
  refusedUntil: number;
};

export type LimitsOptions = {
  maxGrantConnections?: number;
  maxFailedHellos?: number;
  failedHelloWindowMs?: number;
  helloRefusedMs?: number;
  grantCallsPerSecond?: number;
  grantCallBurst?: number;
  /** For tests: the time now, from a clock that never goes back. */
  now?: Clock;
};

/**
 * The limits that span connections, for one core. One instance serves every
 * connection, so a grant's eight connections share one allowance of calls
 * and a process can't reset its failures by opening a new connection.
 */
export class Limits {
  readonly #maxGrantConnections: number;
  readonly #maxFailedHellos: number;
  readonly #failedHelloWindowMs: number;
  readonly #helloRefusedMs: number;
  readonly #perSecond: number;
  readonly #burst: number;
  readonly #now: Clock;
  readonly #peers = new Map<number, FailedHellos>();
  readonly #connections = new Map<string, Set<string>>();
  readonly #buckets = new Map<string, TokenBucket>();
  /** When each grant's calling too fast was last written down. */
  readonly #tooFastNoted = new Map<string, number>();

  constructor(options: LimitsOptions = {}) {
    this.#maxGrantConnections =
      options.maxGrantConnections ?? MAX_GRANT_CONNECTIONS;
    this.#maxFailedHellos = options.maxFailedHellos ?? MAX_FAILED_HELLOS;
    this.#failedHelloWindowMs =
      options.failedHelloWindowMs ?? FAILED_HELLO_WINDOW_MS;
    this.#helloRefusedMs = options.helloRefusedMs ?? HELLO_REFUSED_MS;
    this.#perSecond = options.grantCallsPerSecond ?? GRANT_CALLS_PER_SECOND;
    this.#burst = options.grantCallBurst ?? GRANT_CALL_BURST;
    this.#now = options.now ?? monotonic;
  }

  /**
   * Whether a process is turned away now, for having failed to say hello
   * too often. A pid names a process only while it lives, so the worst a
   * reused pid meets is a minute's wait, never more access.
   */
  helloRefused(pid: number): boolean {
    const entry = this.#peers.get(pid);
    if (!entry) return false;
    const now = this.#now();
    if (entry.refusedUntil > now) return true;
    if (entry.refusedUntil !== 0) {
      // The minute is up: the process starts again with a clean slate.
      this.#peers.delete(pid);
    }
    return false;
  }

  /**
   * Counts a failed hello from a process: refused, or not said in time. The
   * failure that reaches the limit turns the process away for a while.
   */
  helloFailed(pid: number): void {
    const now = this.#now();
    const entry = this.#peers.get(pid) ?? { failures: [], refusedUntil: 0 };
    if (entry.refusedUntil > now) return;
    entry.refusedUntil = 0;
    entry.failures = entry.failures.filter(
      (at) => now - at < this.#failedHelloWindowMs,
    );
    entry.failures.push(now);
    if (entry.failures.length >= this.#maxFailedHellos) {
      entry.failures = [];
      entry.refusedUntil = now + this.#helloRefusedMs;
    }
    // Moved to the end, so the table's order is the order of last failure.
    this.#peers.delete(pid);
    this.#peers.set(pid, entry);
    this.#forgetPeers(now);
  }

  #forgetPeers(now: number) {
    if (this.#peers.size <= MAX_TRACKED_PEERS) return;
    for (const [pid, entry] of this.#peers) {
      const stale =
        entry.refusedUntil <= now &&
        entry.failures.every((at) => now - at >= this.#failedHelloWindowMs);
      if (stale) this.#peers.delete(pid);
    }
    // Still too many: the oldest that aren't turned away go first, so no
    // number of other processes can lift a refusal early.
    for (const [pid, entry] of this.#peers) {
      if (this.#peers.size <= MAX_TRACKED_PEERS) return;
      if (entry.refusedUntil <= now) this.#peers.delete(pid);
    }
  }

  /** Processes whose failures are remembered now, for tests. */
  get trackedPeers(): number {
    return this.#peers.size;
  }

  /**
   * Takes one of a grant's connections for `connection`. False when the
   * grant already has as many open as it may; the connection must then be
   * closed, and not be let go of with `leaveGrant`.
   */
  joinGrant(grant: string, connection: string): boolean {
    const open = this.#connections.get(grant) ?? new Set<string>();
    if (open.has(connection)) return true;
    if (open.size >= this.#maxGrantConnections) return false;
    open.add(connection);
    this.#connections.set(grant, open);
    return true;
  }

  /** Gives a closed connection's place back to its grant. */
  leaveGrant(grant: string, connection: string): void {
    const open = this.#connections.get(grant);
    if (!open) return;
    open.delete(connection);
    if (open.size === 0) {
      this.#connections.delete(grant);
      this.#forgetBuckets();
    }
  }

  /** Connections a grant has open now. */
  grantConnections(grant: string): number {
    return this.#connections.get(grant)?.size ?? 0;
  }

  /**
   * Takes a call from a grant's allowance. False when it has called too
   * fast; the call is then refused, not queued. The allowance outlives the
   * grant's connections, so closing and opening one doesn't refill it.
   */
  takeCall(grant: string): boolean {
    let bucket = this.#buckets.get(grant);
    if (!bucket) {
      bucket = new TokenBucket(this.#perSecond, this.#burst, this.#now);
      this.#buckets.set(grant, bucket);
    }
    return bucket.take();
  }

  /**
   * Whether a call a grant made too fast is to be written to the audit log:
   * the first of each second is, so a flood is there for the person to see
   * without the log becoming the flood's way to fill the disk.
   */
  noteTooFast(grant: string): boolean {
    const now = this.#now();
    const last = this.#tooFastNoted.get(grant);
    if (last !== undefined && now - last < TOO_FAST_NOTED_EVERY_MS) {
      return false;
    }
    this.#tooFastNoted.set(grant, now);
    return true;
  }

  /**
   * Lets go of allowances that have filled up again for grants with nothing
   * open: forgetting them changes nothing, and a revoked grant's goes.
   */
  #forgetBuckets() {
    for (const grant of this.#tooFastNoted.keys()) {
      if (!this.#connections.has(grant)) this.#tooFastNoted.delete(grant);
    }
    if (this.#buckets.size <= MAX_IDLE_BUCKETS) return;
    for (const [grant, bucket] of this.#buckets) {
      if (!this.#connections.has(grant) && bucket.full) {
        this.#buckets.delete(grant);
      }
    }
  }

  /** Grants whose call allowance is remembered now, for tests. */
  get trackedGrants(): number {
    return this.#buckets.size;
  }
}

/** A run, as far as counting a grant's work needs it. */
export type RunForLimit = { status: ToolJobStatus; by?: Principal };

/** Whether a run still holds a place: queued or running. */
const underWay = (status: ToolJobStatus) =>
  status === 'queued' || status === 'running';

/** How many runs a grant has queued or running now. */
export function grantJobsUnderWay(
  runs: Iterable<RunForLimit>,
  grant: string,
): number {
  let count = 0;
  for (const run of runs) {
    if (
      underWay(run.status) &&
      run.by?.kind === 'grant' &&
      run.by.grant === grant
    ) {
      count += 1;
    }
  }
  return count;
}

/**
 * Whether a grant may add `adding` runs now. All of a request's runs fit or
 * none are started, so an AI app never sees half its files done. The queue's
 * own rule of how many run at once still applies on top.
 */
export function mayAddGrantJobs(
  runs: Iterable<RunForLimit>,
  grant: string,
  adding: number,
  max = MAX_GRANT_JOBS,
): boolean {
  if (!Number.isSafeInteger(adding) || adding < 0) return false;
  return grantJobsUnderWay(runs, grant) + adding <= max;
}

/** Text given back to a grant, and whether it was cut short. */
export type CappedText = { text: string; cut: boolean };

/**
 * Cuts text to at most `maxBytes` of UTF-8, at the end of a whole
 * character, so what an AI app is given is never a broken character or a
 * lone half of a pair.
 */
export function capText(
  text: string,
  maxBytes = MAX_GRANT_TEXT_BYTES,
): CappedText {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return { text, cut: false };
  let end = Math.max(0, maxBytes);
  // Back over any continuation bytes to the first byte of the character
  // that doesn't fit whole.
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return { text: bytes.subarray(0, end).toString('utf8'), cut: true };
}
