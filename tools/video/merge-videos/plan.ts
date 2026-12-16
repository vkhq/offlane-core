// How Merge Videos joins its clips: as they are, when they are alike (the
// same codec, size, frame rate and sound), which is fast and loses
// nothing; otherwise each is fitted into the largest clip's size, with
// black bars, at one frame rate, with silence where a clip has no sound,
// and the whole is encoded once. Decided here, from what each clip is, so
// every case is tested without FFmpeg.
import { type MediaStream, SAVE_FOLDER_NAME } from '../../backend';

/** One clip, as probed. */
export type Clip = {
  /** Its file's extension, lower case, without the dot. */
  ext: string;
  duration: number | null;
  streams: MediaStream[];
};

export type MergePlan =
  | {
      /** Joined as they are, by FFmpeg's concat demuxer. */
      mode: 'copy';
      ext: string;
      /** The extension to give each clip's link in the work folder. */
      partExts: string[];
      /** FFmpeg's arguments after the list's input, without the output. */
      args: string[];
      notes: string[];
    }
  | {
      /** Fitted and encoded once, by the concat filter. */
      mode: 'encode';
      ext: 'mp4';
      width: number;
      height: number;
      fps: number;
      /** Whether it has sound: none, if no clip has any. */
      sound: boolean;
      /** The filter graph, from `-i` inputs 0…n-1 to [v], and [a] with
       *  sound. */
      filter: string;
      notes: string[];
    };

/** The containers a copied join keeps; any other becomes Matroska. */
const keptContainers = ['mp4', 'mov', 'mkv', 'webm'];

const pictureOf = (clip: Clip) =>
  clip.streams.find((one) => one.type === 'video' && !one.cover);
const soundsOf = (clip: Clip) =>
  clip.streams.filter((one) => one.type === 'audio');

/** A clip's frame rate, to two places, for comparing. */
const rateOf = (stream: MediaStream) =>
  stream.fps === null ? null : Math.round(stream.fps * 100) / 100;

/** Whether every clip can be joined as it is: the same picture (codec,
 *  stored size, turn, frame rate, pixel format) and the same sound tracks
 *  (codec, rate, channels), or no sound in any. */
export function alike(clips: Clip[]): boolean {
  const [first, ...rest] = clips;
  const picture = first && pictureOf(first);
  if (!picture) return false;
  const sounds = soundsOf(first);
  return rest.every((clip) => {
    const other = pictureOf(clip);
    const otherSounds = soundsOf(clip);
    return (
      other !== undefined &&
      other.codec === picture.codec &&
      other.width === picture.width &&
      other.height === picture.height &&
      other.rotation === picture.rotation &&
      rateOf(other) === rateOf(picture) &&
      other.pixelFormat === picture.pixelFormat &&
      otherSounds.length === sounds.length &&
      otherSounds.every(
        (sound, i) =>
          sound.codec === sounds[i].codec &&
          sound.sampleRate === sounds[i].sampleRate &&
          sound.channels === sounds[i].channels,
      )
    );
  });
}

/** An extension safe to put in the concat list, from a clip's own. */
const safeExt = (ext: string) => (/^[a-z0-9]{1,5}$/.test(ext) ? ext : 'mp4');

/** Even, as H.264 in 4:2:0 needs. */
const even = (value: number) => Math.max(2, Math.round(value / 2) * 2);

/**
 * The plan for joining `clips`, in order. Throws a sentence a person can
 * act on: fewer than two clips, a file with no picture, or a clip that
 * would need re-encoding in a format Offlane can't decode (HEVC).
 */
