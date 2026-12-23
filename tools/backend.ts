// Everything a tool's handler.ts uses, in one place. Main process only: no
// React, and nothing a page imports.
import { stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { MACOS } from '../shared/engines';
import { joinGraph, keptSeconds, onFrames } from '../shared/media/cuts';
import type { HelperWord, LanguageStatus } from '../shared/helper/protocol';
import type { Segment } from '../shared/text/subtitles';
import {
  MAX_SPEECH_SECONDS,
  speechTooLong,
} from '../shared/text/speechProblems';
import type { TimeRange } from '../shared/text/words';
import type { Options } from '../shared/tools';
import { undecodableName } from '../shared/undecodable';
import {
  pickAacEncoder,
  pickEncoder,
  pickH264Encoder,
} from '../src/ffmpeg/encoders';
import type { HandlerContext, ToolHandler } from '../src/tools/queue';
import { EngineError, runEngine } from '../src/engines';
import { HelperError } from '../src/helper/run';
import { checkHelperOutput, helperPaths } from '../src/helper/paths';

export type { HandlerContext } from '../src/tools/queue';

/** Declares a tool's back end; only here so its values are typed. */
export const defineHandler = <O extends Options>(handler: ToolHandler<O>) =>
  handler as unknown as ToolHandler;

/** An input path as FFmpeg should read it: always as a file, never as one of
 *  its protocols (`concat:`, `http:` and so on). */
export const fileInput = (input: string) => `file:${input}`;

/** What to tell the person when FFmpeg fails: why, for a video it has no
 *  decoder for, or otherwise its last error line, without the
 *  `file:<path>: ` it starts with. */
const lastError = (stderr: string[], fallback: string) => {
  for (const line of stderr) {
    const codec = /no decoder found for: (\w+)/.exec(line)?.[1];
    const name = codec && undecodableName(codec);
    if (name) {
      return `This video is in ${name}, which Offlane can’t convert yet.`;
    }
  }
  return stderr.at(-1)?.replace(/^file:.+?\.\w+: /, '') || fallback;
};

export type VideoStream = {
  codec: string;
  /** As the picture is seen: after a phone's rotation tag, so a portrait
   *  phone video stored as 1920×1080 with a 90° tag is 1080×1920. */
  width: number;
  height: number;
  /** The rotation tag in degrees (0, 90, 180 or 270), already applied to
   *  width and height above. FFmpeg applies it when decoding. */
  rotation: number;
  /** Frames per second, or null if unknown. */
  fps: number | null;
  /** Bits per second, or null if unknown. */
  bitrate: number | null;
};

export type AudioStream = {
  codec: string;
  /** Bits per second, or null if unknown. */
  bitrate: number | null;
  sampleRate: number | null;
  channels: number | null;
  /** Bits a sample, for lossless sound (16, 24…); null for lossy sound,
   *  which has none of its own. */
  bits: number | null;
};

export type MediaInfo = {
  /** Seconds, or null if unknown. */
  duration: number | null;
  /** Bits per second over the whole file, or null if unknown. */
  bitrate: number | null;
  /** The first video stream (cover art doesn't count), or null. */
  video: VideoStream | null;
  /** The first audio stream, or null. */
  audio: AudioStream | null;
  /** The codec of the first cover art picture (mjpeg, png…), or null. */
  cover: string | null;
};

/** A positive number from ffprobe's text, or null. */
const positive = (value: unknown) => {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : null;
};

/** "30000/1001" as 29.97…, or null. */
const rate = (value: unknown) => {
  const [top, bottom] = String(value ?? '')
    .split('/')
    .map(Number);
  return bottom ? positive(top / bottom) : null;
};

type ProbedStream = Record<string, unknown> & {
  disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[];
};

/** Reads a media file's length, bitrate and streams with ffprobe. */
export async function probeMedia(
  context: HandlerContext<unknown>,
  input: string,
): Promise<MediaInfo> {
  const { ffprobe } = context.ffmpeg();
  const lines: string[] = [];
  const result = await context.run(
    ffprobe,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration,bit_rate:stream=codec_type,codec_name,width,height,avg_frame_rate,bit_rate,sample_rate,channels,bits_per_raw_sample,bits_per_sample:stream_side_data=rotation:stream_disposition=attached_pic',
      '-of',
      'json',
      fileInput(input),
    ],
    {
      signal: context.signal,
      timeoutMs: 30_000,
      onStdout: (line) => void lines.push(line),
    },
  );
  if (result.code !== 0 && !result.killed) {
    throw new Error(
      lastError(result.stderrTail, "Can't read this file's media details."),
    );
  }
  let probed: { format?: Record<string, unknown>; streams?: ProbedStream[] };
  try {
    probed = JSON.parse(lines.join('\n') || '{}');
  } catch {
    throw new Error("Can't read this file's media details.");
  }
  const streams = probed.streams ?? [];
  const video = streams.find(
    (stream) =>
      stream.codec_type === 'video' && !stream.disposition?.attached_pic,
  );
  const audio = streams.find((stream) => stream.codec_type === 'audio');
  const cover = streams.find(
    (stream) =>
      stream.codec_type === 'video' && stream.disposition?.attached_pic,
  );
  let videoStream: VideoStream | null = null;
  if (video && positive(video.width) && positive(video.height)) {
    // ffprobe gives it as -90, 90, 180…; kept here as 0–359.
    const tag = Math.round(Number(video.side_data_list?.[0]?.rotation ?? 0));
    const rotation = ((tag % 360) + 360) % 360;
    const turned = rotation === 90 || rotation === 270;
    videoStream = {
      codec: String(video.codec_name ?? ''),
      width: Number(turned ? video.height : video.width),
      height: Number(turned ? video.width : video.height),
      rotation,
      fps: rate(video.avg_frame_rate),
      bitrate: positive(video.bit_rate),
    };
  }
  return {
    duration: positive(probed.format?.duration),
    bitrate: positive(probed.format?.bit_rate),
    video: videoStream,
    audio: audio
      ? {
          codec: String(audio.codec_name ?? ''),
          bitrate: positive(audio.bit_rate),
          sampleRate: positive(audio.sample_rate),
          channels: positive(audio.channels),
          // FLAC and ALAC give their depth as raw bits; PCM as bits a sample.
          bits:
            positive(audio.bits_per_raw_sample) ??
            positive(audio.bits_per_sample),
        }
      : null,
    cover: cover ? String(cover.codec_name ?? '') : null,
  };
}

