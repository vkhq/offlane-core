import {
  defineOptions,
  engine,
  macChoice,
  select,
  shownWhen,
  toggle,
} from '../../options';
import { TRANSCRIPT_FORMATS } from '../../../shared/text/subtitles';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('speech'),
  // The languages this Mac can transcribe.
  language: macChoice('Language', 'speech-languages'),
  format: select('Format', [...TRANSCRIPT_FORMATS]),
  // Subtitles have a time on every line already.
  timestamps: shownWhen(toggle('Timestamps'), 'format', ['Plain Text']),
});
