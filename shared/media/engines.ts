// SPDX-License-Identifier: GPL-3.0-or-later
// What the media tools' two engines take. macOS's own (AVFoundation through
// the Mac helper, and afconvert, which every Mac has) reads only the kinds
// of file macOS opens and makes fewer choices; FFmpeg reads nearly
// anything. Worked out here so the page greys macOS's engine for a file it
// can't read, saying so, and main refuses the same. No Electron, Node or
// React imports.

import { type EngineKind, type EngineOffer, MACOS } from '../engines';
import type { Reason } from '../helper/reasons';
import type { ToolkitId } from '../toolkits';
import { type Volume, underOriginal, volumeDecibels } from './replaceAudio';
import { TEXT_SIZES, type TextSize } from './subtitles';

/** Choices only FFmpeg makes, for a select's `only`: the Engine option
 *  then greys them on macOS's engine. */
export const FFMPEG_ONLY: readonly EngineKind[] = ['download'];

/** Videos AVFoundation opens: MP4, MOV and M4V. */
export const MACOS_VIDEOS = ['mp4', 'mov', 'm4v'] as const;

/** Sound files Core Audio reads (FLAC from macOS 11, older than any Mac
 *  the app runs on). */
export const MACOS_AUDIO = [
  'm4a',
  'mp3',
  'wav',
  'aif',
  'aiff',
  'aifc',
  'aac',
  'caf',
  'flac',
] as const;

/** Subtitles the helper draws: SRT and VTT; an ASS file's own look is
 *  FFmpeg's to draw. */
export const MACOS_SUBTITLES = ['srt', 'vtt'] as const;

/**
 * What macOS's engine reads for each media tool, by the file: `input` is
 * what the tool runs on, the others its second files, by option key.
 */
const MACOS_READS: Record<string, Record<string, readonly string[]>> = {
  'replace-audio': { input: MACOS_VIDEOS, audio: MACOS_AUDIO },
  'burn-in-subtitles': { input: MACOS_VIDEOS, subtitleFile: MACOS_SUBTITLES },
  // A take is recorded as WAV; one kept from an older version may be WebM,
  // which afconvert can't read.
  'record-audio': { input: MACOS_AUDIO },
};

/** The names of the files a run is to work on: what it runs on, and its
 *  second files by option key. Names only, never paths. */
export type EngineFiles = {
  inputs: readonly string[];
  attachments: Readonly<Record<string, string>>;
};

