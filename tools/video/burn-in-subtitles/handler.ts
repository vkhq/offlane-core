// SPDX-License-Identifier: GPL-3.0-or-later
import { constants } from 'node:fs';
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  EngineError,
  type HandlerContext,
  HelperError,
  type MediaInfo,
  defineHandler,
  fileInput,
  h264Args,
  probeMedia,
  runEngine,
  runFfmpeg,
  sourceVideoBitrate,
  writeOutput,
  writeSubtitleFonts,
} from '../../backend';
import type { OptionValues } from '../../options';
import { MACOS } from '../../../shared/engines';
import type { HelperErrorCode } from '../../../shared/helper/protocol';
import { subtitleSize } from '../../../shared/media/engines';
import {
  ASS_LOOK_KEPT,
  type CheckedSubtitles,
  MAX_SUBTITLE_BYTES,
  NONE_SHOWN,
  type SubtitleStyle,
  type TextSize,
  checkSubtitles,
  forceStyle,
  previewTime,
  subtitleLook,
  subtitlesFilter,
} from '../../../shared/media/subtitles';
import { options } from './options';

type Context = HandlerContext<OptionValues<typeof options>>;

/** The widest the preview frame is made: wider than its card at any size,
 *  and far smaller than a 4K frame's bytes. */
const previewWidth = 1280;

/**
 * A subtitle file's bytes, read once through one handle so the file checked
 * is the file used: never more than one byte past the most taken, so a
 * huge file is refused without being read, and never a pipe or device put
 * where the file was, which could hang the run.
 */
async function readSubtitles(file: string): Promise<Uint8Array> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch {
    throw new Error('The subtitle file can’t be read. Choose it again.');
  }
  try {
    if (!(await handle.stat()).isFile()) {
      throw new Error('The subtitle file can’t be read. Choose it again.');
    }
    const bytes = new Uint8Array(MAX_SUBTITLE_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        length,
        bytes.length - length,
      );
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return bytes.subarray(0, length);
  } finally {
    await handle.close();
  }
}

/** What a run and its preview both work from. */
type Prepared = {
  checked: CheckedSubtitles;
  media: MediaInfo;
  /** The run's own copy of the subtitles, as UTF-8 text. */
  file: string;
  /** The subtitles filter, drawing from the run's own copies. */
  filter: string;
};

/** What went wrong in macOS's engine, in words a person can act on. */
function engineWords(code: HelperErrorCode, video: string) {
  switch (code) {
    case 'unreadable':
      return `macOS couldn’t read ${video}. Choose FFmpeg under Engine.`;
    case 'too-long':
      return `${video} took too long to make.`;
    case 'cancelled':
      return 'Cancelled';
    default:
      return `macOS couldn’t put the subtitles on ${video}. Choose FFmpeg under Engine.`;
  }
}

/**
 * Has macOS's engine make the video: the helper draws the cues of the
 * run's own copy of the subtitles (SRT or VTT, as UTF-8) onto every frame,
 * in the system's font with a dark edge, and encodes H.264 into a folder of
 * the run's own, from which the video is moved into place whole.
 */
async function onMacos(context: Context, { media, file }: Prepared) {
  const { input, values, signal } = context;
  const video = path.basename(input);
  await writeOutput(context, '-subtitled', 'mp4', async (dir) => {
    const made = path.join(dir, 'made.mp4');
    try {
      await runEngine(
        'media',
        values.engine,
        {
          command: 'burn-subtitles',
          input: {
            video: path.resolve(input),
            subtitles: file,
            out: made,
            size: subtitleSize(values.textSize),
          },
        },
        {
          signal,
          ...(media.duration !== null && { inputSeconds: media.duration }),
          onProgress: (fraction) =>
            context.progress(fraction === null ? null : 100 * fraction),
        },
      );
    } catch (error) {
      if (signal.aborted) throw new Error('Cancelled');
      if (error instanceof HelperError) {
        throw new Error(engineWords(error.code, video));
      }
      if (error instanceof EngineError) throw error;
      throw new Error(`macOS couldn’t put the subtitles on ${video}.`);
    }
    return { file: made, ext: 'mp4' };
  });
}

