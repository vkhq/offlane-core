// SPDX-License-Identifier: GPL-3.0-or-later
import { symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  defineHandler,
  fileInput,
  h264Args,
  probeStreams,
  runFfmpeg,
  undecodableName,
  writeOutput,
} from '../../backend';
import { options } from './options';
import { type Clip, concatList, concatListOf, planMerge } from './plan';

/**
 * Joins the videos, in the order given, into one. Clips that are alike
 * (the same codec, size, frame rate and sound) are joined as they are,
 * which is fast and loses nothing. Otherwise each is fitted into the
 * largest one's size with black bars, at one frame rate, with silence
 * where a clip has no sound, and the whole is encoded once as H.264 and
 * AAC in MP4. Progress runs across all of them.
 */
export default defineHandler({
  options,
  combines: true,
  async run(context) {
    const { inputs } = context;
    // As messages name them: on one line, whatever is in them.
    const names = inputs.map((input) =>
      path.basename(input).replace(/\p{Cc}/gu, ' '),
    );
    const clips: Clip[] = [];
    let bitrate = 0;
    for (const input of inputs) {
      const probed = await probeStreams(context, input);
      if (context.signal.aborted) return;
      clips.push({
        ext: path.extname(input).slice(1).toLowerCase(),
        duration: probed.duration,
        streams: probed.streams,
      });
      bitrate = Math.max(bitrate, probed.bitrate ?? 0);
    }
    const plan = planMerge(clips, names, undecodableName);
    const total = clips.every((clip) => clip.duration)
      ? clips.reduce((sum, clip) => sum + (clip.duration ?? 0), 0)
      : null;

    await writeOutput(context, '-merged', plan.ext, async (dir) => {
      const file = path.join(dir, `merged.${plan.ext}`);
      if (plan.mode === 'copy') {
        // Each clip is linked under a plain name, so the list needs no
        // escaping, whatever the clips are called; on a disk that can't
        // hold links, the list names them where they are.
        const list = path.join(dir, 'list.ffconcat');
        let linked = true;
        try {
          for (const [i, input] of inputs.entries()) {
            await symlink(
              input,
              path.join(dir, `part-${i}.${plan.partExts[i]}`),
            );
          }
        } catch {
          linked = false;
        }
        await writeFile(
          list,
          linked ? concatList(plan.partExts) : concatListOf(inputs),
        );
        await runFfmpeg(
          context,
          [
            '-f',
            'concat',
            ...(linked ? [] : ['-safe', '0']),
            '-i',
            fileInput(list),
            ...plan.args,
            file,
          ],
          total,
        );
      } else {
        await runFfmpeg(
          context,
          [
            ...inputs.flatMap((input) => ['-i', fileInput(input)]),
            '-filter_complex',
            plan.filter,
            '-map',
            '[v]',
            ...(plan.sound ? ['-map', '[a]'] : []),
            ...(await h264Args(context, Math.max(1_000_000, bitrate))),
            file,
          ],
          total,
        );
      }
      return context.signal.aborted ? null : { file, ext: plan.ext };
    });
    if (plan.notes.length) context.note(plan.notes.join(' '));
  },
});
