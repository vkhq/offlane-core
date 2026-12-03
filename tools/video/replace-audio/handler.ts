// SPDX-License-Identifier: GPL-3.0-or-later
import path from 'node:path';

import { MACOS } from '../../../shared/engines';
import type { HelperErrorCode } from '../../../shared/helper/protocol';
import { replaceAudioGain } from '../../../shared/media/engines';
import {
  type Volume,
  replaceAudioArgs,
  replaceAudioOutput,
  volumes,
} from '../../../shared/media/replaceAudio';
import {
  EngineError,
  type HandlerContext,
  HelperError,
  audioArgs,
  checkHelperOutput,
  defineHandler,
  fileInput,
  h264Args,
  helperPaths,
  mediaFacts,
  runEngine,
  runFfmpeg,
  sourceVideoBitrate,
  writeOutput,
} from '../../backend';
import type { OptionValues } from '../../options';
import { options } from './options';

type Context = HandlerContext<OptionValues<typeof options>>;

/** The loudest a file's sound may peak, in dB, and still count as silent:
 *  FFmpeg reports -91 dB for digital silence. */
const silentBelow = -90;

/** The share of the progress bar the check for silence fills. */
const listening = 5;

/**
 * Whether `audio`'s sound is silent from its start for `upTo` seconds (the
 * video's length, as no more of it is ever heard), or to its end: an audio
 * file with nothing in it would only make a silent video, so it is
 * refused in words. Hours of audio for a short video are never all read.
 */
async function isSilent(
  context: HandlerContext<unknown>,
  audio: string,
  seconds: number | null,
  upTo: number | null,
) {
  let peak: number | null = null;
  const listened =
    upTo !== null && (seconds === null || upTo < seconds) ? upTo : null;
  await runFfmpeg(
    context,
    [
      '-i',
      fileInput(audio),
      ...(listened !== null ? ['-t', String(listened)] : []),
      '-map',
      '0:a:0',
      '-af',
      'volumedetect',
      '-f',
      'null',
      '-',
    ],
    listened ?? seconds,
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

/** What went wrong in macOS's engine, in words a person can act on. */
function engineWords(code: HelperErrorCode, video: string, audio: string) {
  switch (code) {
    case 'unreadable':
      return `macOS couldn’t read ${video} or ${audio}. Choose FFmpeg under Engine.`;
    case 'too-long':
      return `${video} took too long to make.`;
    case 'cancelled':
      return 'Cancelled';
    default:
      return `macOS couldn’t put ${audio} into ${video}. Choose FFmpeg under Engine.`;
  }
}

/**
 * Has macOS's engine make the video: the helper copies the picture as it
 * is and encodes the new sound as AAC, in the video's own container (only
 * MP4, MOV and M4V reach it), into a folder of the run's own, from which
 * it is moved into place whole.
 */
async function makeOnMacos(
  context: Context,
  plan: {
    audio: string;
    ext: string;
    seconds: number | null;
    volume: Volume;
    keepOriginal: boolean;
  },
) {
  const { input, values, signal } = context;
  const video = path.basename(input);
  const audio = path.basename(plan.audio);
  await writeOutput(context, '-new-audio', plan.ext, async (dir) => {
    const file = path.join(dir, `made.${plan.ext}`);
    checkHelperOutput(file);
    const given = await helperPaths([input, plan.audio]);
    try {
      await runEngine(
        'media',
        values.engine,
        {
          command: 'replace-audio',
          input: {
            video: given.paths[0],
            audio: given.paths[1],
            out: file,
            loop: values.loopToFill,
            keepOriginal: plan.keepOriginal,
            gain: replaceAudioGain(plan.volume, plan.keepOriginal),
          },
        },
        {
          signal,
          ...(plan.seconds !== null && { inputSeconds: plan.seconds }),
          onProgress: (fraction) =>
            context.progress(
              fraction === null
                ? null
                : listening + (100 - listening) * fraction,
            ),
        },
      );
    } catch (error) {
      if (signal.aborted) throw new Error('Cancelled');
      if (error instanceof HelperError) {
        throw new Error(engineWords(error.code, video, audio));
      }
      if (error instanceof EngineError) throw error;
      throw new Error(`macOS couldn’t put ${audio} into ${video}.`);
    } finally {
      await given.done();
    }
    return { file, ext: plan.ext };
  });
}

/**
 * Puts another audio file's sound in place of a video's. The picture is
 * copied as it is; the sound is encoded as AAC at 192 kbps. The video's
 * length is always kept: shorter audio is followed by silence or, with
 * Loop to Fill, repeats; longer audio is cut at the video's end. Made by
 * macOS's engine or by FFmpeg, as the Engine option says; macOS's needs
 * no FFmpeg at all, so it measures the files itself and doesn't listen
 * for an audio file that is only silence, as FFmpeg's does.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const audio = values.audio;
    if (!audio) throw new Error('Choose the audio to put in.');
    const name = path.basename(audio);

    // Measured as the engine works: by macOS on its own, so it needs no
    // FFmpeg.
    const onMacos = values.engine === MACOS;
    const video = await mediaFacts(context, input, values.engine);
    if (!video.video)
      throw new Error('This file has no video to put audio in.');
    const sound = await mediaFacts(context, audio, values.engine);
    if (!sound.audio) throw new Error(`${name} has no sound in it.`);
    // Listening for silence is FFmpeg's; macOS's engine has no way to.
    if (
      !onMacos &&
      (await isSilent(context, audio, sound.duration, video.duration))
    ) {
      // Past the video by more than an encoder's padding.
      const longer =
        video.duration !== null &&
        (sound.duration === null || sound.duration > video.duration + 0.5);
      throw new Error(
        longer
          ? `${name} is silent for as long as the video lasts: there is no sound in it to use.`
          : `${name} is silent: there is no sound in it to use.`,
      );
    }
    if (context.signal.aborted) return;

    const ext = path.extname(input).slice(1);
    const output = replaceAudioOutput(ext, video.video.codec);
    const volume = (volumes as readonly string[]).includes(values.volume)
      ? (values.volume as Volume)
      : 'Same';
    const keepOriginal = values.keepOriginal && !!video.audio;
    const notes = [
      output.note,
      values.keepOriginal && !video.audio
        ? 'This video had no sound of its own to keep.'
        : null,
    ].filter(Boolean);

    if (onMacos) {
      // The page and the queue have already kept other kinds from it.
      await makeOnMacos(context, {
        audio,
        ext: output.ext,
        seconds: video.duration,
        volume,
        keepOriginal,
      });
      if (notes.length) context.note(notes.join(' '));
      return;
    }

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
    if (notes.length) context.note(notes.join(' '));
  },
});
