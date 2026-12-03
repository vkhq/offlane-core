import {
  FFMPEG_ONLY,
  volumes,
  defineOptions,
  engine,
  file,
  select,
  toggle,
} from '../../options';

export const options = defineOptions({
  // macOS's own, or FFmpeg; first in the bar.
  engine: engine('media'),
  audio: file('Audio', 'audio/*'),
  loopToFill: toggle('Loop to Fill'),
  // macOS's engine never makes the new sound louder than it is.
  volume: { ...select('Volume', [...volumes]), only: { Louder: FFMPEG_ONLY } },
  keepOriginal: toggle('Keep Original Sound'),
});
