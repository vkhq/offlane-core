import {
  defineOptions,
  engine,
  file,
  macChoice,
  notYet,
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
  // Transcribing is listed, so it is known to be coming, but can't be
  // chosen until it is built.
  subtitles: notYet(select('Subtitles', ['From File', 'Transcribe']), {
    Transcribe: 'Comes with Transcribe',
  }),
  subtitleFile: shownWhen(file('Subtitle File', SUBTITLE_ACCEPT), 'subtitles', [
    'From File',
  ]),
  // The language to listen for; a file's subtitles are already written.
  // The languages this Mac can transcribe.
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
