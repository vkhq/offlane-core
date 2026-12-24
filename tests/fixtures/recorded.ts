// SPDX-License-Identifier: GPL-3.0-or-later
// Pieces of a live recording as yt-dlp leaves them, made by FFmpeg in the
// test that needs them: MPEG-TS, whatever the name's extension, with times
// that start anywhere, or remade as MP4 where yt-dlp had time to finish.
import { spawnSync } from 'node:child_process';
import path from 'node:path';

import { ffmpeg, ffprobe, noFfmpeg } from './media';
import { freshDir } from './texts';

function run(program: string | null, args: string[]): string {
  if (!program) throw new Error(noFfmpeg ?? 'no FFmpeg');
  const { status, stdout, stderr } = spawnSync(program, args, {
    encoding: 'utf8',
  });
  if (status !== 0) throw new Error(stderr.trim());
  return stdout;
}

/** A piece `seconds` long, whose stream had run for `from` seconds. */
export function piece(
  seconds: number,
  options: {
    from?: number;
    size?: readonly [number, number];
    finished?: boolean;
  } = {},
): string {
  const { from = 0, size = [160, 120], finished = false } = options;
  const dir = freshDir('piece');
  const ts = path.join(dir, 'piece.ts');
  const quiet = ['-v', 'error', '-nostdin', '-y'];
  run(ffmpeg, [
    ...quiet,
    '-f',
    'lavfi',
    '-i',
    `testsrc=duration=${seconds}:size=${size.join('x')}:rate=25`,
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=440:sample_rate=48000:duration=${seconds}`,
    '-c:v',
    'mpeg4',
    '-c:a',
    'aac',
    '-output_ts_offset',
    String(from),
    '-f',
    'mpegts',
    ts,
  ]);
  if (!finished) return ts;
  const mp4 = path.join(dir, 'piece.mp4');
  run(ffmpeg, [...quiet, '-i', ts, '-c', 'copy', '-f', 'mp4', mp4]);
  return mp4;
}

/** How many pictures a file has. */
export const pictures = (file: string): number =>
  Number(
    run(ffprobe, [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-count_packets',
      '-show_entries',
      'stream=nb_read_packets',
      '-of',
      'default=nw=1:nk=1',
      file,
    ])
      .trim()
      .split('\n')[0],
  );