export function planMerge(
  clips: Clip[],
  names: string[],
  undecodable: (codec: string) => string | null,
): MergePlan {
  if (clips.length < 2) throw new Error('Choose two or more videos to merge.');
  clips.forEach((clip, i) => {
    if (!pictureOf(clip)) throw new Error(`${names[i]} has no video to merge.`);
  });
  const subtitles = clips.some((clip) =>
    clip.streams.some((one) => one.type === 'subtitle'),
  );

  if (alike(clips)) {
    const ext = keptContainers.includes(clips[0].ext)
      ? clips[0].ext
      : clips[0].ext === 'm4v'
        ? 'mp4'
        : 'mkv';
    return {
      mode: 'copy',
      ext,
      partExts: clips.map((clip) => safeExt(clip.ext)),
      args: [
        '-map',
        '0:v',
        '-map',
        '0:a?',
        ...(subtitles && ext === 'mkv' ? ['-map', '0:s?'] : []),
        '-c',
        'copy',
        ...(pictureOf(clips[0])!.codec === 'hevc' && ext !== 'mkv'
          ? ['-tag:v', 'hvc1']
          : []),
        ...(ext === 'mp4' || ext === 'mov' ? ['-movflags', '+faststart'] : []),
      ],
      notes: ['Joined without re-encoding, so nothing was lost.'],
    };
  }

  clips.forEach((clip, i) => {
    // Its sound is cut or filled to its length, which must be known.
    if (!clip.duration) {
      throw new Error(
        `Can’t tell how long ${names[i]} is, so it can’t be merged.`,
      );
    }
    const codec = pictureOf(clip)!.codec;
    const cantDecode = undecodable(codec);
    if (cantDecode) {
      throw new Error(
        `${names[i]} is in ${cantDecode}, which Offlane can’t convert yet. Clips of the same size, frame rate and sound can be joined without converting.`,
      );
    }
  });

  // The largest clip's size, as each is seen (turned upright).
  const largest = clips
    .map((clip) => pictureOf(clip)!)
    .reduce((a, b) => (b.width * b.height > a.width * a.height ? b : a));
  const width = even(largest.width);
  const height = even(largest.height);
  const rates = clips
    .map((clip) => pictureOf(clip)!.fps)
    .filter((fps): fps is number => fps !== null && fps > 0);
  const fps = rates.length > 0 ? Math.min(60, Math.max(...rates)) : 30;

  const sound = clips.some((clip) => soundsOf(clip).length > 0);
  const parts: string[] = [];
  const joined: string[] = [];
  clips.forEach((clip, i) => {
    const length = clip.duration ?? 0;
    parts.push(
      `[${i}:v:0]scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
        `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black,setsar=1,` +
        `fps=${Number(fps.toFixed(3))},format=yuv420p[v${i}]`,
    );
    if (!sound) {
      joined.push(`[v${i}]`);
      return;
    }
    // Each clip's sound runs exactly as long as the clip: cut, or made up
    // with silence, so the next starts in step.
    parts.push(
      soundsOf(clip).length > 0
        ? `[${i}:a:0]aformat=sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=${length}[a${i}]`
        : `anullsrc=r=48000:cl=stereo,atrim=duration=${length}[a${i}]`,
    );
    joined.push(`[v${i}][a${i}]`);
  });
  parts.push(
    sound
      ? `${joined.join('')}concat=n=${clips.length}:v=1:a=1[v][a]`
      : `${joined.join('')}concat=n=${clips.length}:v=1:a=0[v]`,
  );

  const sizes = new Set(
    clips.map((clip) => `${pictureOf(clip)!.width}x${pictureOf(clip)!.height}`),
  );
  const notes = [
    sizes.size > 1 &&
      `Clips of other sizes were fitted into ${width} × ${height}, with black bars.`,
    clips.some((clip) => soundsOf(clip).length === 0) &&
      clips.some((clip) => soundsOf(clip).length > 0) &&
      'Clips with no sound are silent in it.',
    clips.some((clip) => soundsOf(clip).length > 1) &&
      'Only the first sound track of each clip was kept.',
    subtitles && 'Subtitles were left out.',
  ].filter((note): note is string => Boolean(note));
  return {
    mode: 'encode',
    ext: 'mp4',
    width,
    height,
    fps,
    sound,
    filter: parts.join(';'),
    notes,
  };
}

/** The concat demuxer's list for clips linked in the work folder as
 *  part-0.<ext>, part-1.<ext>…: plain names, nothing to escape. */
export const concatList = (partExts: string[]) =>
  [
    'ffconcat version 1.0',
    ...partExts.map((ext, i) => `file 'part-${i}.${ext}'`),
    '',
  ].join('\n');

/**
 * The concat demuxer's list naming the clips where they are, for a disk
 * that can't hold links (exFAT, say): each path quoted, as a file and
 * never one of FFmpeg's protocols. A line break can't be written in it,
 * so a clip named with one is refused.
 */
export function concatListOf(paths: string[]) {
  if (paths.some((file) => /[\r\n]/.test(file))) {
    throw new Error(
      `A clip with a line break in its name can’t be joined on this disk. Rename it, or choose a ${SAVE_FOLDER_NAME} on this Mac.`,
    );
  }
  return [
    'ffconcat version 1.0',
    ...paths.map((file) => `file 'file:${file.replaceAll("'", "'\\''")}'`),
    '',
  ].join('\n');
}
