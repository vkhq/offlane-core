// SPDX-License-Identifier: GPL-3.0-or-later
import path from 'node:path';

import {
  defineHandler,
  fileInput,
  probeStreams,
  runFfmpeg,
  sourceVideoBitrate,
  undecodableName,
  videoArgs,
  videoFormats,
  writeOutput,
} from '../../backend';
import { options } from './options';
import { type VideoFormat, planConvert, splitVideoArgs } from './plan';

/**
 * Puts each video in the chosen container. Every stream the container can
 * hold is copied as it is, which is fast and loses nothing; the rest are
 * re-encoded, the picture at about the source's bitrate. Every audio track
 * is kept, and text subtitles where the container takes them; the note
 * says what was left out. An HEVC video can only be copied (into MP4, MOV
 * or MKV): Offlane has no HEVC decoder.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    if (!(videoFormats as readonly string[]).includes(values.format)) {
      throw new Error(`Offlane can’t make ${values.format || 'those'} videos.`);
    }
    const format = values.format as VideoFormat;
    const { duration, bitrate, streams } = await probeStreams(context, input);
    const video = streams.find((one) => one.type === 'video' && !one.cover);
    const { ext, args } = await videoArgs(
      context,
      format,
      sourceVideoBitrate({
        duration,
        bitrate,
        video: video
          ? {
              codec: video.codec,
              width: video.width,
              height: video.height,
              rotation: video.rotation,
              fps: video.fps,
              bitrate: video.bitrate,
            }
          : null,
        audio: null,
        cover: null,
      }),
    );
    const plan = planConvert(
      format,
      streams,
      splitVideoArgs(args),
      undecodableName,
    );
    await writeOutput(context, '', ext, async (dir) => {
      const file = path.join(dir, `video.${ext}`);
      await runFfmpeg(
        context,
        ['-i', fileInput(input), ...plan.args, file],
        duration,
      );
      return context.signal.aborted ? null : { file, ext };
    });
    if (plan.notes.length) context.note(plan.notes.join(' '));
  },
});
