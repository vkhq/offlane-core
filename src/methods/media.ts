// What an editor on a tool's page reads of a file before a tool runs on it,
// as methods: a frame at any moment, how loud its sound is along its length,
// and its audio tracks. And playing a file in the app: the core makes it
// playable (rewrapped or converted into its cache, as the player does) and
// answers which file to play, which the app then serves to its page itself.
// A caller names the file by a reference the app holds (a saved file's
// token, or an earlier output by its job), never by a path, so every method
// here needs `files.tokens`, which no AI app may hold. The path comes from
// our own records, and only for a job the caller may see.
//
// No Electron import, so the core can carry it as it is.
import { existsSync } from 'node:fs';

import type { AudioFileInfo, AudioTrack } from '../../shared/audioTracks';
import { onConnection, type OwnerKey } from '../../shared/core/owner';
import { maxWaveformPeaks } from '../../shared/ipc';
import type { Job, PlaybackSource } from '../../shared/types';
import { defineMethod, type CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import { audioFileInfo, frameAt, waveform } from '../media';
import type { Player, TrackHints } from '../player';
import { resolveOutputs } from '../tools/outputs';
import type { ToolQueue } from '../tools/queue';
import { mayTouchDownload } from './downloads';
import { mayFollow, mayReadText } from './jobs';

/** A file an editor names: one the person gave the page, by its token, or
 *  one a tool or download made, by its job and place among its files. */
export type MediaRef =
  | { source: 'file'; token: string }
  | { source: 'tool' | 'download'; jobId: string; index: number };

/** An editor's file, found: an id the player knows it by, and its path. */
export type MediaFile = { id: string; file: string };

export type MediaSourcesDeps = {
  /** Where a saved file's token points, or null. */
  fileOfToken: (token: string) => string | null;
  queue: Pick<ToolQueue, 'outputsOf' | 'ownerOf'>;
  download: (id: string) => Job | undefined;
  exists?: (file: string) => boolean;
};

export type MediaMethodsDeps = MediaSourcesDeps & {
  /** The app's ffmpeg and ffprobe, or null until they are installed. */
  ffmpeg: () => string | null;
  ffprobe: () => string | null;
  /** How each is read; ffmpeg and ffprobe themselves unless given. */
  read?: {
    frameAt: typeof frameAt;
    waveform: typeof waveform;
    audioFileInfo: typeof audioFileInfo;
  };
};

const isString = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length <= max;

const isUuid = (value: unknown): value is string =>
  isString(value, 64) && /^[0-9a-f-]{36}$/i.test(value);

/** The fields of a params object, or none for anything else. */
const fields = (raw: unknown): Record<string, unknown> =>
  typeof raw === 'object' && raw !== null && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};

/** A reference a caller sent, which is untrusted. */
export function checkMediaRef(raw: unknown): MediaRef {
  const { source, token, jobId, index } = fields(raw);
  if (source === 'file') {
    if (!isString(token, 64)) throw new Error('Invalid request');
    return { source, token };
  }
  if (
    (source !== 'tool' && source !== 'download') ||
    !isUuid(jobId) ||
    !Number.isSafeInteger(index) ||
    (index as number) < 0
  ) {
    throw new Error('Invalid request');
  }
  return { source, jobId, index: index as number };
}

/**
 * Finds the file a reference names. With a caller, an output counts only if
 * the caller may see the job that made it: its own run, or any with
 * `jobs.all`; and a download only for a caller that may see every one, as
 * which grant queued a download isn't known here. Throws if it is gone.
 */
export function mediaSources(deps: MediaSourcesDeps) {
  const exists = deps.exists ?? existsSync;
  return (raw: unknown, ctx?: CallContext): MediaFile => {
    const ref = checkMediaRef(raw);
    let id: string;
    let file: string | null | undefined;
    if (ref.source === 'file') {
      id = `file-${ref.token}`;
      file = deps.fileOfToken(ref.token);
    } else {
      const seen =
        !ctx ||
        (ref.source === 'tool'
          ? mayFollow(ctx, deps.queue.ownerOf(ref.jobId))
          : mayTouchDownload(ctx.principal, undefined));
      [file] = seen
        ? resolveOutputs([ref], {
            toolOutputs: (jobId) => deps.queue.outputsOf(jobId),
            download: deps.download,
          })
        : [];
      id = ref.index ? `${ref.jobId}-${ref.index}` : ref.jobId;
    }
    if (!file || !exists(file)) {
      throw new Error('That file is no longer available.');
    }
    return { id, file };
  };
}

