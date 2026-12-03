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
  checkHelperOutput,
  defineHandler,
  fileInput,
  firstEngineFor,
  h264Args,
  helperPaths,
  mediaFacts,
  runEngine,
  runFfmpeg,
  sourceVideoBitrate,
  writeOutput,
  writeSubtitleFonts,
} from '../../backend';
import type { OptionValues } from '../../options';
import { MACOS, engineDefinition } from '../../../shared/engines';
import type { HelperErrorCode } from '../../../shared/helper/protocol';
import { subtitleSize } from '../../../shared/media/engines';
import {
  ASS_LOOK_KEPT,
  ASS_TAMED,
  type CheckedSubtitles,
  MAX_SUBTITLE_BYTES,
  NONE_HEARD,
  NONE_SHOWN,
  SAMPLE_NOTE,
  type SubtitleStyle,
  type TextSize,
  checkSubtitles,
  forceStyle,
  heardSubtitles,
  previewTime,
  sampleSubtitles,
  subtitleLook,
  subtitlesFilter,
} from '../../../shared/media/subtitles';
import {
  languageProblem,
  speechTooLong,
  transcribeProblem,
} from '../../text/transcribe/problems';
import {
  speechLanguageStatus,
  transcribeSpeech,
} from '../../text/transcribe/speech';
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
  /** The part of the bar the burning fills, in percent: all of it, or
   *  what is left once the speech has been heard. */
  span: [number, number];
};

/** Where the bar stands once the speech has been heard, in percent, when
 *  the subtitles are transcribed first: hearing is quick, and encoding
 *  every frame is most of the run. */
export const HEARD = 30;

/** The engine that hears the speech, whatever engine burns the subtitles
 *  in: macOS's where it can, else a Whisper model downloaded (see
 *  firstEngineFor), as main checked the run's language against. */
const speechEngine = () =>
  firstEngineFor('speech', 'Burn In Subtitles')?.id ?? MACOS;

/** What to say when the speech engine stopped with `code` while hearing
 *  `language` in a video: Transcribe's words, but where those name the
 *  Engine option, which here chooses what burns the subtitles in, the
 *  way on is a subtitle file instead. */
export function heardProblem(code: HelperErrorCode, language: string) {
  switch (code) {
    case 'unsupported-os':
    case 'not-enabled':
    case 'not-eligible':
    case 'model-not-ready':
      return 'This Mac can’t transcribe speech. Choose From File under Subtitles, then a subtitle file.';
    case 'language-missing':
    case 'language-unsupported':
    case 'unreadable':
    case 'cancelled':
      return transcribeProblem(code, language);
    case 'too-long':
      return 'This video is too long to transcribe in one go. Trim it into parts first, or choose a subtitle file.';
    default:
      return 'macOS couldn’t transcribe this video. Try again, or choose a subtitle file under Subtitles.';
  }
}

/** Said of a video with no sound to hear subtitles from. */
export const NO_SOUND =
  'This video has no sound to transcribe. Choose a subtitle file under Subtitles instead.';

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
async function onMacos(context: Context, { media, file, span }: Prepared) {
  const { input, values, signal } = context;
  const [from, to] = span;
  const video = path.basename(input);
  await writeOutput(context, '-subtitled', 'mp4', async (dir) => {
    const made = path.join(dir, 'made.mp4');
    checkHelperOutput(made);
    const given = await helperPaths([input]);
    try {
      await runEngine(
        'media',
        values.engine,
        {
          command: 'burn-subtitles',
          input: {
            video: given.paths[0],
            subtitles: file,
            out: made,
            size: subtitleSize(values.textSize),
          },
        },
        {
          signal,
          ...(media.duration !== null && { inputSeconds: media.duration }),
          onProgress: (fraction) =>
            context.progress(
              fraction === null ? null : from + fraction * (to - from),
            ),
        },
      );
    } catch (error) {
      if (signal.aborted) throw new Error('Cancelled');
      if (error instanceof HelperError) {
        throw new Error(engineWords(error.code, video));
      }
      if (error instanceof EngineError) throw error;
      throw new Error(`macOS couldn’t put the subtitles on ${video}.`);
    } finally {
      await given.done();
    }
    return { file: made, ext: 'mp4' };
  });
}

/** The subtitle file chosen, checked, before anything else is done. */
async function fromFile(context: Context): Promise<CheckedSubtitles> {
  const { subtitleFile } = context.values;
  if (!subtitleFile) throw new Error('Choose a subtitle file first.');
  return checkSubtitles(
    path.basename(subtitleFile),
    await readSubtitles(subtitleFile),
  );
}

/** The video's facts, refused if it has no picture to draw on: measured
 *  as `engine` works (see mediaFacts). */
async function videoOf(context: Context, engine: string): Promise<MediaInfo> {
  const media = await mediaFacts(context, context.input, engine);
  if (!media.video) {
    throw new Error('This file has no video to put subtitles on.');
  }
  return media;
}

