import { rm, stat } from 'node:fs/promises';
import path from 'node:path';

import {
  defineHandler,
  fileInput,
  h264Args,
  h264Encoder,
  type HandlerContext,
  probeMedia,
  runFfmpeg,
  writeOutput,
} from '../../backend';
import {
  alreadyUnder,
  fitTarget,
  fitVideo,
  missedFit,
  retryRate,
  VIDEO_TRIES,
} from '../../options';
import { options } from './options';

/** Bits per second when the source's own bitrate is unknown. */
const fallbackBitrate = 4_000_000;

/**
 * Re-encodes to H.264 and AAC in MP4 at a share of the source's bitrate:
 * from 15% at quality 0 to 65% at 100 (55% at the default 80).
 *
 * With a size to fit under, the bit rate is worked out from the video's
 * length instead, and the picture made smaller where quality would fall
 * too far. A video already under it is left alone; one that can't
 * sensibly get there makes nothing, and says the smallest it could be.
 */
export default defineHandler({
  options,
  async run(context) {
    const { input, values } = context;
    const target = fitTarget(values.fit, values.size);
    if (!target.ok) throw new Error(target.message);
    if (target.bytes !== null) {
      await fitUnder(context, target.bytes);
      return;
    }
    const media = await probeMedia(context, input);
    const share = 0.15 + (values.quality / 100) * 0.5;
    const video = Math.max(
      200_000,
      Math.round((media.bitrate ?? fallbackBitrate) * share) - 128_000,
    );
    const output = context.outputPath('-compressed', 'mp4');
    await runFfmpeg(
      context,
      [
        '-i',
        fileInput(input),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        ...(await h264Args(context, video)),
        output,
      ],
      media.duration,
    );
  },
});

/** The bytes in `file`, or a sentence if it can't be read. */
async function sizeOf(file: string): Promise<number> {
  try {
    return (await stat(file)).size;
  } catch {
    throw new Error('Can’t read this file. It may have been moved.');
  }
}

/**
 * Makes the job's video under `target` bytes. x264 makes it in two
 * passes, the first measuring where the bits are needed; the system's own
 * encoder can't, so it makes one. Either way the file made is measured,
 * and made again with fewer bits if it missed. It is worked on in a
 * temporary folder, with the first pass's notes, deleted however it ends;
 * only a file under the size is kept.
 */
async function fitUnder(context: HandlerContext<unknown>, target: number) {
  const size = await sizeOf(context.input);
  if (size <= target) {
    context.note(alreadyUnder(target));
    return;
  }
  const media = await probeMedia(context, context.input);
  if (context.signal.aborted) return;
  if (!media.video) throw new Error('There’s no picture in this file.');
  const duration = media.duration ?? 0;
  const fit = fitVideo(
    {
      duration: media.duration,
      width: media.video.width,
      height: media.video.height,
      fps: media.video.fps,
      hasAudio: media.audio !== null,
    },
    target,
  );
  if (!fit.ok) throw new Error(fit.message);
  const twoPass = (await h264Encoder(context)) === 'libx264';
  const filters = [
    fit.scaled && `scale=${fit.width}:${fit.height}`,
    fit.fps && `fps=${fit.fps}`,
  ].filter((filter): filter is string => Boolean(filter));
  const source = [
    '-i',
    fileInput(context.input),
    '-map',
    '0:v:0',
    ...(filters.length ? ['-vf', filters.join(',')] : []),
  ];

  await writeOutput(context, '-compressed', 'mp4', async (dir) => {
    let video = fit.video;
    let smallest = size;
    for (let attempt = 0; attempt < VIDEO_TRIES; attempt++) {
      // The first try fills most of the bar; any more share the rest.
      const [from, to] =
        attempt === 0
          ? [0, 85]
          : [85 + (attempt - 1) * 7.5, 85 + attempt * 7.5];
      const middle = twoPass ? from + (to - from) * 0.4 : from;
      const args = await h264Args(context, video, {
        ...(fit.audio !== null && { audioBitrate: fit.audio }),
      });
      const passLog = path.join(dir, `pass-${attempt}`);
      if (twoPass) {
        // The first pass only measures: no sound, and nothing written but
        // its notes.
        await runFfmpeg(
          context,
          [
            ...source,
            // The picture's half of the arguments, which come first.
            ...args.slice(0, args.indexOf('-c:a')),
            '-pass',
            '1',
            '-passlogfile',
            passLog,
            '-an',
            '-f',
            'null',
            '-',
          ],
          duration,
          { span: [from, middle] },
        );
        if (context.signal.aborted) return null;
      }
      const output = path.join(dir, `video-${attempt}.mp4`);
      await runFfmpeg(
        context,
        [
          ...source,
          '-map',
          '0:a:0?',
          ...args,
          ...(twoPass ? ['-pass', '2', '-passlogfile', passLog] : []),
          output,
        ],
        duration,
        { span: [middle, to] },
      );
      if (context.signal.aborted) return null;
      const made = await sizeOf(output);
      if (made <= target) {
        if (fit.scaled) {
          context.note(
            `The picture was made ${fit.width} × ${fit.height} to fit.`,
          );
        }
        return { file: output, ext: 'mp4' };
      }
      smallest = Math.min(smallest, made);
      // A try not kept goes at once, as the next may need the room.
      await rm(output, { force: true });
      const next = retryRate(video, duration, target, made);
      if (next === null) break;
      video = next;
    }
    throw new Error(missedFit(target, smallest));
  });
}
