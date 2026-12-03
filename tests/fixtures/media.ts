// Test clips and sounds, made by FFmpeg in the test that needs them, so
// nothing binary is kept in the repository and every test that needs a clip
// gets the same kind of one.
//
// They use only the encoders our own LGPL build of FFmpeg has (MPEG-4 Part 2
// video, AAC and PCM audio), so the same calls work with vendor/'s program on
// a Mac and with a system FFmpeg on Linux. Where there is no FFmpeg at all,
// `noFfmpeg` says why, for a test's `skip`.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { freshDir } from './texts';

/** The folder vendor/'s programs are in for this machine. */
const vendorBin = path.resolve(
  'vendor',
  `${process.platform === 'darwin' ? 'mac' : process.platform}-${process.arch}`,
  'bin',
);

/** `name` from vendor/ if it is there, else from the PATH, else null. */
function findProgram(name: string): string | null {
  const bundled = path.join(vendorBin, name);
  if (existsSync(bundled)) return bundled;
  const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], {
    encoding: 'utf8',
  });
  const at = found.stdout.trim();
  return found.status === 0 && at ? at : null;
}

/** The FFmpeg and FFprobe the fixtures use, or null where there are none. */
export const ffmpeg = findProgram('ffmpeg');
export const ffprobe = findProgram('ffprobe');

/** Why media fixtures can't be made here, or null if they can. */
export const noFfmpeg: string | null = !ffmpeg
  ? 'FFmpeg is not here (run npm run fetch-binaries, or install it)'
  : !ffprobe
    ? 'FFprobe is not here'
    : null;

/** Runs FFmpeg quietly; throws with its error output if it fails. */
function run(args: string[]): void {
  if (!ffmpeg) throw new Error(noFfmpeg ?? 'no FFmpeg');
  const result = spawnSync(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-nostdin',
    '-y',
    ...args,
  ]);
  if (result.status !== 0)
    throw new Error(`FFmpeg failed: ${String(result.stderr).trim()}`);
}

/** Checks a length in seconds: more than nothing, at most an hour. */
function checkSeconds(seconds: number): void {
  if (!(seconds > 0 && seconds <= 3600))
    throw new RangeError(
      `seconds must be more than 0 and at most 3600, not ${seconds}`,
    );
}

export type VideoFormat = 'mp4' | 'mov' | 'mkv';
export type AudioFormat = 'm4a' | 'wav';

export interface ClipOptions {
  /** How long, in seconds. 2 if not given. */
  seconds?: number;
  /** Width and height in pixels, each even. 320 × 240 if not given. */
  size?: readonly [width: number, height: number];
  /** Whether it has a sound track (a 440 Hz tone). True if not given. */
  audio?: boolean;
  /** The container. MP4 if not given. */
  format?: VideoFormat;
  /** The file's name without its extension. "clip" if not given. */
  name?: string;
}

/** A video of FFmpeg's test pattern (colour bars, a counter and a moving
 *  gradient) with, unless `audio` is false, a steady tone. Each call writes a
 *  new file in a folder of its own and gives its path. */
export function clip(options: ClipOptions = {}): string {
  const {
    seconds = 2,
    size = [320, 240],
    audio = true,
    format = 'mp4',
  } = options;
  checkSeconds(seconds);
  const [width, height] = size;
  for (const side of size) {
    if (!Number.isInteger(side) || side < 2 || side > 4096 || side % 2)
      throw new RangeError(
        `each side must be even, from 2 to 4096, not ${side}`,
      );
  }
  const out = path.join(
    freshDir('clip'),
    `${options.name ?? 'clip'}.${format}`,
  );
  run([
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${seconds}:size=${width}x${height}:rate=25`,
    ...(audio
      ? [
          '-f',
          'lavfi',
          '-i',
          `sine=frequency=440:sample_rate=48000:duration=${seconds},volume=12dB`,
        ]
      : []),
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    ...(audio ? ['-c:a', 'aac', '-b:a', '96k'] : []),
    '-shortest',
    out,
  ]);
  return out;
}

/** A video whose sound track is there but silent: what a tool that listens
 *  for speech must say it found none in. */
export function speechlessVideo(seconds = 2): string {
  checkSeconds(seconds);
  const out = path.join(freshDir('speechless'), 'speechless.mp4');
  run([
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${seconds}:size=320x240:rate=25`,
    '-f',
    'lavfi',
    '-i',
    `anullsrc=channel_layout=stereo:sample_rate=48000`,
    '-t',
    String(seconds),
    '-c:v',
    'mpeg4',
    '-q:v',
    '5',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    out,
  ]);
  return out;
}

