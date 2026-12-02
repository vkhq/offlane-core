import { FFMPEG_ONLY } from '../../../shared/media/engines';
import { RECORD_INPUTS } from '../../../shared/media/recordInputs';
import {
  defineOptions,
  engine,
  inList,
  select,
  shownWhen,
} from '../../options';

export const options = defineOptions({
  // macOS's own (afconvert), or FFmpeg; first in the bar.
  engine: engine('media'),
  // What to record from, chosen on the recorder before a take: the options
  // bar comes only after one.
  input: inList(select('Input', [...RECORD_INPUTS])),
  // afconvert can't make MP3.
  format: {
    ...select('Format', ['M4A', 'MP3', 'WAV']),
    only: { MP3: FFMPEG_ONLY },
  },
  // WAV is lossless: a quality means nothing for it.
  quality: shownWhen(select('Quality', ['High', 'Medium', 'Low']), 'format', [
    'M4A',
    'MP3',
  ]),
});
