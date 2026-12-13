// SPDX-License-Identifier: GPL-3.0-or-later
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  type CutPlan,
  type TimeRange,
  cutCues,
  cutFormat,
  cutKept,
  defineHandler,
  knownWordsOf,
  probeMedia,
  readCutPlan,
  readLoudness,
  snapSpans,
  spansByWords,
  subtitlesFile,
  wordsPrint,
  writeOutput,
} from '../../backend';
import { options } from './options';

/** Said for a file with no sound: it has no words to cut by. */
export const NO_SOUND = 'This file has no sound, so it has no words to cut by.';

/** Said where subtitles were asked for but the words aren't at hand. */
export const NO_WORDS =
  'The words weren’t at hand any more, so no subtitles were saved. Open the file in Cut by Words again to save them.';

/** Said where the words changed since the page showed them. */
export const WORDS_CHANGED =
  'The words have changed since they were shown, so no subtitles were saved.';

/** Said where nothing kept has words to subtitle. */
export const NO_SUBTITLES =
  'Nothing kept has words, so no subtitles were saved.';

/** How much of the bar weighing the sound takes. */
const WEIGHED = 15;

/**
 * Cuts a recording to the stretches its page kept: the words struck out in
 * its transcript are gone, and the rest is joined in order by the cutter
 * Cut Silences uses, each cut first moved to the quietest moment near it
 * so joins land in silence. The original is never changed: the cut is a
 * new file, and its subtitles, with the words put right and their times
 * moved to match, a second one beside it, made from the very words the
 * page showed. The plan is checked as untrusted before any work.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const media = await probeMedia(context, input);
    if (!media.audio) throw new Error(NO_SOUND);
    // Checked at once where the length is known, so a bad plan is said
    // before any work; again once the sound is weighed.
    if (media.duration) {
      const early = readCutPlan(values.cuts, media.duration);
      if ('problem' in early) throw new Error(early.problem);
    }
    // The very words the page showed, where they are still at hand.
    const times = await knownWordsOf(input);
    const format = await cutFormat(context, input, media);
    const wantsSubtitles = values.subtitles !== 'None';

    let plan: CutPlan | null = null;
    let kept: TimeRange[] | null = null;
    const written = await writeOutput(
      context,
      '-cut',
      format.ext,
      async (dir) => {
        const loudness = await readLoudness(context.ffmpeg().ffmpeg, input, {
          seconds: media.duration,
          signal: context.signal,
          onProgress: (fraction) => context.progress(fraction * WEIGHED),
        });
        if (!loudness) throw new Error(NO_SOUND);
        const length = media.duration ?? loudness.levels.length / loudness.rate;
        const read = readCutPlan(values.cuts, length);
        if ('problem' in read) throw new Error(read.problem);
        plan = read.plan;
        const byWords =
          times && spansByWords(read.plan, times, loudness, length);
        const cut = await cutKept(context, {
          input,
          media,
          format,
          kept: byWords ?? snapSpans(read.plan.spans, loudness, length),
          length,
          dir,
          span: [WEIGHED, 100],
        });
        kept = cut.kept;
        return { file: cut.file, ext: cut.ext };
      },
    );
    const notes = format.sound?.note ? [format.sound.note] : [];
    if (written && plan && kept && wantsSubtitles) {
      const { fixes, print } = plan;
      if (!times) {
        notes.push(NO_WORDS);
      } else if (wordsPrint(times) !== print) {
        notes.push(WORDS_CHANGED);
      } else {
        const cues = cutCues(times.words, fixes, kept);
        const file = subtitlesFile(cues, values.subtitles);
        if (cues.length === 0) {
          notes.push(NO_SUBTITLES);
        } else if (file) {
          await writeOutput(context, '-cut', file.ext, async (dir) => {
            const out = path.join(dir, `subtitles.${file.ext}`);
            await writeFile(out, file.text, 'utf8');
            return { file: out, ext: file.ext };
          });
        }
      }
    }
    if (written && notes.length > 0) context.note(notes.join(' '));
  },
});
