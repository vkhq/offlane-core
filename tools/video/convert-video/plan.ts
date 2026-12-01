// What Convert Video does with each stream of a file, for the container
// chosen: copied as it is wherever the container can hold it (fast, and
// nothing lost), re-encoded where it can't, and left out, with a note,
// where it can't be held at all. Decided here, from the file's streams, so
// every case is tested without FFmpeg.
import type { MediaStream } from '../../backend';

export type VideoFormat = 'MP4' | 'MOV' | 'WebM' | 'MKV' | 'AVI';

/** What a re-encode uses, from `videoArgs` for the format: the video's
 *  arguments, the audio encoder, and the container's own. */
export type Encoders = { video: string[]; audio: string; muxer: string[] };

/** Text subtitles: lines of text, which other text formats can hold. */
const textSubtitles = [
  'subrip',
  'srt',
  'ass',
  'ssa',
  'webvtt',
  'mov_text',
  'text',
];

/** What each container holds as it is. `null` for subtitles: none at all. */
const holds: Record<
  VideoFormat,
  {
    video: string[] | 'any';
    audio: string[] | 'any';
    /** The text subtitle format it takes, or 'any' (MKV keeps every kind,
     *  pictures too), or null for none. */
    subtitles: string | 'any' | null;
  }
> = {
  MP4: {
    video: ['h264', 'hevc', 'av1', 'vp9', 'mpeg4'],
    audio: ['aac', 'mp3', 'ac3', 'eac3', 'alac', 'opus'],
    subtitles: 'mov_text',
  },
  MOV: {
    video: ['h264', 'hevc', 'prores', 'mpeg4', 'mjpeg'],
    audio: [
      'aac',
      'alac',
      'mp3',
      'ac3',
      'eac3',
      'pcm_s16le',
      'pcm_s16be',
      'pcm_s24le',
      'pcm_s24be',
      'pcm_f32le',
    ],
    subtitles: 'mov_text',
  },
  WebM: {
    video: ['vp8', 'vp9', 'av1'],
    audio: ['opus', 'vorbis'],
    subtitles: 'webvtt',
  },
  MKV: { video: 'any', audio: 'any', subtitles: 'any' },
  AVI: {
    video: ['mpeg4', 'mjpeg', 'msmpeg4v3'],
    audio: ['mp3', 'ac3', 'pcm_s16le'],
    subtitles: null,
  },
};

const has = (list: string[] | 'any', codec: string) =>
  list === 'any' || list.includes(codec);

/** Whether a picture in `codec` is copied into `format` as it is, rather
 *  than re-encoded: the only way an HEVC video can go. */
export const copiesVideo = (format: VideoFormat, codec: string) =>
  has(holds[format].video, codec);

/** "1 subtitle track", "2 subtitle tracks". */
const tracks = (count: number, what: string) =>
  `${count} ${what} ${count === 1 ? 'track' : 'tracks'}`;

/** Bits per second for a re-encoded audio track: its own, within 96–320
 *  kbps; 192 kbps if unknown. */
const audioKbps = (stream: MediaStream) =>
  Math.min(320, Math.max(96, Math.round((stream.bitrate ?? 192_000) / 1000)));

export type ConvertPlan = {
  /** FFmpeg's arguments after the input, without the output path. */
  args: string[];
  /** Whether the picture is re-encoded (slow), rather than copied. */
  reencodes: boolean;
  /** What the person should know: what was left out or changed. */
  notes: string[];
};

/**
 * The arguments that convert a file with these `streams` into `format`.
 * `encoders` are what a re-encode uses (from `videoArgs`). Throws a
 * sentence a person can act on for a video that would need re-encoding
 * from a format Offlane can't decode (HEVC), naming the formats it can
 * still be copied into.
 */
