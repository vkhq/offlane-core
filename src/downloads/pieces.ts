// SPDX-License-Identifier: GPL-3.0-or-later
// The pieces of a live recording that was paused and resumed: one file for
// each time it ran, kept apart so none is written over, and joined into one
// file when it is stopped. They are joined only as they are, never encoded
// again, and only when what comes out surely holds all that went in: where
// that can't be told, they are left, for each to be saved on its own.
//
// No Electron import, so unit tests load it.
import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

import { splitExtension } from '../../shared/recipes/run';
import { run } from '../engine/runner';

const execFileAsync = promisify(execFile);

/** The folder a run puts its finished files in, within its own. */
export const DONE = 'done';

/** The folders of the runs after the first, which has the job's own. */
const LATER = /^run-(\d+)$/;

/** What yt-dlp saves beside a recording, or notes for itself. */
const BESIDE =
  /\.(ytdl|vtt|srt|ttml|ass|ssa|lrc|json3?|srv\d|description|jpe?g|png|webp)$/i;

/** Subtitles, after the video's name: their language, where they say it. */
const SUBTITLES = /(\.[\w-]+)?\.(vtt|srt|ttml|ass|ssa|lrc)$/i;

/** A bit of the stream still coming in, which yt-dlp then adds to its file. */
const FRAGMENT = /\.part-Frag\d+(\.part)?$/;

/** The kinds of file a piece may be. FFmpeg goes by what a file holds, and
 *  one that is a list of other files would have it read those. */
const KINDS = 'mpegts,mov,mp4,matroska,webm,flv,aac,mp3,ogg';

/** The file that comes out, by the extension of its name. */
const MUXERS: Record<string, string> = {
  '.mp4': 'mp4',
  '.m4a': 'mp4',
  '.mov': 'mov',
  '.mkv': 'matroska',
  '.mka': 'matroska',
  '.webm': 'webm',
  '.ts': 'mpegts',
  '.flv': 'flv',
};

/** How far the joined file's length may be from its pieces' together, for
 *  each piece: where one ends and the next begins isn't exact. */
const SLACK_SECONDS = 0.5;

/** How many packets of a stream may go for each piece: the last may be cut
 *  short, as the recording was stopped in the middle of it. */
const SLACK_PACKETS = 2;

/** The name a recorded file has once it is finished. */
export const finishedName = (file: string) =>
  path.basename(file).replace(/\.part$/, '');