const ffmpegMissing = () => new Error('FFmpeg isn’t installed yet.');

const byMedia = (raw: unknown) => ({ media: checkMediaRef(fields(raw).media) });

/** A frame `seconds` in, `height` pixels tall: from 16 to 720. */
export function checkFrame(raw: unknown) {
  const { seconds, height } = fields(raw);
  if (
    typeof seconds !== 'number' ||
    !Number.isFinite(seconds) ||
    typeof height !== 'number' ||
    !(height >= 16 && height <= 720)
  ) {
    throw new Error('Invalid request');
  }
  return { ...byMedia(raw), seconds, height };
}

/** A waveform of `count` peaks, of one audio track: the first unless named. */
export function checkWaveform(raw: unknown) {
  const { count } = fields(raw);
  const track = fields(raw).track ?? 0;
  if (
    !Number.isSafeInteger(count) ||
    (count as number) < 1 ||
    (count as number) > maxWaveformPeaks ||
    !Number.isSafeInteger(track) ||
    (track as number) < 0
  ) {
    throw new Error('Invalid request');
  }
  return { ...byMedia(raw), count: count as number, track: track as number };
}

/** Adds the editor's methods to `registry`, all under `files.tokens`. */
export function addMediaMethods(
  registry: Registry,
  deps: MediaMethodsDeps,
): void {
  const read = deps.read ?? { frameAt, waveform, audioFileInfo };
  const find = mediaSources(deps);
  const program = (which: () => string | null) => {
    const found = which();
    if (!found) throw ffmpegMissing();
    return found;
  };
  const ffmpeg = () => program(deps.ffmpeg);
  const ffprobe = () => program(deps.ffprobe);

  registry.add(
    defineMethod({
      name: 'media.frame',
      scope: 'files.tokens',
      params: checkFrame,
      run: (ctx, { media, seconds, height }): Promise<string | null> => {
        const { file } = find(media, ctx);
        return read.frameAt(ffmpeg(), file, seconds, height);
      },
    }),
  );

  // Read once per file, length and track: it reads the whole of its sound.
  // A failure isn't kept, so it can be asked for again.
  const waveforms = new Map<string, Promise<number[] | null>>();
  registry.add(
    defineMethod({
      name: 'media.waveform',
      scope: 'files.tokens',
      params: checkWaveform,
      run: (ctx, { media, count, track }): Promise<number[] | null> => {
        const { file } = find(media, ctx);
        const key = `${file}:${count}:${track}`;
        let found = waveforms.get(key);
        if (!found) {
          found = read.waveform(ffmpeg(), file, count, track);
          found.catch(() => waveforms.delete(key));
          waveforms.set(key, found);
        }
        return found;
      },
    }),
  );

  registry.add(
    defineMethod({
      name: 'media.audioTracks',
      scope: 'files.tokens',
      params: byMedia,
      run: async (ctx, { media }): Promise<AudioTrack[]> => {
        const { file } = find(media, ctx);
        return (await read.audioFileInfo(ffprobe(), file)).tracks;
      },
    }),
  );

  registry.add(
    defineMethod({
      name: 'media.audioInfo',
      scope: 'files.tokens',
      params: byMedia,
      run: (ctx, { media }): Promise<AudioFileInfo> => {
        const { file } = find(media, ctx);
        return read.audioFileInfo(ffprobe(), file);
      },
    }),
  );
}

/**
 * A file to play: one an editor names (see MediaRef), or the file a run was
 * made from, by the run, as a transcript's card plays it.
 */
export type PlayRef = MediaRef | { source: 'original'; jobId: string };

