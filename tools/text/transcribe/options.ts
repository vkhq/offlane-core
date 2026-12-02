import { defineOptions, macChoice, select, toggle } from '../../options';

export const options = defineOptions({
  // The languages this Mac can transcribe.
  language: macChoice('Language', 'speech-languages'),
  format: select('Format', ['Plain Text', 'SRT', 'VTT']),
  timestamps: toggle('Timestamps'),
});
