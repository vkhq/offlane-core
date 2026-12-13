// SPDX-License-Identifier: GPL-3.0-or-later
// How loud a file is along its length, read with the app's FFmpeg for Cut
// Silences: its first audio track (or the one named), mixed to one channel
// and read at a low rate, weighed a few milliseconds at a time as it comes,
// so even hours of sound never sit in memory as samples.
//
// No Electron import, so tests run it with plain Node.
import { spawn } from 'node:child_process';

import {
  LOUDNESS_RATE,
  LoudnessMeter,
  MAX_LOUDNESS_SECONDS,
} from '../../shared/media/silences';
import type { Loudness } from '../../shared/text/words';
import { stopChild } from '../signal';

/** Said where FFmpeg couldn't read the sound. */
export const UNREADABLE_SOUND = 'Offlane couldn’t read this file’s sound.';

/** Said where the file is longer than can be weighed. */
export const SOUND_TOO_LONG =
  'This file is longer than 10 hours, which is more than can be cut.';

/**
 * How loud `file`'s audio track `track` is, as one level for each few
 * milliseconds (see LoudnessMeter). `seconds`, its length where known,
 * moves `onProgress` from 0 to 1. Stopped by `signal`, which rejects with
 * "Cancelled". Null for a file with no such track; a file longer than ten
 * hours is refused before more of it is read.
 */
export function readLoudness(
  ffmpeg: string,
  file: string,
  {
    track = 0,
    seconds = null,
    signal,
    onProgress,
  }: {
    track?: number;
    seconds?: number | null;
    signal?: AbortSignal;
    onProgress?: (fraction: number) => void;
  } = {},
): Promise<Loudness | null> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Cancelled'));
      return;
    }
    const meter = new LoudnessMeter(LOUDNESS_RATE, MAX_LOUDNESS_SECONDS);
    const child = spawn(
      ffmpeg,
      [
        '-hide_banner',
        '-nostdin',
        '-v',
        'error',
        '-i',
        `file:${file}`,
        '-map',
        `0:a:${track}`,
        '-vn',
        '-ac',
        '1',
        '-ar',
        String(LOUDNESS_RATE),
        '-f',
        's16le',
        'pipe:1',
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stderr = '';
    let carry: Buffer | null = null;
    let tooLong = false;
    let lastShown = -1;
    const onAbort = () => stopChild(child, 'SIGKILL');
    signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk: Buffer) => {
      if (tooLong) return;
      // A sample is two bytes, which a chunk may split.
      const bytes: Buffer = carry ? Buffer.concat([carry, chunk]) : chunk;
      const whole = bytes.length - (bytes.length % 2);
      carry = whole < bytes.length ? Buffer.from(bytes.subarray(whole)) : null;
      const samples = new Int16Array(whole / 2);
      for (let at = 0; at < samples.length; at++) {
        samples[at] = bytes.readInt16LE(at * 2);
      }
      meter.push(samples);
      if (meter.full) {
        // Past ten hours: nothing more is read.
        tooLong = true;
        stopChild(child, 'SIGKILL');
        return;
      }
      if (seconds && onProgress) {
        const shown = Math.floor(Math.min(1, meter.seconds / seconds) * 100);
        if (shown !== lastShown) {
          lastShown = shown;
          onProgress(shown / 100);
        }
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      // Only its last lines say why it failed.
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on('error', () => {
      signal?.removeEventListener('abort', onAbort);
      reject(new Error(UNREADABLE_SOUND));
    });
    child.on('close', (code) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        reject(new Error('Cancelled'));
      } else if (tooLong) {
        reject(new Error(SOUND_TOO_LONG));
      } else if (/matches no streams/i.test(stderr)) {
        resolve(null);
      } else if (code !== 0) {
        reject(new Error(UNREADABLE_SOUND));
      } else {
        resolve(meter.done());
      }
    });
  });
}
