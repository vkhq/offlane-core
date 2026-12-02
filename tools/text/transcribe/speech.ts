// SPDX-License-Identifier: GPL-3.0-or-later
// Transcribe's job, for every tool that turns speech into timed lines:
// Transcribe itself, and Burn In Subtitles when its subtitles are heard
// from the video. The engine's reasons come out as they are, as
// HelperError, so each tool says them in its own words.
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
 * handed to `onSegment` as it is heard.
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
      sound,
    ],
    media.duration,
    { span: [from, prepared] },
  );
  context.progress(prepared);
  const segments: Segment[] = [];
  await runEngine(
    'speech',
    engine,
    { command: 'transcribe', input: { audio: sound, language } },
    {
      signal: context.signal,
      ...(media.duration !== null && { inputSeconds: media.duration }),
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
