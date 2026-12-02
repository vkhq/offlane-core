// SPDX-License-Identifier: GPL-3.0-or-later
import { open } from 'node:fs/promises';
import path from 'node:path';

import { MACOS } from '../../../shared/engines';
import { WAV_HEADER_BYTES, wavFormatOf } from '../../../shared/media/wav';
import {
  AFCONVERT_EXTENSIONS,
  type HandlerContext,
  aacBitrate,
  afconvertArgs,
  audioArgs,
  defineHandler,
  fileInput,
  isAfconvertFormat,
  mediaFacts,
  probeMedia,
  runAfconvert,
  runFfmpeg,
  writeOutput,
} from '../../backend';
import type { OptionValues } from '../../options';
import { options } from './options';
import { recordingKbps } from './quality';

type Context = HandlerContext<OptionValues<typeof options>>;

/** How many channels a take has, from its WAV header; two for any other
 *  kind of file, or one whose header can't be read. */
async function channelsOf(file: string): Promise<number> {
  try {
    const handle = await open(file, 'r');
    try {
      const header = new Uint8Array(WAV_HEADER_BYTES);
      await handle.read(header, 0, WAV_HEADER_BYTES, 0);
      return wavFormatOf(header)?.channels ?? 2;
    } finally {
      await handle.close();
    }
  } catch {
    return 2;
  }
}

/**
 * Saves the take with afconvert, macOS's own: M4A (AAC at the Quality's
 * bitrate) or WAV, made in a folder of the run's own and moved into place
 * whole, once macOS has said there is sound in it. MP3 is FFmpeg's, and
 * the queue keeps it from this engine.
 */
async function onMacos(context: Context) {
  const { input, values, signal } = context;
  const format = values.format;
  if (!isAfconvertFormat(format)) {
    throw new Error(`${format} can’t be made with macOS’s engine.`);
  }
  const media = await mediaFacts(context, input, MACOS);
  if (!media.audio) throw new Error('The recording has no sound in it.');
  const ext = AFCONVERT_EXTENSIONS[format];
  const bitrate = aacBitrate(
    recordingKbps(values.quality),
    await channelsOf(input),
  );
  // afconvert says nothing of how far it has got; it takes seconds even
  // for an hour.
  context.progress(null);
  await writeOutput(context, '', ext, async (dir) => {
    const made = path.join(dir, `made.${ext}`);
    await runAfconvert(
      afconvertArgs(path.resolve(input), made, format, bitrate),
      signal,
    );
    return { file: made, ext };
  });
}

/**
 * Saves a recording in the format chosen: M4A (AAC) or MP3 at the
 * Quality's bitrate, or WAV. The page records WAV, written to disk as it
 * records; this makes the file a person keeps, named as the recording is
 * ("Recording 2026-11-20 at 10.15.32.m4a"), with afconvert on macOS's
 * engine or with FFmpeg.
 */
export default defineHandler({
  options,
  async run(context) {
    if (context.values.engine === MACOS) return onMacos(context);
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
    // A take kept from an older version has no length written into it, so
    // the time it will take can't be told; it takes seconds even for an
    // hour.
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