/** A file made playable: what the page is given, the id it is played by,
 *  and the file the app serves for that id. */
export type PreparedMedia = PlaybackSource & { id: string; path: string };

/** Who may play what, and where each file is, for `media.prepare`. */
export type MediaPlayDeps = MediaSourcesDeps & {
  queue: Pick<ToolQueue, 'outputsOf' | 'ownerOf' | 'sourceOf'>;
  /** Whether the page an owner key names is still open. */
  pageOpen: (owner: OwnerKey) => boolean;
};

/** A reference to a file to play, as a caller sent it, which is untrusted. */
export function checkPlayRef(raw: unknown): PlayRef {
  const { source, jobId } = fields(raw);
  if (source === 'original') {
    if (!isUuid(jobId)) throw new Error('Invalid request');
    return { source, jobId };
  }
  return checkMediaRef(raw);
}

/**
 * Finds the file a reference to play names, and the hints that name its
 * tracks: a download's languages, as it saved them, chosen first and then
 * the original. The file a run was made from is played only by a caller
 * that may read that run's words.
 */
export function playSources(deps: MediaPlayDeps) {
  const find = mediaSources(deps);
  const exists = deps.exists ?? existsSync;
  return (
    ref: PlayRef,
    ctx: CallContext,
  ): MediaFile & { hints: TrackHints } => {
    if (ref.source === 'original') {
      const file = mayReadText(
        ctx,
        deps.queue.ownerOf(ref.jobId),
        deps.pageOpen,
      )
        ? deps.queue.sourceOf(ref.jobId)
        : undefined;
      if (!file || !exists(file)) {
        throw new Error('That file is no longer available.');
      }
      return { id: `source-${ref.jobId}`, file, hints: {} };
    }
    const found = find(ref, ctx);
    if (ref.source !== 'download') return { ...found, hints: {} };
    const job = deps.download(ref.jobId);
    return {
      ...found,
      hints: {
        languages: [job?.audioLanguage, job?.originalLanguage],
        original: job?.originalLanguage,
      },
    };
  };
}

/** One caller waiting for a file to be made playable. */
type Waiter = { owner: OwnerKey; cancel: () => void };

/** What a file's playing asks of the player. */
type Preparing = {
  id: string;
  file: string;
  track: number;
  hints: TrackHints;
  audioOnly: boolean;
};

/**
 * Makes files playable for callers, sharing the player's work between them.
 * Two callers asking for the same file share one rewrap; one that stops
 * waiting (it cancelled, its call was cancelled, its page or connection
 * went) is answered "Canceled" at once, and the work stops only once no
 * caller waits for any of that file's tracks, so one caller can never stop
 * another's.
 */
export class MediaPrepares {
  readonly #player: Pick<Player, 'prepare' | 'cancel' | 'fileOf'>;
  /** Who waits, by the player's id for the file. */
  readonly #waiting = new Map<string, Set<Waiter>>();

  constructor(player: Pick<Player, 'prepare' | 'cancel' | 'fileOf'>) {
    this.#player = player;
  }

