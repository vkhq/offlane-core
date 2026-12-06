// SPDX-License-Identifier: GPL-3.0-or-later
// Events waiting to be sent, and the last few that were, kept in the usage
// folder so a restart or a day offline loses none. This is the only owner
// of the two files.
//
// The files are read as untrusted: a line that was changed by hand goes
// through the same check as a new event, so nothing can be put into what
// is sent by editing them. The queue never makes the usage folder either.
// The folder is made when the person turns sharing on, so where it is gone
// a write fails, quietly, and nothing is brought back.
//
// No write here is allowed to fail the thing that reported the event: a
// full disk costs the copy on disk, and the event is still sent from
// memory.
import { appendFile, readFile, rm } from 'node:fs/promises';
import path from 'node:path';

import { FACES, type Face } from '../../shared/usage/catalogue';
import { check, type UsageEvent } from '../../shared/usage/check';
import { writeTextAtomic } from '../files';
import { MAX_ENGAGEMENT_MS } from './session';

/** The waiting events' file in the usage folder. */
export const QUEUE_FILE = 'queue.jsonl';

/** The sent events' file in the usage folder. */
export const RECENT_FILE = 'recent.jsonl';

/** The most events that wait. Past it the oldest goes. */
export const MAX_QUEUED = 1000;

/** How long an event waits before it is dropped. Google Analytics takes
 *  nothing older than 72 hours, and an hour is left for the sending. */
export const MAX_AGE_MS = 71 * 60 * 60_000;

/** How many sent events are kept for the person to look at. */
export const MAX_RECENT = 100;

/** An event waiting to be sent: what passed the check, with what the core
 *  counted for it. */
export type QueuedEvent = UsageEvent & {
  face: Face;
  session_id: number;
  engagement_time_msec: number;
  /** When it happened, in milliseconds. */
  at: number;
};

/** An event that was sent, as the person is shown it. */
export type SentEvent = UsageEvent & { face: Face; at: number };

const isPlain = (raw: unknown): raw is Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw);

const isFace = (raw: unknown): raw is Face =>
  (FACES as readonly unknown[]).includes(raw);

const isCount = (raw: unknown, most: number): raw is number =>
  typeof raw === 'number' &&
  Number.isSafeInteger(raw) &&
  raw > 0 &&
  raw <= most;

/** A sent event built from `raw`, or null: its name and values pass the
 *  catalogue's check again, and it holds nothing else. */
export function asSent(raw: unknown): SentEvent | null {
  if (!isPlain(raw)) return null;
  const { name, params, face, at, ...rest } = raw;
  if (Object.keys(rest).length > 0) return null;
  const event = check({ name, params });
  if (!event || !isFace(face)) return null;
  if (!isCount(at, Number.MAX_SAFE_INTEGER)) return null;
  return { name: event.name, params: event.params, face, at };
}

/** A waiting event built from `raw`, or null. Used for a new event and for
 *  each line read back, so both are held to the same rules. */
export function asQueued(raw: unknown): QueuedEvent | null {
  if (!isPlain(raw)) return null;
  const { session_id, engagement_time_msec, ...rest } = raw;
  const sent = asSent(rest);
  if (!sent) return null;
  if (!isCount(session_id, Number.MAX_SAFE_INTEGER)) return null;
  if (!isCount(engagement_time_msec, MAX_ENGAGEMENT_MS)) return null;
  return { ...sent, session_id, engagement_time_msec };
}

/** The events a file's text holds, one to a line. A line that isn't an
 *  event is left out. */
export function parseLines<T>(
  text: string,
  as: (raw: unknown) => T | null,
): T[] {
  const kept: T[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    const event = as(raw);
    if (event) kept.push(event);
  }
  return kept;
}

const toLines = (events: readonly unknown[]): string =>
  events.map((event) => `${JSON.stringify(event)}\n`).join('');

async function readLines<T>(
  file: string,
  as: (raw: unknown) => T | null,
): Promise<T[]> {
  try {
    return parseLines(await readFile(file, 'utf8'), as);
  } catch {
    return [];
  }
}