/**
 * Subtitles heard from the video's own speech, as Transcribe hears it,
 * made into an SRT; the bar fills to HEARD meanwhile. `folder` is the
 * run's own, for the sound the engine reads, which the engine that burns
 * the subtitles in takes out: macOS's, or FFmpeg.
 */
async function heard(
  context: Context,
  media: MediaInfo,
  folder: string,
  engine: string,
): Promise<CheckedSubtitles> {
  const { language } = context.values;
  try {
    const segments = await transcribeSpeech(context, {
      engine,
      language,
      media,
      dir: folder,
      soundBy: context.values.engine,
      span: [0, HEARD],
    });
    const made = heardSubtitles(segments);
    if (!made) throw new Error(NONE_HEARD);
    return made;
  } catch (error) {
    if (context.signal.aborted) throw new Error('Cancelled');
    if (error instanceof HelperError) {
      throw new Error(heardProblem(error.code, language));
    }
    throw error;
  }
}

/**
 * Before any work on subtitles heard from the video: a language chosen
 * (unless `engine` hears it itself), and on this Mac, so one still to be
 * downloaded costs nothing.
 */
async function checkLanguage(context: Context, engine: string) {
  const { language } = context.values;
  // '' leaves the language to an engine that hears it itself.
  if (!language && !engineDefinition('speech', engine)?.automatic) {
    throw new Error('Choose a language under Language first.');
  }
  let status;
  try {
    status = await speechLanguageStatus(context, engine, language);
  } catch (error) {
    if (context.signal.aborted) throw new Error('Cancelled');
    if (error instanceof EngineError) throw error;
    if (error instanceof HelperError) {
      throw new Error(heardProblem(error.code, language));
    }
    throw error;
  }
  const missing = languageProblem(language, status);
  if (missing) throw new Error(missing);
}

/**
 * Checks the subtitles and the video, then writes what FFmpeg reads into a
 * folder of the run's own (the subtitles, under a plain name so no path
 * needs escaping beyond the folder's, and the fonts), and hands it to
 * `work`. The folder goes when `work` ends, however it ends. Subtitles to
 * be heard from the video are heard first, in that folder, for a run; a
 * preview shows a sample line in their place.
 */
async function withSubtitles(
  context: Context,
  work: (prepared: Prepared) => Promise<void>,
  { preview = false }: { preview?: boolean } = {},
): Promise<void> {
  const { values } = context;
  const transcribed = values.subtitles === 'Transcribe';
  if (!transcribed && values.subtitles !== 'From File') {
    throw new Error('Choose where the subtitles come from under Subtitles.');
  }
  let checked = transcribed ? null : await fromFile(context);
  // Chosen once, so the language is checked on the engine that hears it.
  const hearing = speechEngine();
  if (transcribed && !preview) await checkLanguage(context, hearing);
  // The preview is FFmpeg's on either engine, and measures as it does.
  const media = await videoOf(context, preview ? 'ffmpeg' : values.engine);
  if (transcribed && !media.audio) throw new Error(NO_SOUND);
  // Said by the preview too, so a video too long to hear isn't found out
  // only once it is run.
  const longer = transcribed ? speechTooLong(media.duration) : null;
  if (longer) throw new Error(longer);
  if (checked && previewTime(checked.cues, media.duration) === null) {
    throw new Error(NONE_SHOWN);
  }
  const folder = await mkdtemp(path.join(os.tmpdir(), 'offlane-subtitles-'));
  try {
    if (!checked) {
      if (preview) context.note(SAMPLE_NOTE);
      checked = preview
        ? sampleSubtitles()
        : await heard(context, media, folder, hearing);
    }
    const file = path.join(folder, `subtitles.${checked.kind}`);
    await writeFile(file, checked.text);
    const fontsDir = await writeSubtitleFonts(path.join(folder, 'fonts'));
    // As the picture plays: FFmpeg turns a phone's sideways video upright
    // before the filter draws on it.
    const frame = media.video!;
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
      context.note(
        checked.tamed ? `${ASS_LOOK_KEPT} ${ASS_TAMED}` : ASS_LOOK_KEPT,
      );
    }
    await work({
      checked,
      media,
      file,
      filter: subtitlesFilter({ file, fontsDir, style }),
      span: transcribed && !preview ? [HEARD, 100] : [0, 100],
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
 * single frame to give. With Transcribe, the subtitles are first heard
 * from the video's own speech, as Transcribe makes an SRT, then burned in,
 * as one run with one bar.
 */
export default defineHandler({
  options,
  // Its page shows a frame with its subtitles before it is run.
  previews: true,
  async run(context) {
    await withSubtitles(context, async (prepared) => {
      if (context.values.engine === MACOS) return onMacos(context, prepared);
      const { media, filter, span } = prepared;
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
        { span },
      );
    });
  },
  // One frame, from a little into the first subtitle, drawn by the same
  // filter: how the size and the wrapping are checked before a run.
  async preview(context) {
    await withSubtitles(
      context,
      async ({ checked, media, filter }) => {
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
      },
      { preview: true },
    );
  },
});
