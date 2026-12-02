import {
  defineOptions,
  engine,
  macChoice,
  select,
  toggle,
} from '../../options';

export const options = defineOptions({
  // macOS's own, or one downloaded; first in the bar.
  engine: engine('speech'),
  // The languages this Mac can transcribe.
  language: macChoice('Language', 'speech-languages'),
  format: select('Format', ['Plain Text', 'SRT', 'VTT']),
  timestamps: toggle('Timestamps'),
});
