// SPDX-License-Identifier: GPL-3.0-or-later
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  FILLER_LANGUAGES,
  FILLERS_NEED_WHISPER,
  HelperError,
  type HelperWord,
  defineHandler,
  engineOffersFor,
  fileInput,
  fillerEngine,
  fillerPrompt,
  h264Args,
  joinGraph,
  keptSeconds,
  onFrames,
  pauseSettings,
  planSilences,
  probeMedia,
  readLoudness,
  runFfmpeg,
  sameAudioFormat,
  silencesNote,
  sourceVideoBitrate,
  tidyWords,
  transcribeProblem,
  transcribeSpeech,
  writeOutput,
} from '../../backend';
import { options } from './options';

/** Said for a file with no sound: pauses are found by how loud it is. */
export const NO_SOUND = 'This file has no sound, so it has no pauses to find.';

/** Said where the cuts would leave nothing. */
export const NOTHING_LEFT = 'Cutting these would leave nothing of the file.';

/** Said where "um" and "uh" were asked for but none was heard. */
export const NO_FILLERS = 'No “um” or “uh” was heard.';

/** The longest filter graph given to FFmpeg as an argument, in characters;
 *  a longer one is written to a file it reads. */
export const INLINE_GRAPH = 64 * 1024;

/** What the tool is called where engines are offered for it. */
const NAME = 'Cut Silences';

/**
 * Shortens every pause in a recording to the pause chosen to be left, and,
 * if asked, cuts each "um" and "uh" with the pause after it. Pauses are
 * found by how loud the sound is, so no transcript is needed; "um" and
 * "uh" are found in the words Whisper hears, as macOS's speech engine
 * leaves them out of its text, so that is refused before any work where no
 * Whisper is downloaded. Each cut lands at the quietest moment near it and
 * fades over a few milliseconds, so the joins never click. A video is
 * re-encoded as H.264 and AAC in MP4, its picture and sound cut alike so
 * they stay together; a sound file comes back in the format it came in.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const { shortest, leave } = pauseSettings(values.shortest, values.leave);
    const language = FILLER_LANGUAGES[values.language] ?? 'en';
    const whisper = values.fillers
      ? fillerEngine(engineOffersFor('speech', NAME))
      : null;
    if (values.fillers && !whisper) throw new Error(FILLERS_NEED_WHISPER);

    const media = await probeMedia(context, input);
    if (!media.audio) throw new Error(NO_SOUND);
    const picture = media.video;
    const sound = picture ? null : await sameAudioFormat(context, input, media);
    // Its maps are swapped for the graph's: the sound comes from there.
    if (sound && (sound.args[0] !== '-map' || sound.args[1] !== '0:a:0')) {
      throw new Error('The sound’s format couldn’t be kept.');
    }
    const ext = sound?.ext ?? 'mp4';
    // The bar: weighing the sound, then hearing the words if asked, then
    // joining what is kept, which takes longest.
    const weighed = whisper ? 10 : 15;
    const heard = whisper ? 50 : weighed;

    let note = '';
    const written = await writeOutput(context, '-cut', ext, async (dir) => {
      const loudness = await readLoudness(context.ffmpeg().ffmpeg, input, {
        seconds: media.duration,
        signal: context.signal,
        onProgress: (fraction) => context.progress(fraction * weighed),
      });
      if (!loudness) throw new Error(NO_SOUND);
      const length = media.duration ?? loudness.levels.length / loudness.rate;

      let words;
      if (whisper) {
        const found: HelperWord[] = [];
        try {
          await transcribeSpeech(context, {
            engine: whisper.id,
            language,
            media,
            dir,
            soundBy: 'ffmpeg',
            span: [weighed, heard],
            onWords: (more) => found.push(...more),
            vocabulary: fillerPrompt(language),
          });
        } catch (error) {
          if (error instanceof HelperError) {
            throw new Error(transcribeProblem(error.code, language));
          }
          throw error;
        }
        // The sound made for the engine is done with: it can be large.
        await rm(path.join(dir, 'sound.wav'), { force: true });
        words = tidyWords(found);
      }

      const plan = planSilences({
        loudness,
        length,
        shortest,
        leave,
        words,
        language,
      });
      const kept = picture
        ? onFrames(plan.kept, picture.fps, length)
        : plan.kept;
      const graph = joinGraph(kept, length, { video: picture !== null });
      if (!graph) throw new Error(NOTHING_LEFT);
      let graphArgs = ['-filter_complex', graph];
      if (graph.length > INLINE_GRAPH) {
        const file = path.join(dir, 'cuts.txt');
        await writeFile(file, graph, 'utf8');
        graphArgs = ['-/filter_complex', file];
      }
      const out = path.join(dir, `cut.${ext}`);
      const outputArgs = sound
        ? [
            '-map',
            '[a]',
            ...sound.args.slice(2),
            ...(ext === 'm4a' ? ['-movflags', '+faststart'] : []),
          ]
        : [
            '-map',
            '[v]',
            '-map',
            '[a]',
            ...(await h264Args(context, sourceVideoBitrate(media))),
          ];
      await runFfmpeg(
        context,
        ['-i', fileInput(input), ...graphArgs, ...outputArgs, out],
        keptSeconds(kept),
        { span: [heard, 100] },
      );

      note = [
        silencesNote(plan),
        whisper && plan.fillers.length === 0 ? NO_FILLERS : '',
        sound?.note ?? '',
      ]
        .filter(Boolean)
        .join(' ');
      return { file: out, ext };
    });
    if (written && note) context.note(note);
  },
});