/**
 * A media file's length and whether it has a picture and sound, measured
 * as the run's `engine` works: by macOS (the helper's probe-media) on
 * macOS's engine, so no FFmpeg is needed, else by FFprobe. Both give the
 * same shape; macOS says only the length, the picture's size as shown,
 * and whether there is sound, so the rest is unknown (null, or '' for a
 * codec). A file macOS can't read is said in words.
 */
export async function mediaFacts(
  context: HandlerContext<unknown>,
  file: string,
  engine: string,
): Promise<MediaInfo> {
  if (engine !== MACOS) return probeMedia(context, file);
  const given = await helperPaths([file]);
  let found;
  try {
    found = await runEngine(
      'media',
      MACOS,
      { command: 'probe-media', input: { file: given.paths[0] } },
      { signal: context.signal },
    );
  } catch (error) {
    if (context.signal.aborted) throw new Error('Cancelled');
    if (error instanceof HelperError && error.code === 'unreadable') {
      throw new Error(`macOS can’t read ${path.basename(file)}.`);
    }
    if (error instanceof EngineError) throw error;
    throw new Error("Can't read this file's media details.");
  } finally {
    await given.done();
  }
  return {
    duration: found.seconds > 0 ? found.seconds : null,
    bitrate: null,
    video: found.video && {
      codec: '',
      ...found.video,
      // macOS gives the size as the picture is shown, already turned.
      rotation: 0,
      fps: null,
      bitrate: null,
    },
    audio: found.audio
      ? {
          codec: '',
          bitrate: null,
          sampleRate: null,
          channels: null,
          bits: null,
        }
      : null,
    cover: null,
  };
}

/** One stream of a media file, as a tool that keeps every stream sees it. */
export type MediaStream = {
  /** Its index in the file, for `-map 0:<index>`. */
  index: number;
  type: 'video' | 'audio' | 'subtitle' | 'data' | 'attachment' | 'other';
  codec: string;
  /** A picture attached as cover art, not a video track. */
  cover: boolean;
  /** Video: as the picture is seen (after a rotation tag); 0 if unknown. */
  width: number;
  height: number;
  /** Video: the rotation tag, 0, 90, 180 or 270. */
  rotation: number;
  /** Video: frames per second, or null. */
  fps: number | null;
  /** Video: the pixel format ("yuv420p"), or ''. */
  pixelFormat: string;
  /** Audio: channels, sample rate and bits per second, or null. */
  channels: number | null;
  sampleRate: number | null;
  bitrate: number | null;
};

/** Every stream of a media file, in order, with its length in seconds and
 *  its bits per second over the whole file (null where unknown). */
export async function probeStreams(
  context: HandlerContext<unknown>,
  input: string,
): Promise<{
  duration: number | null;
  bitrate: number | null;
  streams: MediaStream[];
}> {
  const { ffprobe } = context.ffmpeg();
  const lines: string[] = [];
  const result = await context.run(
    ffprobe,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration,bit_rate:stream=index,codec_type,codec_name,width,height,avg_frame_rate,pix_fmt,channels,sample_rate,bit_rate:stream_side_data=rotation:stream_disposition=attached_pic',
      '-of',
      'json',
      fileInput(input),
    ],
    {
      signal: context.signal,
      timeoutMs: 30_000,
      onStdout: (line) => void lines.push(line),
    },
  );
  if (result.code !== 0 && !result.killed) {
    throw new Error(
      lastError(result.stderrTail, "Can't read this file's media details."),
    );
  }
  let probed: { format?: Record<string, unknown>; streams?: ProbedStream[] };
  try {
    probed = JSON.parse(lines.join('\n') || '{}');
  } catch {
    throw new Error("Can't read this file's media details.");
  }
  const types = ['video', 'audio', 'subtitle', 'data', 'attachment'];
  return {
    duration: positive(probed.format?.duration),
    bitrate: positive(probed.format?.bit_rate),
    streams: (probed.streams ?? []).map((stream): MediaStream => {
      const tag = Math.round(Number(stream.side_data_list?.[0]?.rotation ?? 0));
      const rotation = ((tag % 360) + 360) % 360 || 0;
      const turned = rotation === 90 || rotation === 270;
      const width = positive(stream.width) ?? 0;
      const height = positive(stream.height) ?? 0;
      const type = String(stream.codec_type ?? '');
      return {
        index: Number(stream.index),
        type: (types.includes(type) ? type : 'other') as MediaStream['type'],
        codec: String(stream.codec_name ?? ''),
        cover: Boolean(stream.disposition?.attached_pic),
        width: turned ? height : width,
        height: turned ? width : height,
        rotation,
        fps: rate(stream.avg_frame_rate),
        pixelFormat: String(stream.pix_fmt ?? ''),
        channels: positive(stream.channels),
        sampleRate: positive(stream.sample_rate),
        bitrate: positive(stream.bit_rate),
      };
    }),
  };
}

// Why a video can't be decoded here, or null if it can: Offlane ships no
// decoder for formats whose patents are pooled.
export { undecodableName } from '../shared/undecodable';

// The save folder as Settings names it, for a message that tells the
// person to choose another.
export { SAVE_FOLDER_NAME } from '../shared/saveFolder';

/** More of what `runFfmpeg` can do, for a tool that runs FFmpeg more than
 *  once or reads what it prints. */
export type FfmpegRunOptions = {
  /** The part of the job's progress bar this run fills, in percent:
   *  [0, 50] for the first of two equal passes. The whole bar by default. */
  span?: [number, number];
  /** Every line FFmpeg writes to stdout (after its own progress lines are
   *  read), such as a filter's `file=-` output. */
  onStdout?: (line: string) => void;
  /** Every line FFmpeg writes to stderr, such as a filter's measurements. */
  onStderr?: (line: string) => void;
};

/**
 * Runs FFmpeg with `args` (which should not include -progress), reporting
 * progress against `duration` seconds. Throws with FFmpeg's last error line
 * if it fails.
 */
export async function runFfmpeg(
  context: HandlerContext<unknown>,
  args: string[],
  duration: number | null,
  { span = [0, 100], onStdout, onStderr }: FfmpegRunOptions = {},
) {
  const [from, to] = span;
  const { ffmpeg } = context.ffmpeg();
  const result = await context.run(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-y',
      '-nostats',
      '-progress',
      'pipe:1',
      ...args,
    ],
    {
      signal: context.signal,
      onStdout: (line) => {
        const match = /^out_time_us=(\d+)/.exec(line);
        if (match && duration) {
          const done = Math.min(1, Number(match[1]) / 1e6 / duration);
          context.progress(from + done * (to - from));
        }
        onStdout?.(line);
      },
      onStderr,
    },
  );
  if (result.killed) return;
  if (result.code !== 0) {
    throw new Error(
      lastError(result.stderrTail, 'FFmpeg stopped with an error.'),
    );
  }
}

