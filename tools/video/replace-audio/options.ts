import { volumes } from '../../../shared/media/replaceAudio';
import { defineOptions, file, select, toggle } from '../../options';

export const options = defineOptions({
  audio: file('Audio', 'audio/*'),
  loopToFill: toggle('Loop to Fill'),
  volume: select('Volume', [...volumes]),
  keepOriginal: toggle('Keep Original Sound'),
});
