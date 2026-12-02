// SPDX-License-Identifier: GPL-3.0-or-later
// Replace Audio's decisions, worked out here so the page's preview line and
// the job read the same lengths the same way: what happens where the new
// audio and the video differ in length, the FFmpeg arguments that do it,
// and the kind of file that comes out. No Electron, Node or React imports.

/** How loud the new audio is put in, as the Volume option names it. */
export const volumes = ['Same', 'Louder', 'Quieter'] as const;
export type Volume = (typeof volumes)[number];

/** Each volume as a change in decibels: enough to hear, not to distort. */
export const volumeDecibels: Record<Volume, number> = {
  Same: 0,
  Louder: 6,
  Quieter: -6,
};

/** How far under the video's own sound the new audio goes when both are
 *  kept: as music sits under speech. */
export const underOriginal = -12;

/** Lengths closer than this, in seconds, count as the same: a frame or two
 *  of difference is no one's concern. */
const sameWithin = 0.5;

/** What happens to the new audio over the video's length. */
export type AudioFit = 'same' | 'silence' | 'repeat' | 'cut';

/**
 * How the new audio fits the video: it ends with it, it ends early and
 * silence fills the rest (or it repeats, with Loop to Fill), or it is
 * longer and is cut at the video's end. The video's length is always kept.
 */
export function audioFit(
  videoSeconds: number,
  audioSeconds: number,
  loop: boolean,
): AudioFit {
  if (Math.abs(videoSeconds - audioSeconds) < sameWithin) return 'same';
  if (audioSeconds > videoSeconds) return 'cut';
  return loop ? 'repeat' : 'silence';
}

/** A length as the preview shows it, to the second: "3:05", "1:02:05". */
export function wholeClock(seconds: number) {
  const total = Math.round(Math.max(0, seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** A positive, finite number of seconds, or null for anything else. */
const known = (seconds: number | null | undefined) =>
  typeof seconds === 'number' && Number.isFinite(seconds) && seconds > 0
    ? seconds
    : null;

/**
 * The line shown before the button: both lengths and what will happen
 * between them. "Video 3:05 · Audio 2:10 · silence for the last 0:55".
 * A length not yet known is left out, and so is what follows from it.
 */
export function previewLine(
  videoSeconds: number | null | undefined,
  audioSeconds: number | null | undefined,
  loop: boolean,
): string {
  const video = known(videoSeconds);
  const audio = known(audioSeconds);
  const parts = [
    video !== null && `Video ${wholeClock(video)}`,
    audio !== null && `Audio ${wholeClock(audio)}`,
  ].filter((part): part is string => !!part);
  if (video !== null && audio !== null) {
    const fit = audioFit(video, audio, loop);
    parts.push(
      fit === 'same'
        ? 'the same length'
        : fit === 'cut'
          ? `the audio is cut at ${wholeClock(video)}`
          : fit === 'repeat'
            ? 'the audio repeats'
            : `silence for the last ${wholeClock(video - audio)}`,
    );
  }
  return parts.join(' · ');
}

/** What the job is told about its two files and the options chosen. */
export type ReplaceAudioPlan = {
  /** The video and the new audio, as FFmpeg should read them. */
  video: string;
  audio: string;
  /** The video's length in seconds, or null if it couldn't be read. */
  videoSeconds: number | null;
  /** Loop to Fill: the audio repeats until the video ends. */
  loop: boolean;
  volume: Volume;
  /** Keep Original Sound, where the video has any. */
  keepOriginal: boolean;
  /** Whether the video has a sound track of its own. */
  videoHasAudio: boolean;
};

/**
 * The FFmpeg arguments, up to the encoders: both inputs, the filter that
 * makes the new sound track, the first video track and that sound mapped
 * out, and the length. The picture is copied as it is.
 *
 * The new audio is padded with silence so a shorter one still lasts the
 * video's length, and repeats with Loop to Fill; either way the output is
 * cut at the video's end. With Keep Original Sound, the video's own sound
 * stays at its level and the new audio goes 12 dB under it.
 */
export function replaceAudioArgs(plan: ReplaceAudioPlan): string[] {
  const mix = plan.keepOriginal && plan.videoHasAudio;
  const decibels =
    (volumeDecibels[plan.volume] ?? 0) + (mix ? underOriginal : 0);
  const chain = [
    ...(decibels !== 0 ? [`volume=${decibels}dB`] : []),
    // Every filter below wants one rate, and the AAC encoders take this.
    'aresample=48000',
    // A looped input never ends, so only a single pass needs padding.
    ...(plan.loop ? [] : ['apad']),
  ].join(',');
  const filter = mix
    ? `[1:a:0]${chain}[new];[0:a:0]aresample=48000[old];` +
      '[old][new]amix=inputs=2:duration=longest:normalize=0[a]'
    : `[1:a:0]${chain}[a]`;
  const videoSeconds = known(plan.videoSeconds);
  return [
    '-i',
    plan.video,
    ...(plan.loop ? ['-stream_loop', '-1'] : []),
    '-i',
    plan.audio,
    '-filter_complex',
    filter,
    '-map',
    '0:v:0',
    '-map',
    '[a]',
    // The video's length is the output's. The picture ending ends it too,
    // as the padded sound never does: a file whose length can't be read,
    // or that claims more than its picture holds, still comes to an end.
    '-shortest',
    ...(videoSeconds !== null ? ['-t', videoSeconds.toFixed(3)] : []),
  ];
}

/** Containers the output keeps, as their files are named. */
const keptContainers = ['mp4', 'mov', 'm4v'];

/** Video codecs that go into an MP4 as they are. */
const mp4Codecs = [
  'h264',
  'hevc',
  'av1',
  'vp9',
  'mpeg4',
  'mpeg2video',
  'mpeg1video',
];

/** The kind of file made from a video: its extension, whether its picture
 *  is copied as it is, and the note said about it, if any. */
export type ReplaceAudioOutput = {
  ext: string;
  copy: boolean;
  note: string | null;
};

/**
 * What the output is for a video named with `ext` holding `codec`: MP4,
 * MOV and M4V stay as they are, with the picture copied. Anything else
 * becomes MP4, which plays everywhere, its picture copied if MP4 holds it
 * and otherwise re-encoded, and the note says so.
 */
export function replaceAudioOutput(
  ext: string,
  codec: string,
): ReplaceAudioOutput {
  const from = ext.toLowerCase();
  if (keptContainers.includes(from))
    return { ext: from, copy: true, note: null };
  const was = from ? ` (the video was ${from.toUpperCase()})` : '';
  const copy = mp4Codecs.includes(codec);
  return {
    ext: 'mp4',
    copy,
    note: copy
      ? `Saved as MP4${was}.`
      : `Saved as MP4${was}, with its picture converted to H.264.`,
  };
}