/**
 * The best H.264 encoder this FFmpeg has: x264 in the full (GPL) build,
 * otherwise the system's own (VideoToolbox on macOS, Media Foundation on
 * Windows) or OpenH264.
 */
export const h264Encoder = (context: HandlerContext<unknown>) =>
  pickH264Encoder(context.ffmpeg().ffmpeg);

/** Bits per second for a re-encoded video when the source's is unknown. */
const fallbackVideoBitrate = 4_000_000;

/**
 * What a source's video bitrate is, for re-encoding it at about the same
 * quality: its video stream's, else the file's less 128 kbps of audio,
 * else 4 Mbps.
 */
export const sourceVideoBitrate = (media: MediaInfo) =>
  media.video?.bitrate ??
  (media.bitrate ? Math.max(200_000, media.bitrate - 128_000) : null) ??
  fallbackVideoBitrate;

/**
 * The output arguments every video tool that re-encodes uses: H.264 (the
 * best encoder this FFmpeg has) at `bitrate` bits per second, in 4:2:0 for
 * players everywhere, with AAC audio at 128 kbps, and the index at the
 * front so it plays while it loads. Add the maps, filters and output path.
 * `audioBitrate` gives the sound another, as fitting under a size does.
 */
export async function h264Args(
  context: HandlerContext<unknown>,
  bitrate: number,
  { audioBitrate }: { audioBitrate?: number } = {},
): Promise<string[]> {
  const { ffmpeg } = context.ffmpeg();
  const [video, audio] = await Promise.all([
    pickH264Encoder(ffmpeg),
    pickAacEncoder(ffmpeg),
  ]);
  return [
    '-c:v',
    video,
    '-b:v',
    String(Math.max(100_000, Math.round(bitrate))),
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    audio,
    '-b:a',
    audioBitrate ? String(Math.round(audioBitrate)) : '128k',
    '-movflags',
    '+faststart',
  ];
}

/** The audio formats the audio tools offer, as their options name them.
 *  ALAC is Apple Lossless, in an .m4a file. */
export const audioFormats = [
  'MP3',
  'M4A',
  'WAV',
  'FLAC',
  'OGG',
  'Opus',
  'AIFF',
  'ALAC',
] as const;
export type AudioFormat = (typeof audioFormats)[number];

/** The formats that are lossless, so a bitrate means nothing for them. */
export const losslessFormats = ['WAV', 'FLAC', 'AIFF', 'ALAC'] as const;

/** Whether a format is lossless, so a bitrate means nothing for it. */
export const lossless = (format: string) =>
  (losslessFormats as readonly string[]).includes(format);

/** Codecs that keep every sample as it was recorded. Everything else
 *  (MP3, AAC, Vorbis, Opus, WMA…) left some of the sound out. */
export const losslessCodec = (codec: string) =>
  codec.startsWith('pcm_') ||
  [
    'flac',
    'alac',
    'wavpack',
    'ape',
    'tta',
    'wmalossless',
    'mlp',
    'truehd',
    'als',
  ].includes(codec);

/** What `audioArgs` needs to know of the sound it encodes, to keep within
 *  what the format holds and to keep its bit depth. */
export type AudioSource = Pick<AudioStream, 'sampleRate' | 'channels'> &
  Partial<Pick<AudioStream, 'codec' | 'bits'>>;

/** What a format can hold, where it holds less than a source may have. */
const formatLimits: Partial<
  Record<string, { sampleRate?: number; channels?: number }>
> = {
  MP3: { sampleRate: 48_000, channels: 2 },
  // Apple's AAC encoder refuses anything over 48 kHz.
  M4A: { sampleRate: 48_000, channels: 8 },
  FLAC: { channels: 8 },
  ALAC: { channels: 8 },
  OGG: { channels: 8 },
  Opus: { channels: 8 },
};

/**
 * Vorbis's quality (0–10) for about `kbps` in stereo. libvorbis refuses a
 * bitrate it can't make at the source's rate and channels (320 kbps in
 * mono, or at 96 kHz), so it is given a quality, which it always takes.
 */
export function vorbisQuality(kbps: number) {
  const steps: [number, number][] = [
    [64, 0],
    [80, 1],
    [96, 2],
    [112, 3],
    [128, 4],
    [160, 5],
    [192, 6],
    [224, 7],
    [256, 8],
    [320, 9],
  ];
  if (kbps <= steps[0][0]) return 0;
  for (let i = 1; i < steps.length; i++) {
    const [hiKbps, hiQ] = steps[i];
    const [loKbps, loQ] = steps[i - 1];
    if (kbps <= hiKbps) {
      const q = loQ + ((kbps - loKbps) / (hiKbps - loKbps)) * (hiQ - loQ);
      return Math.round(q * 10) / 10;
    }
  }
  return 9;
}

/** The uncompressed sample format that keeps a source's bit depth: float
 *  stays float, 17–24 bits stay 24, more stay 32, and the rest (and every
 *  lossy source, which has no bit depth of its own) are 16. */
function pcmFor(source: AudioSource | null, endian: 'le' | 'be') {
  const codec = source?.codec ?? '';
  if (/^pcm_f(32|64)/.test(codec)) return `pcm_f32${endian}`;
  const bits = codec && losslessCodec(codec) ? (source?.bits ?? 16) : 16;
  const depth = bits > 24 ? 32 : bits > 16 ? 24 : 16;
  return `pcm_s${depth}${endian}`;
}

/**
 * The encoder arguments and file extension for one of `audioFormats`, at
 * `kbps` where the format takes a bitrate (MP3, M4A, OGG, Opus). Throws a
 * message a person can act on for an unknown format or a missing encoder.
 *
 * Given the `source` sound, it also keeps within what the format holds
 * (MP3: stereo at up to 48 kHz; M4A: up to 48 kHz; most: up to 8
 * channels), saying what it lowered in `fitted`, and WAV and AIFF keep its
 * bit depth (FLAC and ALAC keep it on their own). Without one, WAV and
 * AIFF are 16-bit.
 */
