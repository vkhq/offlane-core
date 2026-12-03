// What an editor on a tool's page reads of a file before a tool runs on it,
// as methods: a frame at any moment, how loud its sound is along its length,
// and its audio tracks. A caller names the file by a reference the app holds
// (a saved file's token, or an earlier output by its job), never by a path,
// so every method here needs `files.tokens`, which no AI app may hold. The
// path comes from our own records, and only for a job the caller may see.
//
// No Electron import, so the core can carry it as it is.
import { existsSync } from 'node:fs';

import type { AudioFileInfo, AudioTrack } from '../../shared/audioTracks';
import { maxWaveformPeaks } from '../../shared/ipc';
import type { Job } from '../../shared/types';
import { defineMethod, type CallContext } from '../api/method';
import type { Registry } from '../api/registry';
import { audioFileInfo, frameAt, waveform } from '../media';
import { resolveOutputs } from '../tools/outputs';
import type { ToolQueue } from '../tools/queue';
import { mayTouchDownload } from './downloads';
import { mayFollow } from './jobs';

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