const entriesOf = (dir: string): Promise<Dirent[]> =>
  fs.readdir(dir, { withFileTypes: true }).catch((error) => {
    // Any other failure is said: files that can't be listed aren't gone.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  });

/** A recorded file, and when it was last written. */
type Recorded = { file: string; size: number; at: number };

/** What was recorded in one folder. */
async function recordedIn(dir: string): Promise<Recorded[]> {
  const found: Recorded[] = [];
  for (const entry of await entriesOf(dir)) {
    const { name } = entry;
    const file = path.join(dir, name);
    if (!entry.isFile() || FRAGMENT.test(name)) continue;
    if (BESIDE.test(finishedName(file))) continue;
    const { size, mtimeMs } = await fs.lstat(file);
    // Made before anything had come in: nothing recorded.
    if (size > 0) found.push({ file, size, at: mtimeMs });
  }
  // yt-dlp may be stopped as it makes one file from another, and leaves both.
  // The bigger is the whole one.
  return found.filter(({ file, size }) => {
    const { stem, ext } = splitExtension(path.basename(file));
    return !found.some((other) => {
      if (other.file === file) return false;
      const whole = splitExtension(path.basename(other.file));
      if (whole.ext === '.part' || ext === '.part') return false;
      if (stem.endsWith('.temp')) {
        const own = stem.slice(0, -'.temp'.length);
        return whole.stem === own || whole.stem.startsWith(`${own}.f`);
      }
      return whole.stem === stem && other.size > size;
    });
  });
}

/** The folders a job's runs worked in, the first of them first. */
async function runDirs(jobDir: string): Promise<string[]> {
  const later = (await entriesOf(jobDir))
    .flatMap((entry) => {
      const number = LATER.exec(entry.name)?.[1];
      return entry.isDirectory() && number ? [Number(number)] : [];
    })
    .sort((a, b) => a - b);
  return [jobDir, ...later.map((n) => path.join(jobDir, `run-${n}`))];
}

const recordedByRun = async (dir: string) =>
  [
    ...(await recordedIn(dir)),
    ...(await recordedIn(path.join(dir, DONE))),
  ].sort((a, b) => a.at - b.at);

/**
 * Everything a live job recorded, in the order it was: files still being
 * written as it was stopped, and those yt-dlp had just finished.
 */
export async function recordedPieces(jobDir: string): Promise<string[]> {
  const pieces = [];
  for (const dir of await runDirs(jobDir)) {
    pieces.push(...(await recordedByRun(dir)));
  }
  return pieces.map(({ file }) => file);
}

/** The subtitles that came with what a live job recorded, each with what
 *  follows the video's name in its own (".en.vtt"). */
export async function recordedSubtitles(
  jobDir: string,
): Promise<{ file: string; ending: string }[]> {
  const found = [];
  for (const dir of await runDirs(jobDir)) {
    for (const within of [dir, path.join(dir, DONE)]) {
      for (const entry of await entriesOf(within)) {
        const ending = SUBTITLES.exec(entry.name)?.[0];
        if (!ending || !entry.isFile()) continue;
        found.push({ file: path.join(within, entry.name), ending });
      }
    }
  }
  return found;
}

/** The folder a live job's next run works in: one with nothing recorded in
 *  it, as yt-dlp would write over that. */
export async function nextRunDir(jobDir: string): Promise<string> {
  const dirs = await runDirs(jobDir);
  const last = dirs.at(-1)!;
  if ((await recordedByRun(last)).length === 0) return last;
  const number = Number(LATER.exec(path.basename(last))?.[1] ?? 1);
  return path.join(jobDir, `run-${number + 1}`);
}

export type JoinTools = { ffmpeg: string; ffprobe: string };

type Stream = Record<string, unknown> & {
  codec_type?: string;
  time_base?: string;
  nb_read_packets?: string;
  disposition?: { attached_pic?: number };
};

type Facts = { format: string; seconds: number; streams: Stream[] };

/** What FFprobe says a file holds, its packets counted; null if it can't
 *  read it. */
async function factsOf(
  { ffprobe }: JoinTools,
  file: string,
  signal: AbortSignal,
): Promise<Facts | null> {
  try {
    const { stdout } = await execFileAsync(
      ffprobe,
      [
        '-v',
        'error',
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        KINDS,
        '-count_packets',
        '-show_data_hash',
        'sha256',
        '-show_entries',
        'format=format_name,duration:stream=codec_type,codec_name,profile,width,height,pix_fmt,sample_rate,channels,time_base,extradata_hash,nb_read_packets:stream_disposition=attached_pic',
        '-of',
        'json',
        `file:${file}`,
      ],
      { signal, maxBuffer: 4 * 1024 * 1024 },
    );
    const { format, streams } = JSON.parse(stdout) as {
      format?: { format_name?: string; duration?: string };
      streams?: Stream[];
    };
    return {
      format: format?.format_name ?? '',
      seconds: Number(format?.duration ?? NaN),
      // Its picture and sound; the rest isn't what was recorded.
      streams: (streams ?? []).filter(
        (stream) =>
          (stream.codec_type === 'video' &&
            !stream.disposition?.attached_pic) ||
          stream.codec_type === 'audio',
      ),
    };
  } catch {
    return null;
  }
}

/** The streams kept, in the order each piece has them. */
const KEEP = ['-map', '0:V?', '-map', '0:a?', '-c', 'copy'];

const packetsOf = (facts: Facts) =>
  ['video', 'audio'].map((type) =>
    facts.streams
      .filter((stream) => stream.codec_type === type)
      .map((stream) => Number(stream.nb_read_packets ?? 0)),
  );

const emptyOf = (facts: Facts) =>
  packetsOf(facts).flat().length > 0 &&
  packetsOf(facts)
    .flat()
    .every((count) => count === 0);

/** What has to be the same in each piece: the codecs, their settings and
 *  the sizes. */
const layoutOf = (facts: Facts) =>
  JSON.stringify(
    ['video', 'audio'].map((type) =>
      facts.streams
        .filter((stream) => stream.codec_type === type)
        .map((stream) => [
          stream.codec_name,
          stream.profile,
          stream.width,
          stream.height,
          stream.pix_fmt,
          stream.sample_rate,
          stream.channels,
          stream.extradata_hash,
        ]),
    ),
  );

/** What the pieces came to: those that hold something, and the file they
 *  were joined into, or null where they couldn't be. */
export type Joined = { file: string | null; pieces: string[] };

/**
 * Joins pieces, in the order given, into a file in `dir` with the extension
 * `ext`. They are only read, and none is deleted. Never throws: whatever
 * goes wrong, a full disk too, the pieces are still there to be saved.
 */
export async function joinPieces(
  tools: JoinTools,
  pieces: string[],
  dir: string,
  ext: string,
  signal: AbortSignal,
): Promise<Joined> {
  const all: Joined = { file: null, pieces };
  try {
    const facts: (Facts | null)[] = [];
    for (const piece of pieces) {
      facts.push(await factsOf(tools, piece, signal));
    }
    // One read to its end without a single packet in it holds nothing. One
    // that can't be read may, so it is kept as it is.
    const held = pieces.flatMap((file, at) => {
      const known = facts[at];
      return known && emptyOf(known) ? [] : [{ file, known }];
    });
    const left: Joined = { file: null, pieces: held.map(({ file }) => file) };
    const muxer = MUXERS[ext.toLowerCase()];
    if (held.length < 2 || !muxer) return left;

    const known = held.flatMap((one) => (one.known ? [one.known] : []));
    if (known.length < held.length) return left;
    await fs.rm(dir, { recursive: true, force: true });
    await fs.mkdir(dir, { recursive: true });
    const ffmpeg = async (args: string[]) => {
      const { code, killed } = await run(
        tools.ffmpeg,
        ['-nostdin', '-v', 'error', '-protocol_whitelist', 'file', ...args],
        { signal },
      );
      return code === 0 && !killed;
    };
    const read = (file: string) => [
      '-format_whitelist',
      KINDS,
      '-i',
      `file:${file}`,
    ];

    // The start of each, in the same kind of file, says how it was encoded:
    // a stream keeps that in another form in each kind.
    const layouts = new Set<string>();
    for (const [at, { file }] of held.entries()) {
      const start = path.join(dir, `start-${at}`);
      if (
        !(await ffmpeg([...read(file), ...KEEP, '-t', '1', '-f', muxer, start]))
      ) {
        return left;
      }
      const same = await factsOf(tools, start, signal);
      await fs.rm(start);
      if (!same) return left;
      layouts.add(layoutOf(same));
    }
    if (layouts.size !== 1) return left;

    // Pieces of one kind are joined from where they are. yt-dlp may have
    // finished one and been stopped in another, which leaves them of two
    // kinds, that count time differently: then each is made MPEG-TS first.
    const kindOf = ({ format, streams }: Facts) =>
      JSON.stringify([format, streams.map((stream) => stream.time_base)]);
    const mixed = new Set(known.map(kindOf)).size > 1;
    const list = [];
    for (const [at, { file, known: one }] of held.entries()) {
      const name = `piece-${at}`;
      const to = path.join(dir, name);
      if (mixed && one?.format !== 'mpegts') {
        if (!(await ffmpeg([...read(file), ...KEEP, '-f', 'mpegts', to]))) {
          return left;
        }
      } else {
        // A plain name, so the list never holds one from a site.
        await fs.symlink(file, to);
      }
      list.push(`file ${name}\n`);
    }
    const listed = path.join(dir, 'list');
    await fs.writeFile(listed, list.join(''));
    const file = path.join(dir, `joined${ext}`);
    const made = await ffmpeg([
      '-f',
      'concat',
      '-i',
      `file:${listed}`,
      ...KEEP,
      '-f',
      muxer,
      `file:${file}`,
    ]);
    // FFmpeg also says it is done when it passed over a piece it couldn't
    // read, so what came out is measured.
    const whole = made ? await factsOf(tools, file, signal) : null;
    return whole && holdsAll(whole, known) ? { ...left, file } : left;
  } catch {
    return all;
  }
}

/** Whether a joined file is as long as its pieces, and has their packets. */
function holdsAll(whole: Facts, pieces: Facts[]): boolean {
  const seconds = pieces.reduce((sum, piece) => sum + piece.seconds, 0);
  const near = Math.abs(whole.seconds - seconds);
  if (!(near <= SLACK_SECONDS * pieces.length)) return false;
  const counts = packetsOf(whole);
  return counts.every((streams, type) => {
    const each = pieces.map((piece) => packetsOf(piece)[type]);
    return (
      each.every((piece) => piece.length === streams.length) &&
      streams.every(
        (count, at) =>
          count >=
          each.reduce((sum, piece) => sum + piece[at], 0) -
            SLACK_PACKETS * pieces.length,
      )
    );
  });
}