  /** Makes one file playable for `owner`, until `signal` says to stop. */
  prepare(
    owner: OwnerKey,
    what: Preparing,
    signal?: AbortSignal,
  ): Promise<PreparedMedia> {
    if (signal?.aborted) return Promise.reject(canceled());
    const { id } = what;
    return new Promise<PreparedMedia>((resolve, reject) => {
      let waiters = this.#waiting.get(id);
      if (!waiters) {
        waiters = new Set();
        this.#waiting.set(id, waiters);
      }
      const set = waiters;
      const leave = () => {
        signal?.removeEventListener('abort', onAbort);
        set.delete(waiter);
        if (set.size === 0 && this.#waiting.get(id) === set) {
          this.#waiting.delete(id);
        }
      };
      const waiter: Waiter = {
        owner,
        cancel: () => {
          if (!set.has(waiter)) return;
          leave();
          reject(canceled());
          // The last one waiting for this file: its work stops.
          if (!this.#waiting.has(id)) this.#player.cancel(id);
        },
      };
      const onAbort = () => waiter.cancel();
      set.add(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });

      let made: Promise<PlaybackSource>;
      try {
        made = this.#player.prepare(
          id,
          what.file,
          what.track,
          what.hints,
          what.audioOnly,
        );
      } catch (error) {
        leave();
        reject(error instanceof Error ? error : new Error(String(error)));
        return;
      }
      made.then(
        (source) => {
          if (!set.has(waiter)) return;
          leave();
          const file = this.#player.fileOf(source);
          if (!file) {
            reject(new Error('That file is no longer available.'));
            return;
          }
          resolve({ ...source, id, path: file });
        },
        (error: unknown) => {
          if (!set.has(waiter)) return;
          leave();
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  }

  /** Stops `owner` waiting for the file the player knows as `id`, and for
   *  each of its tracks heard alone (`<id>-a0`, `<id>-a1`…). */
  cancel(owner: OwnerKey, id: string): void {
    this.#cancelWhere(
      (key) => key === id || key.startsWith(`${id}-a`),
      (waiter) => waiter.owner === owner,
    );
  }

  /** Stops everything one page waits for: its page went. */
  forgetOwner(owner: OwnerKey): void {
    this.#cancelWhere(
      () => true,
      (waiter) => waiter.owner === owner,
    );
  }

  /** Stops everything every page on `connection` waits for. */
  forgetConnection(connection: string): void {
    this.#cancelWhere(
      () => true,
      (waiter) => onConnection(waiter.owner, connection),
    );
  }

  /** Stops everything anyone waits for: the core is stopping. */
  stopAll(): void {
    this.#cancelWhere(
      () => true,
      () => true,
    );
  }

  #cancelWhere(
    key: (id: string) => boolean,
    whose: (waiter: Waiter) => boolean,
  ): void {
    // Copies, as cancelling one changes the sets.
    for (const [id, waiters] of Array.from(this.#waiting)) {
      if (!key(id)) continue;
      for (const waiter of Array.from(waiters)) {
        if (whose(waiter)) waiter.cancel();
      }
    }
  }
}

const canceled = () => new Error('Canceled');

/** The params of `media.prepare`: the file, which of its audio tracks, and
 *  whether that track is heard alone, without its picture. */
export function checkPrepare(raw: unknown) {
  const { track = 0, alone = false } = fields(raw);
  if (
    !Number.isSafeInteger(track) ||
    (track as number) < 0 ||
    (track as number) > 255 ||
    typeof alone !== 'boolean'
  ) {
    throw new Error('Invalid request');
  }
  return {
    media: checkPlayRef(fields(raw).media),
    track: track as number,
    alone,
  };
}

/** Adds `media.prepare` and `media.cancel`, under `files.tokens`. */
export function addPlayMethods(
  registry: Registry,
  deps: MediaPlayDeps & { prepares: MediaPrepares },
): void {
  const find = playSources(deps);
  const { prepares } = deps;

  registry.add(
    defineMethod({
      name: 'media.prepare',
      scope: 'files.tokens',
      params: checkPrepare,
      run: (ctx, { media, track, alone }): Promise<PreparedMedia> => {
        const { id, file, hints } = find(media, ctx);
        // A track heard alone has an id of its own, so it never replaces
        // the file's video, or another track, in another player.
        return prepares.prepare(
          ctx.owner,
          alone
            ? { id: `${id}-a${track}`, file, track, hints: {}, audioOnly: true }
            : { id, file, track, hints, audioOnly: false },
          ctx.signal,
        );
      },
    }),
  );

  // Every prepare of the file this caller waits for, its tracks heard alone
  // too. A file that is gone has nothing left to stop.
  registry.add(
    defineMethod({
      name: 'media.cancel',
      scope: 'files.tokens',
      params: (raw: unknown) => ({ media: checkPlayRef(fields(raw).media) }),
      run: (ctx, { media }): void => {
        let id: string;
        try {
          ({ id } = find(media, ctx));
        } catch {
          return;
        }
        prepares.cancel(ctx.owner, id);
      },
    }),
  );
}
