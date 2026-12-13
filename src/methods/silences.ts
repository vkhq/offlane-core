// SPDX-License-Identifier: GPL-3.0-or-later
// What Cut Silences' page shows before it runs: where its file's pauses
// would be cut, drawn over the waveform, and how much time would go
// ("Removes 1 min 42 s"), for the shortest pause and the pause to leave the
// person has set. Worked out with the same function the tool's run uses,
// so what is shown is what is cut. "Um" and "uh" aren't shown: finding
// them means hearing the whole file, which only a run does.
//
// The file is named as an editor names one (see MediaRef), so the method
// needs `files.tokens`, which no AI app may hold. Its loudness is read once
// and kept for the last few files, as the page asks again each time a
// setting moves; a read nobody waits for any more is stopped.
//
// No Electron import, so the core can carry it as it is.
import { statSync } from 'node:fs';

import {
  gapsOf,
  planSilences,
  removesWords,
} from '../../shared/media/silences';
// What is listed is at most MAX_CUTS (2,000) cuts: well under the most one
// answer may hold.
import type { Loudness, TimeRange } from '../../shared/text/words';
import { defineMethod } from '../api/method';
import type { Registry } from '../api/registry';
import { readLoudness } from '../media/loudness';
import { checkMediaRef, mediaSources, type MediaSourcesDeps } from './media';

/** How many files' loudness is kept: each can be tens of megabytes. */
const KEPT_READS = 2;

export type SilenceMethodsDeps = MediaSourcesDeps & {
  /** The app's ffmpeg, or null until it is installed. */
  ffmpeg: () => string | null;
  /** How loudness is read; with FFmpeg unless given. */
  read?: typeof readLoudness;
  /** A file's size and when it last changed, so a changed file is read
   *  again; null where it can't be told. */
  stat?: (file: string) => { size: number; mtimeMs: number } | null;
};

/** What the page is told of a file's pauses. */
export type PausesView = {
  /** The file's length, in seconds, as its sound was read. */
  length: number;
  /** What would be cut, in order, to the millisecond. */
  cuts: TimeRange[];
  /** More pauses were found than a run cuts: only the longest are. */
  limited: boolean;
  /** The pauses that would be shortened. */
  pauses: number;
  /** The seconds that would go. */
  removed: number;
  /** In words: "Removes 1 min 42 s". */
  removes: string;
  /** Nothing could be told apart as quiet: music, or constant noise. */
  noQuiet: boolean;
};

const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

const finite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

/** The params of `media.pauses`, which are untrusted: the file, the
 *  shortest pause and the pause to leave in seconds (kept within their
 *  ranges when used), and which audio track, the first unless named. */
export function checkPauses(raw: unknown) {
  const { shortest, leave, track = 0 } = fields(raw);
  if (
    !finite(shortest) ||
    !finite(leave) ||
    !Number.isSafeInteger(track) ||
    (track as number) < 0 ||
    (track as number) > 255
  ) {
    throw new Error('Invalid request');
  }
  return {
    media: checkMediaRef(fields(raw).media),
    shortest,
    leave,
    track: track as number,
  };
}

/** A time to the millisecond. */
const ms = (seconds: number) => Math.round(seconds * 1000) / 1000;

/** One read of a file's loudness (or of anything else read once and
 *  shared, such as its words), and who waits for it. */
type Read<T> = {
  loudness: Promise<T>;
  stop: AbortController;
  waiting: number;
  done: boolean;
};

/**
 * Reads of loudness, shared by the callers that ask for the same file,
 * the last KEPT_READS kept. A caller that stops waiting (its call was
 * cancelled, its connection went) is answered "Cancelled" at once, and the
 * read stops only once no caller waits, so one caller never stops
 * another's. A failed or stopped read isn't kept, so it can be asked for
 * again. Cut by Words keeps a file's words heard the same way.
 */
export class LoudnessReads<T = Loudness | null> {
  readonly #reads = new Map<string, Read<T>>();

