// SPDX-License-Identifier: GPL-3.0-or-later
// What Record Audio can record from: the microphone, the Mac's own sound
// (what it plays through its speakers), or both mixed into one take. Pure,
// so the page, main and tests agree on the choices and on when the Mac's
// own sound can't be had.

/** The Input choices, as the menu lists them. */
export const RECORD_INPUTS = ['Microphone', 'System Audio', 'Both'] as const;

export type RecordInputChoice = (typeof RECORD_INPUTS)[number];

/** What a choice records from. */
export type RecordSources = { microphone: boolean; system: boolean };

/**
 * What an Input choice records from; the microphone for anything else, as
 * a value from an older version or a page is never trusted to be one.
 */
export function recordSources(choice: unknown): RecordSources {
  switch (choice) {
    case 'System Audio':
      return { microphone: false, system: true };
    case 'Both':
      return { microphone: true, system: true };
    default:
      return { microphone: true, system: false };
  }
}

/**
 * The first macOS whose own sound can be recorded: Chromium takes it with
 * ScreenCaptureKit's audio capture, which came with macOS 13.
 */
export const SYSTEM_AUDIO_FROM = 13;

/**
 * Whether the Mac's own sound can be recorded on this Mac. Set to false if
 * trying it shows that macOS asks to record the screen for it, or that the
 * sound comes through silent: System Audio and Both are then shown dimmed,
 * saying so, and main refuses them.
 */
export const SYSTEM_AUDIO_WORKS = true;

/** Said for System Audio and Both when the Mac's sound can't be had. */
export const SYSTEM_AUDIO_NOT_YET =
  'Recording the Mac’s own sound isn’t possible in Offlane yet.';

/**
 * Why the Mac's own sound can't be recorded on a Mac with this version of
 * macOS ("15.5"), in words for the Input menu; null when it can. A version
 * that can't be read is taken as able: main's refusal, or silence, then
 * says so when recording starts, rather than the choice being held back
 * for nothing.
 */
export function systemAudioReason(
  macos: string,
  works: boolean = SYSTEM_AUDIO_WORKS,
): string | null {
  if (!works) return SYSTEM_AUDIO_NOT_YET;
  const major = Number(/^(\d+)(?:\.|$)/.exec(macos.trim())?.[1]);
  if (!Number.isInteger(major) || major >= SYSTEM_AUDIO_FROM) return null;
  return `Recording the Mac’s own sound needs macOS ${SYSTEM_AUDIO_FROM} or later. This Mac has macOS ${macos.trim()}.`;
}

/** Said when the Mac's sound was asked for and none came. */
export const NO_SYSTEM_AUDIO =
  'The Mac’s own sound couldn’t be recorded. Choose Microphone, then try again.';