export async function audioArgs(
  context: HandlerContext<unknown>,
  format: string,
  kbps = 192,
  source: AudioSource | null = null,
): Promise<{
  ext: string;
  args: string[];
  fitted: { sampleRate?: number; channels?: number };
}> {
  const { ffmpeg } = context.ffmpeg();
  const bitrate = ['-b:a', `${Math.round(kbps)}k`];
  const limit = formatLimits[format] ?? {};
  const fitted: { sampleRate?: number; channels?: number } = {};
  if (limit.sampleRate && (source?.sampleRate ?? 0) > limit.sampleRate) {
    fitted.sampleRate = limit.sampleRate;
  }
  if (limit.channels && (source?.channels ?? 0) > limit.channels) {
    fitted.channels = limit.channels;
  }
  const fit = [
    ...(fitted.sampleRate ? ['-ar', String(fitted.sampleRate)] : []),
    ...(fitted.channels ? ['-ac', String(fitted.channels)] : []),
  ];
  const made = (ext: string, args: string[]) => ({
    ext,
    args: [...args, ...fit],
    fitted,
  });
  switch (format) {
    case 'MP3':
      return made('mp3', [
        '-c:a',
        await pickEncoder(
          ffmpeg,
          ['libmp3lame'],
          "This FFmpeg can't make MP3 files.",
        ),
        ...bitrate,
      ]);
    case 'M4A':
      return made('m4a', ['-c:a', await pickAacEncoder(ffmpeg), ...bitrate]);
    case 'ALAC':
      return made('m4a', ['-c:a', 'alac']);
    case 'WAV':
      return made('wav', ['-c:a', pcmFor(source, 'le')]);
    case 'AIFF':
      // AIFF keeps its tags and cover art only as ID3.
      return made('aiff', ['-c:a', pcmFor(source, 'be'), '-write_id3v2', '1']);
    case 'FLAC':
      return made('flac', ['-c:a', 'flac']);
    case 'OGG':
      return made('ogg', [
        '-c:a',
        await pickEncoder(
          ffmpeg,
          ['libvorbis'],
          "This FFmpeg can't make OGG files.",
        ),
        '-q:a',
        String(vorbisQuality(kbps)),
      ]);
    case 'Opus': {
      // Opus takes up to 256 kbps a channel, and is always 48 kHz inside.
      const channels = Math.min(8, source?.channels ?? 2);
      return made('opus', [
        '-c:a',
        await pickEncoder(
          ffmpeg,
          ['libopus'],
          "This FFmpeg can't make Opus files.",
        ),
        '-b:a',
        `${Math.min(Math.round(kbps), 256 * channels)}k`,
        '-ar',
        '48000',
      ]);
    }
    default:
      throw new Error(
        `Offlane can't make ${format || 'that kind of'} audio files.`,
      );
  }
}

/** Bits per second a lossy re-encode keeps from its source: the audio
 *  stream's, else the file's, within 64–320 kbps; 192 kbps if unknown. */
export const sourceAudioKbps = (media: MediaInfo) =>
  Math.min(
    320,
    Math.max(
      64,
      Math.round((media.audio?.bitrate ?? media.bitrate ?? 192_000) / 1000),
    ),
  );

/** Uncompressed sample formats kept as they are, by container. */
const keptPcm = {
  wav: ['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_u8'],
  aiff: ['pcm_s16be', 'pcm_s24be', 'pcm_s32be', 'pcm_f32be'],
};

/**
 * The output arguments that re-encode a file's sound in the format it came
 * in, for a tool that changes the sound and should hand back the same kind
 * of file (Clean Up Audio, Trim Audio): the same container (by `input`'s
 * extension) and codec, at the source's bitrate and sample rate, with any
 * cover art and tags. A format Offlane can't make (WMA) comes out as M4A,
 * and `note` says so.
 *
 * `args` holds the maps (the first audio stream, and cover art where the
 * container keeps it), so add only the filters and the output path, which
 * ends in `ext`.
 */
export async function sameAudioFormat(
  context: HandlerContext<unknown>,
  input: string,
  media: MediaInfo,
): Promise<{ ext: string; args: string[]; note: string | null }> {
  const { ffmpeg } = context.ffmpeg();
  const from = /\.([^./\\]+)$/.exec(input)?.[1]?.toLowerCase() ?? '';
  const codec = media.audio?.codec ?? '';
  const kbps = sourceAudioKbps(media);
  // Filters such as loudnorm change the rate, so it is always set.
  const rate = (hz = media.audio?.sampleRate ?? 48_000) => ['-ar', String(hz)];
  const sound = ['-map', '0:a:0'];
  // An audio file's only pictures are its cover art (probeMedia leaves
  // them out of `video`); a real video track isn't kept.
  const cover = media.video
    ? []
    : ['-map', '0:v?', '-c:v', 'copy', '-disposition:v', 'attached_pic'];
  const made = (ext: string, args: string[], withCover = false) => ({
    ext,
    args: [...sound, ...(withCover ? cover : []), ...args],
    note: null,
  });
  const pcm = (kept: string[], fallback: string) =>
    kept.includes(codec) ? codec : fallback;
  const opus = async () =>
    pickEncoder(ffmpeg, ['libopus'], "This FFmpeg can't make Opus files.");

  switch (from) {
    case 'mp3':
      return made(
        'mp3',
        [...(await audioArgs(context, 'MP3', kbps)).args, ...rate()],
        true,
      );
    case 'm4a':
      return made(
        'm4a',
        codec === 'alac'
          ? ['-c:a', 'alac', ...rate()]
          : [...(await audioArgs(context, 'M4A', kbps)).args, ...rate()],
        true,
      );
    case 'aac':
      return made('aac', [
        '-c:a',
        await pickAacEncoder(ffmpeg),
        '-b:a',
        `${kbps}k`,
        ...rate(),
      ]);
    case 'wav':
      return made('wav', ['-c:a', pcm(keptPcm.wav, 'pcm_s16le'), ...rate()]);
    case 'aiff':
    case 'aif':
      return made(from, ['-c:a', pcm(keptPcm.aiff, 'pcm_s16be'), ...rate()]);
    case 'flac':
      return made('flac', ['-c:a', 'flac', ...rate()], true);
    case 'ogg':
      return made(
        'ogg',
        codec === 'opus'
          ? ['-c:a', await opus(), '-b:a', `${kbps}k`, ...rate(48_000)]
          : [...(await audioArgs(context, 'OGG', kbps)).args, ...rate()],
      );
    case 'opus':
      // Opus is always 48 kHz inside.
      return made('opus', [
        '-c:a',
        await opus(),
        '-b:a',
        `${kbps}k`,
        ...rate(48_000),
      ]);
    default: {
      const m4a = made(
        'm4a',
        [...(await audioArgs(context, 'M4A', kbps)).args, ...rate()],
        true,
      );
      const name = from ? from.toUpperCase() : 'this kind of';
      return {
        ...m4a,
        note: `Saved as M4A, as Offlane can’t make ${name} files.`,
      };
    }
  }
}

