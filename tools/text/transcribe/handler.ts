// SPDX-License-Identifier: GPL-3.0-or-later
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  EngineError,
  HelperError,
  defineHandler,
  fileInput,
  probeMedia,
  runEngine,
  runFfmpeg,
  writeOutput,
} from '../../backend';
import {
  type Segment,
  type TranscriptFormat,
  liveText,
  transcriptExt,
  writeTranscript,
} from '../../../shared/text/subtitles';
import {
  NO_SOUND,
  NO_SPEECH,
  languageProblem,
  transcribeProblem,
} from './problems';
import { options } from './options';

/** The part of the bar making the sound the engine reads fills, in
 *  percent: it takes seconds even for an hour. */
const PREPARED = 10;

/** The engine's own reason, in the person's words; anything else (a file
 *  that couldn't be written, FFmpeg's error) as it is. */
function said(error: unknown, language: string): unknown {
  if (error instanceof HelperError) {
    return new Error(transcribeProblem(error.code, language));
  }
  return error;
}

/**
 * Turns the speech in a sound or video file into text, on the engine
 * chosen: as plain text in paragraphs (with a time at each, if asked), or as
 * SRT or VTT subtitles. FFmpeg first makes the file's sound into what speech
 * engines read (16 kHz mono WAV) in the job's own folder; the engine's lines
 * show on the card as they are heard. A language not yet on this Mac stops
 * it before any work, saying how to get it.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values, signal } = context;
    const language = values.language;
    if (!language) throw new Error('Choose a language under Language first.');
    const engine = values.engine;

    // Asked first, so a language still to be downloaded costs nothing.
    let status;
    try {
      ({ status } = await runEngine(
        'speech',
        engine,
        {
          command: 'speech-language',
          input: { language, install: false },
        },
        { signal },
      ));
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw said(error, language);
    }
    const missing = languageProblem(language, status);
    if (missing) throw new Error(missing);

    const media = await probeMedia(context, context.input);
    if (!media.audio) throw new Error(NO_SOUND);

    const segments: Segment[] = [];
    const written = await writeOutput(
      context,
      '',
      transcriptExt(values.format as TranscriptFormat),
      async (dir) => {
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
          { span: [0, PREPARED] },
        );
        context.progress(PREPARED);
        try {
          await runEngine(
            'speech',
            engine,
            { command: 'transcribe', input: { audio: sound, language } },
            {
              signal,
              ...(media.duration !== null && { inputSeconds: media.duration }),
              onProgress: (fraction) =>
                context.progress(
                  fraction === null
                    ? null
                    : PREPARED + fraction * (100 - PREPARED),
                ),
              onSegment: (segment) => {
                segments.push(segment);
                context.partial?.(liveText(segments));
              },
            },
          );
        } catch (error) {
          throw said(error, language);
        }
        const transcript = writeTranscript(
          segments,
          values.format as TranscriptFormat,
          values.timestamps,
        );
        if (!transcript.text.trim()) throw new Error(NO_SPEECH);
        const file = path.join(dir, `transcript.${transcript.ext}`);
        await writeFile(file, transcript.text, 'utf8');
        return { file, ext: transcript.ext };
      },
    );
    if (!written) throw new Error(NO_SPEECH);
  },
});
