// SPDX-License-Identifier: GPL-3.0-or-later
// Transcribe's job, for every tool that turns speech into timed lines:
// Transcribe itself, and Burn In Subtitles when its subtitles are heard
// from the video. The engine's reasons come out as they are, as
// HelperError, so each tool says them in its own words.
import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  EngineError,
  type HandlerContext,
  HelperError,
  type MediaInfo,
  checkHelperOutput,
  fileInput,
  helperPaths,
  runEngine,
  runFfmpeg,
} from '../../backend';
import { MACOS } from '../../../shared/engines';
import type { LanguageStatus } from '../../../shared/helper/protocol';
import type { Segment } from '../../../shared/text/subtitles';
import { MAX_SPEECH_SECONDS, speechTooLong } from './problems';

/**
 * How speech in `language` stands on `engine`: on this Mac, to be
 * downloaded, or not a language it can do. Asked before any work, so a
 * language still to be downloaded costs nothing.
 */
export async function speechLanguageStatus(
  context: HandlerContext<unknown>,
  engine: string,
  language: string,
): Promise<LanguageStatus> {
  const { status } = await runEngine(
    'speech',
    engine,
    { command: 'speech-language', input: { language, install: false } },
    { signal: context.signal },
  );
  return status;
}

/**
 * Makes the run's input's sound into what speech engines read (16 kHz
 * mono 16-bit WAV) at `sound`: by macOS (the helper's extract-audio) when
 * `by` is its engine, else by FFmpeg, no more than a second past the most
 * that can be heard, filling the bar through `span`.
 */
async function takeSound(
  context: HandlerContext<unknown>,
  {
    by,
    sound,
    seconds,
    span,
  }: {
    by: string;
    sound: string;
    seconds: number | null;
    span: [number, number];
  },
): Promise<void> {
  const [from, to] = span;
  if (by !== MACOS) {
    await runFfmpeg(
      context,
      [
        '-i',
        fileInput(context.input),
        '-map',
        '0:a:0',
        '-vn',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'pcm_s16le',
        '-map_metadata',
        '-1',
        // A second past the most heard, so a file whose length wasn't
        // known is told from one that just fits.
        '-t',
        String(MAX_SPEECH_SECONDS + 1),
        sound,
      ],
      seconds,
      { span },
    );
    return;
  }
  // Made in the run's own folder, which is in the save folder: one whose
  // name the helper can't be given is said, in words.
  checkHelperOutput(sound);
  const given = await helperPaths([context.input]);
  try {
    await runEngine(
      'media',
      MACOS,
      {
        command: 'extract-audio',
        input: { media: given.paths[0], out: sound },
      },
      {
        signal: context.signal,
        ...(seconds !== null && { inputSeconds: seconds }),
        onProgress: (fraction) =>
          context.progress(
            fraction === null ? null : from + fraction * (to - from),
          ),
      },
    );
  } catch (error) {
    if (context.signal.aborted) throw new Error('Cancelled');
    // Said in the tool's words, as any other of the engine's reasons.
    if (error instanceof HelperError || error instanceof EngineError) {
      throw error;
    }
    throw new Error('macOS couldn’t take the sound out of this file.');
  } finally {
    await given.done();
  }
}

/**
 * The speech in the run's input as timed lines, heard by `engine` in
 * `language`. Its sound is first made into what speech engines read (16
 * kHz mono WAV) in `dir`, a folder of the run's own, which the caller
 * removes: by macOS where `soundBy` is its engine, so no FFmpeg is needed,
 * else by FFmpeg. The bar moves through `span`: the sound takes its first
 * tenth, as it takes seconds even for an hour. Each line is handed to
 * `onSegment` as it is heard. Sound longer than can be heard in one go is
 * refused, in words, before any work where its length is known (macOS
 * always says it), and else once made, of which FFmpeg never writes more
 * than that.
 */
export async function transcribeSpeech(
  context: HandlerContext<unknown>,
  {
    engine,
    language,
    media,
    dir,
    soundBy,
    span = [0, 100],
    onSegment,
  }: {
    engine: string;
    language: string;
    media: MediaInfo;
    dir: string;
    /** The engine that takes the sound out: macOS's, or anything else
     *  for FFmpeg. */
    soundBy: string;
    span?: [number, number];
    onSegment?: (segment: Segment, all: readonly Segment[]) => void;
  },
): Promise<Segment[]> {
  const [from, to] = span;
  const longer = speechTooLong(media.duration);
  if (longer) throw new Error(longer);
  const prepared = from + (to - from) / 10;
  const sound = path.join(dir, 'sound.wav');
  await takeSound(context, {
    by: soundBy,
    sound,
    seconds: media.duration,
    span: [from, prepared],
  });
  context.progress(prepared);
  // Its length, from its size: 16,000 samples of two bytes a second, after
  // a header of a few dozen bytes.
  const seconds = Math.max(0, ((await stat(sound)).size - 44) / 32_000);
  const made = speechTooLong(seconds);
  if (made) throw new Error(made);
  const segments: Segment[] = [];
  await runEngine(
    'speech',
    engine,
    { command: 'transcribe', input: { audio: sound, language } },
    {
      signal: context.signal,
      inputSeconds: media.duration ?? seconds,
      onProgress: (fraction) =>
        context.progress(
          fraction === null ? null : prepared + fraction * (to - prepared),
        ),
      onSegment: (segment) => {
        segments.push(segment);
        onSegment?.(segment, segments);
      },
    },
  );
  return segments;
}
