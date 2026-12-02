// SPDX-License-Identifier: GPL-3.0-or-later

/**
 * The bitrate a recording is saved at, in kbps, for each Quality: High
 * keeps all the recorder took (256 kbps), Medium is near enough the same
 * to the ear for speech and music at about two thirds the size, and Low is
 * plenty for a voice note at about a third. WAV takes none.
 */
export const qualityKbps: Record<string, number> = {
  High: 256,
  Medium: 160,
  Low: 96,
};

/** The bitrate for a Quality, High's for one not listed. */
export const recordingKbps = (quality: string) =>
  qualityKbps[quality] ?? qualityKbps.High;
