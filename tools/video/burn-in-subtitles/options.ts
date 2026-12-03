import {
  defineOptions,
  engine,
  file,
  macChoice,
  select,
  shownWhen,
} from '../../options';
import {
  SUBTITLE_ACCEPT,
  SUBTITLE_STYLES,
  TEXT_SIZES,
} from '../../../shared/media/subtitles';
import { FFMPEG_ONLY } from '../../../shared/media/engines';

export const options = defineOptions({
  // macOS's own, or FFmpeg; first in the bar.
  engine: engine('media'),
  // A file of subtitles already written, or the video's own speech heard
  // by macOS's speech engine (or Whisper, downloaded, where macOS's can't
  // hear), whatever Engine burns them in.
  subtitles: select('Subtitles', ['From File', 'Transcribe']),
  subtitleFile: shownWhen(file('Subtitle File', SUBTITLE_ACCEPT), 'subtitles', [
    'From File',
  ]),
  // The language to listen for; a file's subtitles are already written.
  // The languages the speech engine can transcribe.
  language: shownWhen(macChoice('Language', 'speech-languages'), 'subtitles', [
    'Transcribe',
  ]),
  textSize: select('Text Size', Object.keys(TEXT_SIZES), 'Medium'),
  // macOS's engine draws letters with a dark edge only.
  style: {
    ...select('Style', [...SUBTITLE_STYLES]),
    only: { Box: FFMPEG_ONLY },
  },
});