export interface SoundOptions {
  /** The container: AAC in M4A, or PCM in WAV. M4A if not given. */
  format?: AudioFormat;
  /** The file's name without its extension. */
  name?: string;
}

/** Writes `seconds` of the sound `source` (a lavfi filter) as stereo. */
function sound(
  source: string,
  seconds: number,
  label: string,
  options: SoundOptions,
): string {
  checkSeconds(seconds);
  const { format = 'm4a' } = options;
  const out = path.join(freshDir(label), `${options.name ?? label}.${format}`);
  run([
    '-f',
    'lavfi',
    '-i',
    source,
    '-t',
    String(seconds),
    '-ac',
    '2',
    ...(format === 'wav'
      ? ['-c:a', 'pcm_s16le']
      : ['-c:a', 'aac', '-b:a', '128k']),
    out,
  ]);
  return out;
}

/** A steady tone of `frequency` Hz, loud enough to hear. */
export function tone(
  seconds = 2,
  options: SoundOptions & { frequency?: number } = {},
): string {
  const { frequency = 440 } = options;
  if (!(frequency >= 20 && frequency <= 20_000))
    throw new RangeError(
      `frequency must be from 20 to 20000 Hz, not ${frequency}`,
    );
  return sound(
    `sine=frequency=${frequency}:sample_rate=48000,volume=12dB`,
    seconds,
    'tone',
    options,
  );
}

/** Nothing but silence. */
export function silence(seconds = 2, options: SoundOptions = {}): string {
  return sound(
    'anullsrc=channel_layout=stereo:sample_rate=48000',
    seconds,
    'silence',
    options,
  );
}

// ---------------------------------------------------------------------------
// Looking at what was made

export interface MediaFacts {
  /** The container's length in seconds. */
  seconds: number;
  /** The first video stream's codec and size, or null if there is none. */
  video: { codec: string; width: number; height: number } | null;
  /** The first audio stream's codec and channels, or null if there is none. */
  audio: { codec: string; channels: number; sampleRate: number } | null;
}

/** What FFprobe says a file holds. */
export function probe(file: string): MediaFacts {
  if (!ffprobe) throw new Error(noFfmpeg ?? 'no FFprobe');
  const result = spawnSync(
    ffprobe,
    [
      '-v',
      'error',
      '-print_format',
      'json',
      '-show_format',
      '-show_streams',
      file,
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0)
    throw new Error(`FFprobe failed: ${result.stderr.trim()}`);
  const info = JSON.parse(result.stdout) as {
    format: { duration?: string };
    streams: {
      codec_type: string;
      codec_name: string;
      width?: number;
      height?: number;
      channels?: number;
      sample_rate?: string;
    }[];
  };
  const video = info.streams.find((s) => s.codec_type === 'video');
  const audio = info.streams.find((s) => s.codec_type === 'audio');
  return {
    seconds: Number(info.format.duration ?? NaN),
    video: video
      ? {
          codec: video.codec_name,
          width: video.width ?? 0,
          height: video.height ?? 0,
        }
      : null,
    audio: audio
      ? {
          codec: audio.codec_name,
          channels: audio.channels ?? 0,
          sampleRate: Number(audio.sample_rate ?? 0),
        }
      : null,
  };
}

/** The loudest sample of a file's sound, in dB below full scale: about -6 for
 *  `tone` (a little lower once AAC has encoded it), and -91, the lowest FFmpeg
 *  reports, for `silence`. */
export function peakDecibels(file: string): number {
  if (!ffmpeg) throw new Error(noFfmpeg ?? 'no FFmpeg');
  const result = spawnSync(
    ffmpeg,
    [
      '-hide_banner',
      '-nostdin',
      '-i',
      file,
      '-map',
      '0:a:0',
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ],
    { encoding: 'utf8' },
  );
  if (result.status !== 0)
    throw new Error(`FFmpeg failed: ${result.stderr.trim()}`);
  const peak = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(result.stderr);
  if (!peak) throw new Error('FFmpeg gave no loudness');
  return peak[1] === '-inf' ? -Infinity : Number(peak[1]);
}