/** The video formats Convert Video offers, as its options name them. */
export const videoFormats = ['MP4', 'MOV', 'WebM', 'MKV', 'AVI'] as const;

/**
 * The encoder arguments and file extension for one of `videoFormats`:
 * MP4 and MOV as H.264 and AAC (see `h264Args`), WebM as VP9 and Opus, MKV
 * as a copy of every stream (Matroska holds almost anything), AVI as
 * MPEG-4 Part 2 and MP3. Add the maps and output path.
 */
export async function videoArgs(
  context: HandlerContext<unknown>,
  format: string,
  bitrate: number,
): Promise<{ ext: string; args: string[] }> {
  const { ffmpeg } = context.ffmpeg();
  switch (format) {
    case 'MP4':
    case 'MOV':
      return {
        ext: format.toLowerCase(),
        args: await h264Args(context, bitrate),
      };
    case 'WebM':
      return {
        ext: 'webm',
        args: [
          '-c:v',
          await pickEncoder(
            ffmpeg,
            ['libvpx-vp9'],
            "This FFmpeg can't make WebM video.",
          ),
          '-crf',
          '32',
          '-b:v',
          '0',
          '-row-mt',
          '1',
          '-deadline',
          'good',
          '-cpu-used',
          '4',
          '-c:a',
          await pickEncoder(
            ffmpeg,
            ['libopus'],
            "This FFmpeg can't make WebM audio.",
          ),
          '-b:a',
          '128k',
        ],
      };
    case 'MKV':
      return { ext: 'mkv', args: ['-c', 'copy'] };
    case 'AVI':
      return {
        ext: 'avi',
        args: [
          '-c:v',
          'mpeg4',
          '-q:v',
          '4',
          '-c:a',
          await pickEncoder(
            ffmpeg,
            ['libmp3lame'],
            "This FFmpeg can't make AVI audio.",
          ),
          '-b:a',
          '192k',
        ],
      };
    default:
      throw new Error(
        `Offlane can't make ${format || 'that kind of'} video files.`,
      );
  }
}

/** Seconds as the messages show them: "12.5 s". */
const seconds = (value: number) => `${Math.round(value * 10) / 10} s`;

/**
 * Checks a Start and End (in seconds) against a file's length and returns
 * the part to keep: `start` and `length`, and `inputArgs` to put before the
 * file's `-i` (reading only that part, cut on the exact frame when the
 * output is re-encoded). End is capped at the length. Throws a message a
 * person can act on.
 */
export function timeRange(
  range: { start: number; end: number },
  duration: number | null,
): { start: number; length: number; inputArgs: string[] } {
  const { start } = range;
  if (!Number.isFinite(start) || start < 0) {
    throw new Error("Start can't be before the beginning.");
  }
  if (!Number.isFinite(range.end) || range.end <= start) {
    throw new Error('End must be after Start.');
  }
  if (duration !== null && start >= duration) {
    throw new Error(
      `Start is after the end of the file, which is ${seconds(duration)} long.`,
    );
  }
  const end = duration === null ? range.end : Math.min(range.end, duration);
  const length = end - start;
  return {
    start,
    length,
    inputArgs: ['-ss', String(start), '-t', String(length)],
  };
}

// Speeds, as Change Speed's editor works them out too.
export { lengthAt, parseSpeed, tempoSteps } from '../shared/speed';

// The box Crop Video keeps, as its editor works it out too.
export { boxOf, isWhole, minCrop } from '../shared/cropBox';

// Picture shapes, as Change Aspect Ratio's editor works them out too.
export {
  aspectPlan,
  parseRatio,
  type AspectFit,
  type AspectPlan,
} from '../shared/aspectFrame';

// Picture sizes, as Resize Video's editor works them out too.
export {
  fitInside,
  maxSide,
  minSide,
  parseSize,
  sizeLabel,
  type FrameSize,
} from '../shared/frameSize';

// A video's audio tracks, as Extract Audio's track picker lists them too.
export { audioTracks } from '../src/media';
export {
  type AudioTrack,
  codecName,
  channelsName,
  originalFile,
} from '../shared/audioTracks';

// Subtitles burnt in by libass, drawn in the app's own Noto Sans, written
// as TrueType into a folder of the run's own.
export { writeSubtitleFonts } from '../src/media/fontsDir';

// Saving an output safely: made in a temporary folder beside it, moved into
// place when whole, never over a file that is there.
export {
  plainFileError,
  workFolderPrefix,
  writeOutput,
} from '../src/tools/output';

// Images, worked on in their own process (src/images). `imageRunner`
// is that process, for a handler that needs a picture made over before it
// does its own work with it.
export { plannedExtension, runImage } from '../src/images/run';
export { fitImage } from '../src/images/fit';
export { imageRunner } from '../src/images/pool';
export { convertFormats } from '../src/images/formats';
// What kind of picture a file is, camera RAW files included: the one
// decision every tool makes before it opens a picture or hands it on.
export { imageKindOf } from '../src/images/kind';
// Screen recordings made easier to follow, from what was noted as they
// were made.
export { eventsBeside, followWork } from '../src/capture/follow';
export { FOLLOW_WORDS, nothingToShow, zoomsOf } from '../shared/capture/follow';
export { appLetters } from '../src/images/letters';
export {
  cameraPreview,
  jobRawReader,
  withPreviewOffer,
} from '../src/images/raw/cameraPreview';
export { RAW_PROGRAM } from '../src/toolkits/catalog';
export { isRawName } from '../shared/images/raw';
export { turnOf, widthOf, type ImageOp } from '../src/images/plan';

