// SPDX-License-Identifier: GPL-3.0-or-later
import { writeFile } from 'node:fs/promises';

import path from 'node:path';

import {
  EngineError,
  HelperError,
  defineHandler,
  mediaFacts,
  writeOutput,
} from '../../backend';
import { MACOS, engineDefinition } from '../../../shared/engines';
import { macosTakesSound } from '../../../shared/media/engines';
import {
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
import { speechLanguageStatus, transcribeSpeech } from './speech';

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
 * SRT or VTT subtitles. The file's sound is first made into what speech
 * engines read (16 kHz mono WAV) in the job's own folder: by macOS, when
 * its engine hears it and it reads the file, so no FFmpeg is needed; else
 * by FFmpeg. The engine's lines show on the card as they are heard. A
 * language not yet on this Mac stops it before any work, saying how to get
 * it. Whisper, downloaded, hears the language itself where none is chosen.
 */
export default defineHandler({
  options,
  async run(context) {
    const { values } = context;
    const language = values.language;
    const engine = values.engine;
    // '' leaves the language to an engine that hears it itself.
    if (!language && !engineDefinition('speech', engine)?.automatic) {
      throw new Error('Choose a language under Language first.');
    }

    // Asked first, so a language still to be downloaded costs nothing.
    let status;
    try {
      status = await speechLanguageStatus(context, engine, language);
    } catch (error) {
      if (error instanceof EngineError) throw error;
      throw said(error, language);
    }
    const missing = languageProblem(language, status);
    if (missing) throw new Error(missing);

    // As the queue decided which toolkits the run needs (runToolkits).
    const soundBy =
      engine === MACOS && macosTakesSound(path.basename(context.input))
        ? MACOS
        : 'ffmpeg';
    const media = await mediaFacts(context, context.input, soundBy);
    if (!media.audio) throw new Error(NO_SOUND);

    const written = await writeOutput(
      context,
      '',
      transcriptExt(values.format as TranscriptFormat),
      async (dir) => {
        let segments;
        try {
          segments = await transcribeSpeech(context, {
            engine,
            language,
            media,
            dir,
            soundBy,
            onSegment: (_, all) => context.partial?.(liveText(all)),
          });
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
