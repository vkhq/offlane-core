// SPDX-License-Identifier: GPL-3.0-or-later
// Transcribe's job, for every tool that turns speech into timed lines:
// Transcribe itself, and Burn In Subtitles when its subtitles are heard
// from the video. The engine's reasons come out as they are, as
// HelperError, so each tool says them in its own words.
import { stat } from 'node:fs/promises';
import path from 'node:path';

import {
  type HandlerContext,
  type MediaInfo,
  fileInput,
  runEngine,
  runFfmpeg,
} from '../../backend';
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
 * The speech in the run's input as timed lines, heard by `engine` in
 * `language`. FFmpeg first makes the input's sound into what speech
 * engines read (16 kHz mono WAV) in `dir`, a folder of the run's own,
 * which the caller removes. The bar moves through `span`: the sound takes
 * its first tenth, as it takes seconds even for an hour. Each line is
 * handed to `onSegment` as it is heard. Sound longer than can be heard in
 * one go is refused, in words, before any work where its length is known,
 * and else once made, of which no more than that is ever written.
 */
export async function transcribeSpeech(
  context: HandlerContext<unknown>,
  {
    engine,
    language,
    media,
    dir,
    span = [0, 100],
    onSegment,
  }: {
    engine: string;
    language: string;
    media: MediaInfo;
    dir: string;
    span?: [number, number];
    onSegment?: (segment: Segment, all: readonly Segment[]) => void;
  },
): Promise<Segment[]> {
  const [from, to] = span;
  const longer = speechTooLong(media.duration);
  if (longer) throw new Error(longer);
  const prepared = from + (to - from) / 10;
  const sound = path.join(dir, 'sound.wav');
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
    media.duration,
    { span: [from, prepared] },
  );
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
