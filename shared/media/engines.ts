// SPDX-License-Identifier: GPL-3.0-or-later
// What the media tools' two engines take. macOS's own (AVFoundation through
// the Mac helper, and afconvert, which every Mac has) reads only the kinds
// of file macOS opens and makes fewer choices; FFmpeg reads nearly
// anything. Worked out here so the page greys macOS's engine for a file it
// can't read, saying so, and main refuses the same. No Electron, Node or
// React imports.

import { type EngineKind, type EngineOffer, MACOS } from '../engines';
import type { Reason } from '../helper/reasons';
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
