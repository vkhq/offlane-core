// SPDX-License-Identifier: GPL-3.0-or-later
// Record Audio on macOS's engine: a take converted by afconvert, which
// comes with every Mac, so a recording can be saved without downloading
// FFmpeg. It makes M4A (AAC) and WAV; MP3 is FFmpeg's only. Arguments are
// arrays, never a shell, and hold nothing from a page but the choices main
// has checked. No Electron import: tests run a fake in its place.

import path from 'node:path';

import { type RunResult, run } from '../engine/runner';

/** Where macOS keeps it. */
const AFCONVERT = '/usr/bin/afconvert';

/** The formats afconvert makes for Record Audio. */
export const AFCONVERT_FORMATS = ['M4A', 'WAV'] as const;
export type AfconvertFormat = (typeof AFCONVERT_FORMATS)[number];

export const isAfconvertFormat = (value: unknown): value is AfconvertFormat =>
  AFCONVERT_FORMATS.includes(value as AfconvertFormat);

/** The extension each format is saved with. */
export const AFCONVERT_EXTENSIONS: Record<AfconvertFormat, string> = {
  M4A: 'm4a',
  WAV: 'wav',
};

/**
 * The AAC bitrate, in bits a second, for a Quality's `kbps` (the rate for
 * stereo): a mono take gets half, as one channel needs half the bits for
 * the same sound, and Apple's encoder refuses the highest rates for one.
 */
export function aacBitrate(kbps: number, channels: number): number {
  const total = channels === 1 ? kbps / 2 : kbps;
  return Math.round(total) * 1000;
}

/**
 * afconvert's arguments to make `output` from `input`, as `format`: M4A is
 * AAC in an MPEG-4 file at the bitrate given, encoded with the encoder's
 * most care; WAV is 16-bit little-endian PCM. Both paths must be absolute,
 * so neither can be taken for an option.
 */
export function afconvertArgs(
  input: string,
  output: string,
  format: AfconvertFormat,
  bitrate: number,
): string[] {
  if (!path.isAbsolute(input) || !path.isAbsolute(output)) {
    throw new Error('afconvert is given whole paths only.');
  }
  const encoding =
    format === 'M4A'
      ? ['-f', 'm4af', '-d', 'aac', '-b', String(bitrate), '-q', '127']
      : ['-f', 'WAVE', '-d', 'LEI16'];
  return [...encoding, input, output];
}

/** The program run in afconvert's place, for tests; null for macOS's. */
let program: string | null = null;

/** Puts a fake in afconvert's place (tests), or back (null). */
export function setAfconvert(next: string | null) {
  program = next;
}

/**
 * Runs afconvert with `args` until it ends or `signal` stops it. Throws in
 * words if it couldn't make the file; what it printed names paths, so it is
 * never shown.
 */
export async function runAfconvert(
  args: string[],
  signal: AbortSignal,
): Promise<void> {
  let result: RunResult;
  try {
    result = await run(program ?? AFCONVERT, args, { signal });
  } catch {
    throw new Error('macOS couldn’t convert the recording.');
  }
  if (signal.aborted || result.killed) throw new Error('Cancelled');
  if (result.code !== 0) {
    throw new Error('macOS couldn’t convert the recording. Try FFmpeg.');
  }
}