// macOS's own engines, or a downloaded one, for the tool's Engine option
// (src/engines): a handler names the work, never a program.
export {
  EngineError,
  engineHasAnswered,
  engineOffersFor,
  firstEngineFor,
  runEngine,
} from '../src/engines';
export { HelperError } from '../src/helper/run';
export { recognizeText } from '../src/engines/recognizeText';
// Office files to PDF and back, and PDF/A copies, by the Documents
// toolkit's converter: a handler names the work and the files, never the
// program.
export {
  DocumentConvertError,
  documentConverterAvailable,
  officeToPdf,
  pdfToOffice,
  pdfToPdfa,
} from '../src/engines/documents';
export { OFFICE_CONVERT } from '../src/toolkits/catalog';
// Documents turned into each other by the document converter, downloaded
// in Settings › Engines: a handler names the files, never the program.
export {
  type ConvertDocumentResult,
  convertDocument,
} from '../src/engines/pandoc';
export type { LeftOutWhy } from '../src/engines/linkedPictures';
export {
  type DocumentConvertFrom,
  documentConvertKind,
} from '../shared/documentFormats';
// Markdown, HTML, books and comics made into PDFs with nothing to download:
// pages printed, books laid out by the PDF engine (src/pdf/convert.ts).
export { CANT_CONVERT, convertToPdf } from '../src/pdf/convert';
export { isPaper, type Paper } from '../src/pdf/print';
export { convertKindOf } from '../shared/pdf/convert';
export { toolkitsForFiles } from '../shared/toolkits';
// A PDF's own text as a page of HTML or an EPUB book, which the Office
// document converter doesn't make (src/pdf/textDocuments.ts); and whether
// a PDF is locked, so a copy is unlocked for the converter only when it is.
export { epubDocument, htmlDocument } from '../src/pdf/textDocuments';
// A PDF's text with pictures of its scanned pages, as a Word, OpenDocument
// or RTF document, for when the converter gives back one with no text
// (src/pdf/layerDocuments.ts); and whether a converted document has any
// text or pictures in it at all.
export {
  type LayerPage,
  type LayerParagraph,
  type LayerPicture,
  isLayerFormat,
  layerDocument,
} from '../src/pdf/layerDocuments';
export {
  countWords,
  documentContent,
  shareFound,
} from '../src/engines/documentContent';
export { pdfFound } from '../src/pdf/facts';
export { cleanName } from '../shared/pdf/names';
export {
  OFFICE_TO_PDF_EXTENSIONS,
  PDF_TO_OFFICE_FORMATS,
  PDFA_LEVELS,
  isOfficeToPdfExtension,
  isPdfToOfficeFormat,
  isPdfaLevel,
} from '../shared/documentFormats';
// A person's files as the helper takes them: a name with a line break in it
// is given as a link with a plain name.
export { checkHelperOutput, helperPaths } from '../src/helper/paths';

// Record Audio's conversion on macOS's engine: afconvert, on every Mac.
export {
  AFCONVERT_EXTENSIONS,
  aacBitrate,
  afconvertArgs,
  isAfconvertFormat,
  runAfconvert,
} from '../src/media/afconvert';
// Any document a text tool is given, as text: Markdown and subtitles as
// they are, Word, RTF, HTML and PDF files through macOS and the PDF reader.
export { DocumentError, readDocument } from '../src/text/read';

// PDFs, worked on in processes of their own (src/pdf): `pdf` runs a
// job and saves what it made; `readPlan` checks the pages a screen chose;
// `pdfPassword` gives the password a password option's ticket stands for;
// `pdfPasswords` gives those of a job's inputs, from the ticket a PDF
// screen's run names all its files' passwords by.
export { runPdf as pdf, readPlan } from '../src/pdf/run';
export {
  takeSecret as pdfPassword,
  takeFileSecrets as pdfPasswords,
} from '../src/pdf/secrets';

// How many pages a PDF has and their labels, read before a job is run on
// it, so pages a person typed can be read as the ones they mean.
export { pdfPages } from '../src/pdf/facts';

// The words on every page of a PDF, and a job run for work that saves
// nothing for the person (Extract Text draws scanned pages to read them).
export { PAGES_COPY_LIMITED, pdfText } from '../src/pdf/facts';
export { pdfJobs } from '../src/pdf/pool';

// Spreadsheets (Convert Spreadsheet), converted in a process of their own
// (src/sheets): each run's file, saved in the format chosen.
export { runSheets } from '../src/sheets/run';
export { isSheetFormat, SHEET_WORDS } from '../shared/sheets/formats';

// A saved signature's picture as a PNG, by the id a screen placed it by.
export { SignatureGone, signaturePng } from '../src/pdf/signatures';

// Renaming files in place (Batch Rename): what the page's list was told of
// them, and the renames themselves, all or none, kept for Undo.
export { renameInfo, stampOf } from '../src/tools/renameInfo';
export { offeredRawReader } from '../src/engines/libraw';
export { renameAll } from '../src/tools/journal';

// Archives (Create Archive, Extract Archive): the argument lists the archive
// program macOS ships is run with, and what is decided around a run.
export {
  ARCHIVER,
  createArgs,
  extractArgs,
  listArgs,
  namesEntry,
} from '../shared/archive/args';
export {
  CANT_SAVE_BESIDE,
  EMPTY_ARCHIVE,
  ESCAPES,
  escapes,
  failureWords,
  MAX_NUMBERED,
  NO_FOLDER,
  numbered,
  SAME_NAME,
  sameName,
  worse,
} from '../shared/archive/entries';
export type { ArchiveProblem } from '../shared/archive/entries';
export {
  archiveName,
  archiveStem,
  createFormat,
} from '../shared/archive/formats';