  /** The loudness of what `key` names, read by `start` unless a read of it
   *  is kept or under way, until `signal` says to stop. */
  get(
    key: string,
    start: (signal: AbortSignal) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) return Promise.reject(new Error('Cancelled'));
    let read = this.#reads.get(key);
    if (read) {
      // Kept the longest now: the most recently asked for.
      this.#reads.delete(key);
      this.#reads.set(key, read);
    } else {
      const stop = new AbortController();
      let loudness: Promise<T>;
      try {
        loudness = start(stop.signal);
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      const made: Read<T> = {
        loudness,
        stop,
        waiting: 0,
        done: false,
      };
      made.loudness.then(
        () => {
          made.done = true;
        },
        () => {
          if (this.#reads.get(key) === made) this.#reads.delete(key);
        },
      );
      this.#reads.set(key, made);
      read = made;
      for (const [old, kept] of this.#reads) {
        if (this.#reads.size <= KEPT_READS) break;
        // Never the read just begun, nor one a caller waits for.
        if (old === key || kept.waiting > 0) continue;
        kept.stop.abort();
        this.#reads.delete(old);
      }
    }
    const current = read;
    if (current.done) return current.loudness;
    current.waiting += 1;
    return new Promise<T>((resolve, reject) => {
      let left = false;
      const leave = () => {
        if (left) return false;
        left = true;
        signal.removeEventListener('abort', onAbort);
        current.waiting -= 1;
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        reject(new Error('Cancelled'));
        if (current.waiting === 0 && !current.done) {
          current.stop.abort();
          if (this.#reads.get(key) === current) this.#reads.delete(key);
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      current.loudness.then(
        (value) => {
          if (leave()) resolve(value);
        },
        (error: unknown) => {
          if (leave()) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        },
      );
    });
  }

  /** What was read for `key`, if a read of it is kept and done; never
   *  starts one. */
  done(key: string): Promise<T> | null {
    const read = this.#reads.get(key);
    return read?.done ? read.loudness : null;
  }

  /** Stops every read: the core is stopping. */
  stopAll(): void {
    for (const read of this.#reads.values()) read.stop.abort();
    this.#reads.clear();
  }
}

/** What the page is told, from a file's loudness and the settings. */
export function pausesView(
  loudness: Loudness,
  shortest: number,
  leave: number,
): PausesView {
  const length = loudness.levels.length / loudness.rate;
  const plan = planSilences({ loudness, length, shortest, leave });
  const cuts = gapsOf(plan.kept, length);
  return {
    length: ms(length),
    cuts: cuts.map((cut) => ({ start: ms(cut.start), end: ms(cut.end) })),
    limited: plan.limited,
    pauses: plan.pausesCut,
    removed: ms(plan.removed),
    removes: removesWords(plan.removed),
    noQuiet: plan.noQuiet,
  };
}

/** Adds `media.pauses`, under `files.tokens`; returns its reads, which
 *  the caller stops when the core stops. */
export function addSilenceMethods(
  registry: Registry,
  deps: SilenceMethodsDeps,
): LoudnessReads {
  const find = mediaSources(deps);
  const read = deps.read ?? readLoudness;
  const stat =
    deps.stat ??
    ((file: string) => {
      try {
        const { size, mtimeMs } = statSync(file);
        return { size, mtimeMs };
      } catch {
        return null;
      }
    });
  const reads = new LoudnessReads();

  registry.add(
    defineMethod({
      name: 'media.pauses',
      scope: 'files.tokens',
      params: checkPauses,
      run: async (
        ctx,
        { media, shortest, leave, track },
      ): Promise<PausesView> => {
        const { file } = find(media, ctx);
        const ffmpeg = deps.ffmpeg();
        if (!ffmpeg) throw new Error('FFmpeg isn’t installed yet.');
        // The file, its track, and its size and time, so a file changed in
        // place is read again.
        const facts = stat(file);
        const key = JSON.stringify([
          file,
          track,
          facts?.size ?? null,
          facts?.mtimeMs ?? null,
        ]);
        const loudness = await reads.get(
          key,
          (signal) => read(ffmpeg, file, { track, signal }),
          ctx.signal,
        );
        if (!loudness) throw new Error('This file has no sound.');
        return pausesView(loudness, shortest, leave);
      },
    }),
  );
  return reads;
}