/**
 * Checks the subtitle file and the video, then writes what FFmpeg reads
 * into a folder of the run's own (the subtitles, under a plain name so no
 * path needs escaping beyond the folder's, and the fonts), and hands it to
 * `work`. The folder goes when `work` ends, however it ends.
 */
async function withSubtitles(
  context: Context,
  work: (prepared: Prepared) => Promise<void>,
): Promise<void> {
  const { values } = context;
  if (values.subtitles !== 'From File') {
    throw new Error('Subtitles from Transcribe aren’t ready yet.');
  }
  if (!values.subtitleFile) {
    throw new Error('Choose a subtitle file first.');
  }
  const checked = checkSubtitles(
    path.basename(values.subtitleFile),
    await readSubtitles(values.subtitleFile),
  );
  const media = await probeMedia(context, context.input);
  if (!media.video) {
    throw new Error('This file has no video to put subtitles on.');
  }
  if (previewTime(checked.cues, media.duration) === null) {
    throw new Error(NONE_SHOWN);
  }
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-subtitles-'));
  try {
    const file = path.join(folder, `subtitles.${checked.kind}`);
    await writeFile(file, checked.text);
    const fontsDir = await writeSubtitleFonts(path.join(folder, 'fonts'));
    // As the picture plays: FFmpeg turns a phone's sideways video upright
    // before the filter draws on it.
    const frame = media.video;
    const style =
      checked.kind === 'ass'
        ? null
        : forceStyle(
            subtitleLook(
              values.textSize as TextSize,
              values.style as SubtitleStyle,
              frame,
            ),
            frame,
          );
    if (checked.kind === 'ass') {
      // The page and the queue keep an ASS file from macOS's engine; said
      // here too, should one come.
      if (values.engine === MACOS) {
        throw new Error('macOS can’t read ASS: use FFmpeg.');
      }
      context.note(ASS_LOOK_KEPT);
    }
    await work({
      checked,
      media,
      file,
      filter: subtitlesFilter({ file, fontsDir, style }),
    });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

/**
 * Draws the subtitles of an SRT, VTT or ASS file onto the video for good,
 * and saves it as H.264 and AAC in MP4 at about the source's bitrate. SRT
 * and VTT lines are white Noto Sans at the chosen size, centred near the
 * foot, with a dark edge or on a dark box; an ASS file keeps its own look.
 * On macOS's engine, SRT and VTT only, in the system's font with a dark
 * edge. The preview is drawn by FFmpeg on either engine: the helper has no
 * single frame to give.
 */
export default defineHandler({
  options,
  // Its page shows a frame with its subtitles before it is run.
  previews: true,
  async run(context) {
    await withSubtitles(context, async (prepared) => {
      if (context.values.engine === MACOS) return onMacos(context, prepared);
      const { media, filter } = prepared;
      const output = context.outputPath('-subtitled', 'mp4');
      await runFfmpeg(
        context,
        [
          '-i',
          fileInput(context.input),
          '-map',
          '0:v:0',
          '-map',
          '0:a:0?',
          '-vf',
          filter,
          ...(await h264Args(context, sourceVideoBitrate(media))),
          output,
        ],
        media.duration,
      );
    });
  },
  // One frame, from a little into the first subtitle, drawn by the same
  // filter: how the size and the wrapping are checked before a run.
  async preview(context) {
    await withSubtitles(context, async ({ checked, media, filter }) => {
      const at = previewTime(checked.cues, media.duration) ?? 0;
      const output = context.outputPath('-subtitled', 'jpg');
      await runFfmpeg(
        context,
        [
          '-ss',
          String(at),
          '-i',
          fileInput(context.input),
          '-map',
          '0:v:0',
          // Read from `at`, the frame is put back at its time in the
          // video, as a run's filter sees it.
          '-vf',
          `setpts=PTS+${at}/TB,${filter},scale='min(${previewWidth},iw)':-2`,
          '-frames:v',
          '1',
          '-update',
          '1',
          '-q:v',
          '3',
          output,
        ],
        null,
      );
    });
  },
});
