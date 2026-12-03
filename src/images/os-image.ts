// HEIC (and BMP) through the operating system: macOS's own `sips` decodes
// and encodes them, so Offlane carries no HEVC code of its own. Everything
// that touches sips is here, behind `OsImage`, so tests use a fake.
//
// No Electron import. Paths are always absolute and passed as a list of
// arguments, never through a shell.
import { existsSync } from 'node:fs';
import path from 'node:path';

import { run } from '../engine/runner';
import { ImageError } from './plan';

/** What the image work needs from the operating system. */
export type OsImage = {
  /** Whether HEIC can be read and written here. */
  available: () => boolean;
  /** Decodes `input` (HEIC, BMP…) to a lossless `output` of `format`. */
  decode: (
    input: string,
    output: string,
    format: 'png' | 'tiff',
    signal?: AbortSignal,
  ) => Promise<void>;
  /** Encodes `input` (PNG or TIFF) as a HEIC `output` at `quality`
   *  (0–100). */
  encodeHeic: (
    input: string,
    output: string,
    quality: number,
    signal?: AbortSignal,
  ) => Promise<void>;
};

/** Where macOS keeps it; never looked up on PATH. */
export const sipsPath = '/usr/bin/sips';

/** How long one sips run may take before it is stopped. */
const sipsTimeoutMs = 120_000;

/** The arguments that make sips decode `input` to `output`. */
export const sipsDecodeArgs = (
  input: string,
  output: string,
  format: 'png' | 'tiff',
) => ['-s', 'format', format, input, '--out', output];

/** The arguments that make sips encode `input` as HEIC at `quality`. */
export const sipsEncodeArgs = (
  input: string,
  output: string,
  quality: number,
) => [
  '-s',
  'format',
  'heic',
  '-s',
  'formatOptions',
  String(Math.min(100, Math.max(0, Math.round(quality)))),
  input,
  '--out',
  output,
];

/** Paths sips is given must be absolute, so none can start with `-` and be
 *  read as an option. */
function checkPaths(...files: string[]) {
  for (const file of files) {
    if (!path.isAbsolute(file))
      throw new ImageError('A path must be absolute.');
  }
}

/** The operating system's image codecs, by way of /usr/bin/sips. */
export function sipsImage(
  runProgram: typeof run = run,
  sips = sipsPath,
): OsImage {
  const sipsRun = async (
    args: string[],
    output: string,
    signal?: AbortSignal,
  ) => {
    const result = await runProgram(sips, args, {
      signal,
      timeoutMs: sipsTimeoutMs,
    });
    if (result.killed && signal?.aborted) throw new ImageError('Cancelled');
    if (result.timedOut)
      throw new ImageError('This image took too long to open.');
    // sips can end well and still have written nothing.
    if (result.code !== 0 || !existsSync(output)) {
      throw new ImageError('macOS couldn’t read or write this image.');
    }
  };
  return {
    available: () => process.platform === 'darwin' && existsSync(sips),
    decode: async (input, output, format, signal) => {
      checkPaths(input, output);
      await sipsRun(sipsDecodeArgs(input, output, format), output, signal);
    },
    encodeHeic: async (input, output, quality, signal) => {
      checkPaths(input, output);
      await sipsRun(sipsEncodeArgs(input, output, quality), output, signal);
    },
  };
}