export function planConvert(
  format: VideoFormat,
  streams: MediaStream[],
  encoders: Encoders,
  undecodable: (codec: string) => string | null,
): ConvertPlan {
  const holding = holds[format];
  const pictures = streams.filter((one) => one.type === 'video' && !one.cover);
  const [video] = pictures;
  if (!video) throw new Error('This file has no video to convert.');
  const sounds = streams.filter((one) => one.type === 'audio');
  const subtitles = streams.filter((one) => one.type === 'subtitle');
  const covers = streams.filter((one) => one.type === 'video' && one.cover);
  const notes: string[] = [];

  const copyVideo = has(holding.video, video.codec);
  const cantDecode = undecodable(video.codec);
  if (!copyVideo && cantDecode) {
    const into = (Object.keys(holds) as VideoFormat[]).filter((one) =>
      has(holds[one].video, video.codec),
    );
    // The message every video tool gives, and where it can go instead.
    throw new Error(
      `This video is in ${cantDecode}, which Offlane can’t convert yet. It can still go into ${into.join(', ').replace(/, (\w+)$/, ' or $1')}, as it is.`,
    );
  }

  const args = ['-map', `0:${video.index}`];
  for (const sound of sounds) args.push('-map', `0:${sound.index}`);
  const keptSubtitles =
    holding.subtitles === null
      ? []
      : holding.subtitles === 'any'
        ? subtitles
        : subtitles.filter((one) => textSubtitles.includes(one.codec));
  for (const subtitle of keptSubtitles)
    args.push('-map', `0:${subtitle.index}`);

  if (copyVideo) {
    args.push('-c:v', 'copy');
    // Apple's players play HEVC in MP4 and MOV only under this tag.
    if (video.codec === 'hevc' && (format === 'MP4' || format === 'MOV')) {
      args.push('-tag:v', 'hvc1');
    }
  } else {
    args.push(...encoders.video);
  }

  let soundsCopied = true;
  sounds.forEach((sound, i) => {
    if (has(holding.audio, sound.codec)) {
      args.push(`-c:a:${i}`, 'copy');
      return;
    }
    soundsCopied = false;
    args.push(`-c:a:${i}`, encoders.audio, `-b:a:${i}`, `${audioKbps(sound)}k`);
    // MP3, which AVI holds, is stereo at most.
    if (format === 'AVI' && (sound.channels ?? 2) > 2) {
      args.push(`-ac:a:${i}`, '2');
      notes.push('Surround sound was mixed down to stereo, as AVI holds MP3.');
    }
  });

  keptSubtitles.forEach((subtitle, i) => {
    const target =
      holding.subtitles === 'any'
        ? // Matroska holds every kind but MP4's own, which becomes SRT.
          subtitle.codec === 'mov_text'
          ? 'srt'
          : 'copy'
        : subtitle.codec === holding.subtitles
          ? 'copy'
          : (holding.subtitles as string);
    args.push(`-c:s:${i}`, target);
  });
  if (format === 'MKV') {
    // Fonts the subtitles use come along.
    args.push('-map', '0:t?', '-c:t', 'copy');
  }
  args.push(...encoders.muxer);

  const leftOut = subtitles.length - keptSubtitles.length;
  if (leftOut > 0) {
    notes.push(
      holding.subtitles === null
        ? `${format} can’t hold subtitles, so ${tracks(leftOut, 'subtitle')} ${leftOut === 1 ? 'was' : 'were'} left out.`
        : `${tracks(leftOut, 'picture subtitle')} ${leftOut === 1 ? 'was' : 'were'} left out, as ${format} holds only text subtitles.`,
    );
  }
  if (pictures.length > 1) {
    notes.push('Only the first video track was kept.');
  }
  if (covers.length > 0) notes.push('The cover picture was left out.');
  // Said only when it is true of everything: nothing left out either.
  if (copyVideo && soundsCopied && notes.length === 0) {
    notes.push('Nothing was re-encoded, so nothing was lost.');
  }
  return { args, reencodes: !copyVideo, notes };
}

/**
 * The parts of `videoArgs`'s arguments for a format: the video's (up to
 * `-c:a`), the audio encoder's name, and the rest, which are the
 * container's own (`-movflags +faststart`). The audio bitrate is left out:
 * each track gets its own.
 */
export function splitVideoArgs(args: string[]): Encoders {
  const audioAt = args.indexOf('-c:a');
  if (audioAt === -1) return { video: args, audio: 'copy', muxer: [] };
  const video = args.slice(0, audioAt);
  const audio = args[audioAt + 1];
  const rest = args.slice(audioAt + 2);
  const muxer: string[] = [];
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== '-b:a') muxer.push(rest[i], rest[i + 1]);
  }
  return { video, audio, muxer };
}
