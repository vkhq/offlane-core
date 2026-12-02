// SPDX-License-Identifier: GPL-3.0-or-later
import {
  audioArgs,
  defineHandler,
  fileInput,
  probeMedia,
  runFfmpeg,
} from '../../backend';
import { options } from './options';
import { recordingKbps } from './quality';

/**
 * Saves a recording in the format chosen: M4A (AAC) or MP3 at the
 * Quality's bitrate, or WAV. The page records in its own format (WebM with
 * Opus), written to disk as it records; this makes the file a person keeps,
 * named as the recording is ("Recording 2026-11-20 at 10.15.32.m4a").
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const media = await probeMedia(context, input);
    const source = media.audio;
    if (!source) throw new Error('The recording has no sound in it.');
    const made = await audioArgs(
      context,
      values.format,
      recordingKbps(values.quality),
      source,
    );
    // The recorder doesn't write a length into its file, so the time it
    // will take can't be told; it takes seconds even for an hour.
    if (!media.duration) context.progress(null);
    await runFfmpeg(
      context,
      [
        '-i',
        fileInput(input),
        '-map',
        '0:a:0',
        ...made.args,
        // Nothing of the recorder's own (its name, as the encoder) is kept.
        '-map_metadata',
        '-1',
        ...(made.ext === 'm4a' ? ['-movflags', '+faststart'] : []),
        context.outputPath('', made.ext),
      ],
      media.duration,
    );
  },
});