// What a tool's handler and the files only it uses take from shared/. A
// tool reaches shared/ only through here or ./options, so what it depends
// on is in one place.
export { engineDefinition, MACOS } from '../shared/engines';
export type {
  HelperErrorCode,
  HelperWord,
  LanguageStatus,
  RecognizedLine,
} from '../shared/helper/protocol';
export { FIRST_MACOS, languageLabel } from '../shared/helper/reasons';
export {
  CUTOUT_EXTENSIONS,
  cutoutChoice,
  noSubject,
  PREVIEW_SIDE,
} from '../shared/images/cutout';
export type { CutoutChoice } from '../shared/images/cutout';
export {
  pictureSize,
  pictureTooLarge,
  SIZE_BYTES,
} from '../shared/images/size';
export {
  macosTakesSound,
  replaceAudioGain,
  subtitleSize,
} from '../shared/media/engines';
export {
  replaceAudioArgs,
  replaceAudioOutput,
  volumes,
} from '../shared/media/replaceAudio';
export type { Volume } from '../shared/media/replaceAudio';
export {
  ASS_LOOK_KEPT,
  ASS_TAMED,
  checkSubtitles,
  forceStyle,
  heardSubtitles,
  MAX_SUBTITLE_BYTES,
  NONE_HEARD,
  NONE_SHOWN,
  previewTime,
  SAMPLE_NOTE,
  sampleSubtitles,
  subtitleLook,
  subtitlesFilter,
} from '../shared/media/subtitles';
export type {
  CheckedSubtitles,
  SubtitleStyle,
  TextSize,
} from '../shared/media/subtitles';
export { WAV_HEADER_BYTES, wavFormatOf } from '../shared/media/wav';
export { COMPRESS_PRESETS, sizeWords } from '../shared/pdf/compress';
export { readFilled } from '../shared/pdf/fill';
export { textPictureName } from '../shared/pdf/forText';
export type { Placed, SheetPlan } from '../shared/pdf/jobs';
export { LOCKED_SUFFIX, NO_NEW_PASSWORD } from '../shared/pdf/lock';
export { CLEAN_SUFFIX, notCleaned } from '../shared/pdf/metadata';
export type { MetadataChoice } from '../shared/pdf/metadata';
export {
  fitLines,
  MAX_SEARCH_CHARS,
  searchableNote,
} from '../shared/pdf/searchable';
export type { SearchPage } from '../shared/pdf/searchable';
export {
  facingOf,
  marginOf,
  paperOf,
  readTurns,
  TURNS_UNREADABLE,
} from '../shared/pdf/sheets';
export { readStamp, STAMP_UNREADABLE } from '../shared/pdf/stamp';
export {
  LIMITS_STAYED,
  NOT_OWNER,
  notDone,
  UNLOCKED_SUFFIX,
} from '../shared/pdf/unlock';
export { addAnswer, nothingKnown, renameFiles } from '../shared/rename/info';
export { orderFiles } from '../shared/rename/order';
export { planRenames } from '../shared/rename/problems';
export { heldToShown, inputsProblem } from '../shared/rename/run';
export {
  estimateTokens,
  paragraphsOf,
  PART_GAP,
  RoundsError,
  summarizeInRounds,
  textBudget,
  tokensPerChar,
} from '../shared/text/chunks';
export type { PartAnswer } from '../shared/text/chunks';
export { capText, cutNote, MAX_DOCUMENT_CHARS } from '../shared/text/detect';
export {
  joinLines,
  layoutPages,
  layoutParagraphs,
  layoutText,
  writeParagraphs,
} from '../shared/text/layout';
export type { PageLines, TextFormat } from '../shared/text/layout';
export {
  inBatches,
  joinPages,
  pagesToRecognize,
  pdfLines,
  readNote,
  readProgress,
  RECOGNIZE_BATCH,
} from '../shared/text/pdfText';
export type { PageFacts } from '../shared/text/pdfText';
export {
  liveText,
  transcriptExt,
  writeTranscript,
} from '../shared/text/subtitles';
export type { Segment, TranscriptFormat } from '../shared/text/subtitles';
export { batchesOf, translateDocument } from '../shared/text/translateJoin';
export type { TranslatedKind } from '../shared/text/translateJoin';

// Cutting a recording's pauses, and "um" and "uh" from its words, joined
// with short fades (Cut Silences).
export { readLoudness } from '../src/media/loudness';
export { joinGraph, keptSeconds, onFrames } from '../shared/media/cuts';
export {
  FILLER_LANGUAGES,
  FILLERS_NEED_WHISPER,
  fillerEngine,
  fillerPrompt,
  pauseSettings,
  planSilences,
  silencesNote,
} from '../shared/media/silences';
export { tidyWords } from '../shared/text/words';

// Cutting a recording by its words: the page's plan checked, each cut
// moved to the quiet, and the subtitles of what is kept (Cut by Words).
export {
  type CutPlan,
  cutCues,
  NOTHING_STRUCK,
  readCutPlan,
  snapSpans,
  spansByWords,
  subtitlesFile,
  wordsPrint,
} from '../shared/media/cutWords';
export { knownWordsOf } from '../src/media/fileWords';
export type { TimeRange } from '../shared/text/words';

// The cutter Cut Silences and Cut by Words share: a recording made again
// from the stretches of it that are kept, joined in order by FFmpeg (see
// shared/media/cuts.ts). A video's picture and sound are cut alike, so they
// stay together however many cuts there are, and re-encoded as H.264 and
// AAC in MP4; a sound file comes back in the format it came in.
/** The longest filter graph given to FFmpeg as an argument, in characters;
 *  a longer one is written to a file it reads. */
export const INLINE_GRAPH = 64 * 1024;

/** Said where the cuts would leave nothing. */
export const NOTHING_LEFT = 'Cutting these would leave nothing of the file.';

/** How a file is to be cut: as a video, or as sound in its own format. */
export type CutFormat = {
  /** The format a sound file is kept in; null for a video. */
  sound: { ext: string; args: string[]; note: string | null } | null;
  /** The extension of what is made. */
  ext: string;
};

/**
 * How `input` is cut: a video as MP4, a sound file in its own format.
 * Worked out before any work, so a format that can't be kept is said at
 * once.
 */
export async function cutFormat(
  context: HandlerContext<unknown>,
  input: string,
  media: MediaInfo,
): Promise<CutFormat> {
  const sound = media.video
    ? null
    : await sameAudioFormat(context, input, media);
  // Its maps are swapped for the graph's: the sound comes from there.
  if (sound && (sound.args[0] !== '-map' || sound.args[1] !== '0:a:0')) {
    throw new Error('The sound’s format couldn’t be kept.');
  }
  return { sound, ext: sound?.ext ?? 'mp4' };
}

/**
 * Writes `input` with only the stretches `kept` of it, `length` seconds
 * long, into `dir`, as `format` says, the bar moving through `span`. A
 * video's stretches are first moved to whole frames. Answers the file made
 * and the stretches as they were cut, for anything timed to match (its
 * subtitles). Throws NOTHING_LEFT where nothing is kept.
 */