export type UsageQueue = {
  /** Reads what a run before left, without what is too old by `now`, and
   *  starts taking events. Until this, and after `clear`, nothing is
   *  taken or written. */
  open(now: number): Promise<void>;
  /** Keeps an event to send. One that doesn't pass the check is dropped. */
  add(event: QueuedEvent): Promise<void>;
  /** How many are waiting. */
  size(): number;
  /** When the oldest waiting event happened, or null with none. */
  oldest(): number | null;
  /** The oldest events that can still be sent, `max` at most. Those too
   *  old by `now` are dropped first. */
  next(max: number, now: number): Promise<QueuedEvent[]>;
  /** Takes `events` out of the queue. Those that were sent go on the list
   *  of sent events. */
  done(
    events: readonly QueuedEvent[],
    result: { sent: boolean },
  ): Promise<void>;
  /** The last events sent, oldest first. */
  recent(): SentEvent[];
  /** Forgets everything and deletes both files, as when sharing is turned
   *  off. Nothing is taken again until `open`. */
  clear(): Promise<void>;
};

export function createUsageQueue(deps: { dir: string }): UsageQueue {
  const queueFile = path.join(deps.dir, QUEUE_FILE);
  const recentFile = path.join(deps.dir, RECENT_FILE);

  let opened = false;
  let waiting: QueuedEvent[] = [];
  let sent: SentEvent[] = [];

  // Every read and write of the files waits its turn here, so two never
  // cross and `clear` runs after whatever was begun before it. A step that
  // fails is forgotten: what is in memory is still right.
  let turn: Promise<void> = Promise.resolve();
  const inTurn = (step: () => Promise<void>): Promise<void> => {
    turn = turn.then(step).catch(() => {});
    return turn;
  };

  /** Writes a file whole, as it is at this moment, or deletes it when it
   *  would be empty. The events are copied now, not when the turn comes,
   *  so one added after isn't written here and again by its own step. A
   *  step that was waiting when the queue was cleared writes nothing. */
  const rewrite = (file: string, events: readonly unknown[]) => {
    const text = toLines(events);
    return inTurn(async () => {
      if (!opened) return;
      if (text === '') await rm(file, { force: true });
      else await writeTextAtomic(file, text);
    });
  };

  /** Drops what is too old by `now`. True if anything went. */
  const expire = (now: number): boolean => {
    const before = waiting.length;
    waiting = waiting.filter((event) => now - event.at < MAX_AGE_MS);
    return waiting.length !== before;
  };

  return {
    open(now) {
      return inTurn(async () => {
        const read = await readLines(queueFile, asQueued);
        waiting = read.slice(-MAX_QUEUED);
        sent = (await readLines(recentFile, asSent)).slice(-MAX_RECENT);
        opened = true;
        expire(now);
        // The file is written again without the lines that were dropped,
        // so one that didn't pass isn't kept for a later version to read.
        void rewrite(queueFile, waiting);
        void rewrite(recentFile, sent);
      });
    },

    add(raw) {
      if (!opened) return Promise.resolve();
      const event = asQueued(raw);
      if (!event) return Promise.resolve();
      waiting.push(event);
      if (waiting.length > MAX_QUEUED) {
        waiting = waiting.slice(-MAX_QUEUED);
        return rewrite(queueFile, waiting);
      }
      return inTurn(async () => {
        if (!opened) return;
        await appendFile(queueFile, toLines([event]));
      });
    },

    size: () => waiting.length,

    oldest: () => waiting[0]?.at ?? null,

    async next(max, now) {
      if (expire(now)) await rewrite(queueFile, waiting);
      return waiting.slice(0, Math.max(0, max));
    },

    async done(events, result) {
      if (!opened) return;
      // By which events they are, not by how many: the oldest may have
      // been dropped for room while these were being sent.
      const gone = new Set<QueuedEvent>(events);
      const taken = waiting.filter((event) => gone.has(event));
      if (taken.length === 0) return;
      waiting = waiting.filter((event) => !gone.has(event));
      const writes = [rewrite(queueFile, waiting)];
      if (result.sent) {
        const shown = taken.map(({ name, params, face, at }) => ({
          name,
          params,
          face,
          at,
        }));
        sent = [...sent, ...shown].slice(-MAX_RECENT);
        writes.push(rewrite(recentFile, sent));
      }
      await Promise.all(writes);
    },

    recent: () =>
      sent.map((event) => ({ ...event, params: { ...event.params } })),

    clear() {
      // Closed at once, so an event reported while the files are being
      // deleted isn't kept.
      opened = false;
      waiting = [];
      sent = [];
      return inTurn(async () => {
        await Promise.allSettled([
          rm(queueFile, { force: true }),
          rm(recentFile, { force: true }),
        ]);
      });
    },
  };
}
