// SPDX-License-Identifier: GPL-3.0-or-later
import path from 'node:path';

import {
  type Volume,
  replaceAudioArgs,
  replaceAudioOutput,
  volumes,
} from '../../../shared/media/replaceAudio';
import {
  type HandlerContext,
  audioArgs,
  defineHandler,
  fileInput,
  h264Args,
  probeMedia,
  runFfmpeg,
  sourceVideoBitrate,
} from '../../backend';
import { options } from './options';

/** The loudest a file's sound may peak, in dB, and still count as silent:
 *  FFmpeg reports -91 dB for digital silence. */
const silentBelow = -90;

/** The share of the progress bar the check for silence fills. */
const listening = 5;

/**
 * Whether `audio`'s sound is silent from start to end: an audio file with
 * nothing in it would only make a silent video, so it is refused in words.
 */
async function isSilent(
  context: HandlerContext<unknown>,
  audio: string,
  seconds: number | null,
) {
  let peak: number | null = null;
  await runFfmpeg(
    context,
    [
      '-i',
      fileInput(audio),
      '-map',
      '0:a:0',
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ],
    seconds,
    {
      span: [0, listening],
      onStderr: (line) => {
        const found = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(line);
        if (found) peak = found[1] === '-inf' ? -Infinity : Number(found[1]);
      },
    },
  );
  return peak !== null && peak < silentBelow;
}

/**
 * Puts another audio file's sound in place of a video's. The picture is
 * copied as it is; the sound is encoded as AAC at 192 kbps. The video's
 * length is always kept: shorter audio is followed by silence or, with
 * Loop to Fill, repeats; longer audio is cut at the video's end.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const audio = values.audio;
    if (!audio) throw new Error('Choose the audio to put in.');
    const name = path.basename(audio);

    const video = await probeMedia(context, input);
    if (!video.video)
      throw new Error('This file has no video to put audio in.');
    const sound = await probeMedia(context, audio);
    if (!sound.audio) throw new Error(`${name} has no sound in it.`);
    if (await isSilent(context, audio, sound.duration)) {
      throw new Error(`${name} is silent: there is no sound in it to use.`);
    }
    if (context.signal.aborted) return;

    const ext = path.extname(input).slice(1);
    const output = replaceAudioOutput(ext, video.video.codec);
    const volume = (volumes as readonly string[]).includes(values.volume)
      ? (values.volume as Volume)
      : 'Same';
    const keepOriginal = values.keepOriginal && !!video.audio;
    const picture = output.copy
      ? [
          '-c:v',
          'copy',
          // Apple's players open HEVC in MP4 and MOV only by this tag.
          ...(video.video.codec === 'hevc' ? ['-tag:v', 'hvc1'] : []),
        ]
      : // The H.264 encoder and settings every re-encoding video tool uses;
        // its audio is set again below.
        await h264Args(context, sourceVideoBitrate(video));
    const { args: aac } = await audioArgs(context, 'M4A', 192);

    await runFfmpeg(
      context,
      [
        ...replaceAudioArgs({
          video: fileInput(input),
          audio: fileInput(audio),
          videoSeconds: video.duration,
          loop: values.loopToFill,
          volume,
          keepOriginal,
          videoHasAudio: !!video.audio,
        }),
        ...picture,
        ...aac,
        '-movflags',
        '+faststart',
        context.outputPath('-new-audio', output.ext),
      ],
      video.duration,
      { span: [listening, 100] },
    );
    const notes = [
      output.note,
      values.keepOriginal && !video.audio
        ? 'This video had no sound of its own to keep.'
        : null,
    ].filter(Boolean);
    if (notes.length) context.note(notes.join(' '));
  },
});