export async function cutKept(
  context: HandlerContext<unknown>,
  {
    input,
    media,
    format,
    kept: given,
    length,
    dir,
    span,
  }: {
    input: string;
    media: MediaInfo;
    format: CutFormat;
    kept: readonly TimeRange[];
    length: number;
    dir: string;
    span: [number, number];
  },
): Promise<{ file: string; ext: string; kept: TimeRange[] }> {
  const picture = media.video;
  const kept = picture
    ? onFrames(given, picture.fps, length)
    : given.map((range) => ({ ...range }));
  const graph = joinGraph(kept, length, { video: picture !== null });
  if (!graph) throw new Error(NOTHING_LEFT);
  let graphArgs = ['-filter_complex', graph];
  if (graph.length > INLINE_GRAPH) {
    const file = path.join(dir, 'cuts.txt');
    await writeFile(file, graph, 'utf8');
    graphArgs = ['-/filter_complex', file];
  }
  const { sound, ext } = format;
  const out = path.join(dir, `cut.${ext}`);
  const outputArgs = sound
    ? [
        '-map',
        '[a]',
        ...sound.args.slice(2),
        ...(ext === 'm4a' ? ['-movflags', '+faststart'] : []),
      ]
    : [
        '-map',
        '[v]',
        '-map',
        '[a]',
        ...(await h264Args(context, sourceVideoBitrate(media))),
      ];
  await runFfmpeg(
    context,
    ['-i', fileInput(input), ...graphArgs, ...outputArgs, out],
    keptSeconds(kept),
    { span },
  );
  return { file: out, ext, kept };
}

// Speech, heard as timed lines: Transcribe's job, which Burn In Subtitles
// also runs when its subtitles are heard from the video. The engine's
// reasons come out as they are, as HelperError, so each tool says them in
// its own words (see shared/text/speechProblems.ts).
export {
  languageProblem,
  MAX_SPEECH_SECONDS,
  NO_SOUND,
  NO_SPEECH,
  speechTooLong,
  transcribeProblem,
} from '../shared/text/speechProblems';

/**
 * How speech in `language` stands on `engine`: on this Mac, to be
 * downloaded, or not a language it can do. Asked before any work, so a
 * language still to be downloaded costs nothing.
 */
export async function speechLanguageStatus(
  context: HandlerContext<unknown>,
  engine: string,
  language: string,
): Promise<LanguageStatus> {
  const { status } = await runEngine(
    'speech',
    engine,
    { command: 'speech-language', input: { language, install: false } },
    { signal: context.signal },
  );
  return status;
}

/**
 * Makes the run's input's sound into what speech engines read (16 kHz
 * mono 16-bit WAV) at `sound`: by macOS (the helper's extract-audio) when
 * `by` is its engine, else by FFmpeg, no more than a second past the most
 * that can be heard, filling the bar through `span`.
 */
async function takeSound(
  context: HandlerContext<unknown>,
  {
    by,
    sound,
    seconds,
    span,
  }: {
    by: string;
    sound: string;
    seconds: number | null;
    span: [number, number];
  },
): Promise<void> {
  const [from, to] = span;
  if (by !== MACOS) {
    await runFfmpeg(
      context,
      [
        '-i',
        fileInput(context.input),
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        '-map_metadata',
        '-1',
        // A second past the most heard, so a file whose length wasn't
        // known is told from one that just fits.
        '-t',
        String(MAX_SPEECH_SECONDS + 1),
        sound,
      ],
      seconds,
      { span },
    );
    return;
  }
  // Made in the run's own folder, which is in the save folder: one whose
  // name the helper can't be given is said, in words.
  checkHelperOutput(sound);
  const given = await helperPaths([context.input]);
  try {
    await runEngine(
      'media',
      MACOS,
      {
        command: 'extract-audio',
        input: { media: given.paths[0], out: sound },
      },
      {
        signal: context.signal,
        ...(seconds !== null && { inputSeconds: seconds }),
        onProgress: (fraction) =>
          context.progress(
            fraction === null ? null : from + fraction * (to - from),
          ),
      },
    );
  } catch (error) {
    if (context.signal.aborted) throw new Error('Cancelled');
    // Said in the tool's words, as any other of the engine's reasons.
    if (error instanceof HelperError || error instanceof EngineError) {
      throw error;
    }
    throw new Error('macOS couldn’t take the sound out of this file.');
  } finally {
    await given.done();
  }
}

/**
 * The speech in the run's input as timed lines, heard by `engine` in
 * `language`. Its sound is first made into what speech engines read (16
 * kHz mono WAV) in `dir`, a folder of the run's own, which the caller
 * removes: by macOS where `soundBy` is its engine, so no FFmpeg is needed,
 * else by FFmpeg. The bar moves through `span`: the sound takes its first
 * tenth, as it takes seconds even for an hour. Each line is handed to
 * `onSegment` as it is heard. With `onWords`, the engine is asked for each
 * word and its times too, which are handed to it as they come; with
 * `vocabulary`, the engine is told those words are likely. Sound
 * longer than can be heard in one go is refused, in words, before any work
 * where its length is known (macOS always says it), and else once made, of
 * which FFmpeg never writes more than that.
 */
export async function transcribeSpeech(
  context: HandlerContext<unknown>,
  {
    engine,
    language,
    media,
    dir,
    soundBy,
    span = [0, 100],
    onSegment,
    onWords,
    vocabulary,
  }: {
    engine: string;
    language: string;
    media: MediaInfo;
    dir: string;
    /** The engine that takes the sound out: macOS's, or anything else
     *  for FFmpeg. */
    soundBy: string;
    span?: [number, number];
    onSegment?: (segment: Segment, all: readonly Segment[]) => void;
    onWords?: (words: HelperWord[]) => void;
    vocabulary?: string[];
  },
): Promise<Segment[]> {
  const [from, to] = span;
  const longer = speechTooLong(media.duration);
  if (longer) throw new Error(longer);
  const prepared = from + (to - from) / 10;
  const sound = path.join(dir, 'sound.wav');
  await takeSound(context, {
    by: soundBy,
    sound,
    seconds: media.duration,
    span: [from, prepared],
  });
  context.progress(prepared);
  // Its length, from its size: 16,000 samples of two bytes a second, after
  // a header of a few dozen bytes.
  const seconds = Math.max(0, ((await stat(sound)).size - 44) / 32_000);
  const made = speechTooLong(seconds);
  if (made) throw new Error(made);
  const segments: Segment[] = [];
  await runEngine(
    'speech',
    engine,
    {
      command: 'transcribe',
      input: {
        audio: sound,
        language,
        ...(onWords && { words: true }),
        ...(vocabulary?.length && { vocabulary }),
      },
    },
    {
      signal: context.signal,
      inputSeconds: media.duration ?? seconds,
      ...(onWords && { onWords }),
      onProgress: (fraction) =>
        context.progress(
          fraction === null ? null : prepared + fraction * (to - prepared),
        ),
      onSegment: (segment) => {
        segments.push(segment);
        onSegment?.(segment, segments);
      },
    },
  );
  return segments;
}