/** A file's extension, in small letters, without its dot: '' for none. */
function extensionOf(name: string): string {
  const base = name.slice(name.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

/**
 * Why macOS's engine can't do tool `toolId`'s work on `files`, in words
 * ("macOS can’t read MKV: use FFmpeg."); null if it can, or the tool isn't
 * a media tool. A file with no extension, or a long or odd one, is called
 * "this file" rather than repeated.
 */
export function macosCantRead(
  toolId: string,
  files: EngineFiles,
): string | null {
  const reads = MACOS_READS[toolId];
  if (!reads) return null;
  const named = [
    ...files.inputs.map((name) => ['input', name] as const),
    ...Object.entries(files.attachments),
  ];
  for (const [key, name] of named) {
    const kinds = reads[key];
    if (!kinds || !name) continue;
    const ext = extensionOf(name);
    if (kinds.includes(ext)) continue;
    const what = /^[a-z0-9]{1,5}$/.test(ext) ? ext.toUpperCase() : 'this file';
    return `macOS can’t read ${what}: use FFmpeg.`;
  }
  return null;
}

/**
 * `offers` as they stand for `files`: macOS's engine can't be used, with
 * the words why, where it can't read one of them. The first engine then
 * falls to FFmpeg, as resolveEngine says, and a run that names macOS's is
 * refused with these words.
 */
export function offersForFiles(
  toolId: string,
  offers: readonly EngineOffer[],
  files: EngineFiles,
): EngineOffer[] {
  const words = macosCantRead(toolId, files);
  if (!words) return [...offers];
  const reason: Reason = { code: 'unreadable-file', words, action: null };
  return offers.map((offer) =>
    offer.id === MACOS ? { ...offer, ready: false, reason } : offer,
  );
}

/** Files whose sound macOS takes out by itself: the videos and sound
 *  files it reads. */
const MACOS_SOUND: readonly string[] = [...MACOS_VIDEOS, ...MACOS_AUDIO];

/** Whether macOS can take the sound out of the file called `name`, for
 *  speech to be heard from it without FFmpeg. */
export const macosTakesSound = (name: string) =>
  MACOS_SOUND.includes(extensionOf(name));

/** Why FFmpeg, not macOS, takes the sound out of one of the files called
 *  `names` for speech ("macOS can’t take the sound out of MKV files, so
 *  FFmpeg does."); null if macOS takes it out of them all. */
export function ffmpegTakesSound(names: readonly string[]): string | null {
  const name = names.find((one) => !macosTakesSound(one));
  if (name === undefined) return null;
  const ext = extensionOf(name);
  const what = /^[a-z0-9]{1,5}$/.test(ext)
    ? `${ext.toUpperCase()} files`
    : 'this file';
  return `macOS can’t take the sound out of ${what}, so FFmpeg does.`;
}

/**
 * Whether a run on `engine` does its work with no FFmpeg at all: the media
 * tools on macOS's engine (which reads only what it can, else it is held
 * back first), and speech heard by macOS's engine from files whose sound
 * macOS takes out itself. Anything else (FFmpeg's engine, a downloaded
 * speech engine, a file macOS can't open, a tool with no Engine option)
 * still needs it.
 */
export function freeOfFfmpeg(
  engine: Pick<EngineOffer, 'kind' | 'area'> | null,
  files: EngineFiles,
): boolean {
  if (engine?.kind !== 'macos') return false;
  if (engine.area === 'media') return true;
  return engine.area === 'speech' && files.inputs.every(macosTakesSound);
}

/**
 * The toolkits a run needs: the tool's `requires`, less the Media toolkit
 * where the engine it runs on does without FFmpeg (see freeOfFfmpeg). So
 * the macOS engine needs no download, as the Engine menu says, while
 * FFmpeg's still asks for its toolkit.
 */
export function runToolkits(
  requires: readonly ToolkitId[],
  engine: Pick<EngineOffer, 'kind' | 'area'> | null,
  files: EngineFiles,
): ToolkitId[] {
  return freeOfFfmpeg(engine, files)
    ? requires.filter((id) => id !== 'media')
    : [...requires];
}

/**
 * The toolkits a run needs, from the engine it resolves to (see
 * resolveEngine) of those its tool `offers`, as the queue checks them:
 * runToolkits for one that can run; for one that can't, all of `requires`
 * where another engine is offered, as that one, which may need them, is
 * then the way on. With no other, none: they would change nothing.
 */
export function toolkitsForRun(
  requires: readonly ToolkitId[],
  engine: Pick<EngineOffer, 'id' | 'kind' | 'area' | 'ready'> | null,
  files: EngineFiles,
  offers: readonly Pick<EngineOffer, 'id'>[],
): ToolkitId[] {
  if (engine && !engine.ready) {
    return offers.some((offer) => offer.id !== engine.id)
      ? [...requires]
      : runToolkits(requires, engine, files);
  }
  return runToolkits(requires, engine, files);
}

/**
 * How loud Replace Audio's new sound goes in on macOS's engine, as a
 * share of its own level (the helper never makes it louder, so Louder is
 * FFmpeg's only): Volume's change, and with Keep Original Sound, 12 dB
 * under the video's own sound, as FFmpeg mixes it.
 */
export function replaceAudioGain(volume: Volume, keepOriginal: boolean) {
  const decibels =
    Math.min(0, volumeDecibels[volume] ?? 0) +
    (keepOriginal ? underOriginal : 0);
  return Math.round(10 ** (decibels / 20) * 1000) / 1000;
}

/** The letters' height on macOS's engine, as a share of the picture's: as
 *  FFmpeg draws them, Medium's for anything else. */
export const subtitleSize = (size: string) =>
  TEXT_SIZES[size as TextSize] ?? TEXT_SIZES.Medium;
