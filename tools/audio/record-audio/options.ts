import { RECORD_INPUTS } from '../../../shared/media/recordInputs';
import { defineOptions, inList, select, shownWhen } from '../../options';

export const options = defineOptions({
  // What to record from, chosen on the recorder before a take: the options
  // bar comes only after one.
  input: inList(select('Input', [...RECORD_INPUTS])),
  format: select('Format', ['M4A', 'MP3', 'WAV']),
  // WAV is lossless: a quality means nothing for it.
  quality: shownWhen(select('Quality', ['High', 'Medium', 'Low']), 'format', [
    'M4A',
    'MP3',
  ]),
});
