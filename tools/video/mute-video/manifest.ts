import { defineTool } from '../../manifest';

export default defineTool({
  id: 'mute-video',
  name: 'Mute Video',
  description: 'Remove the audio track from a video.',
  icon: 'VolumeX',
  accepts: ['video'],
  requires: ['media'],
  keywords: [
    'silent',
    'remove sound',
    'no audio',
    'no sound',
    'strip audio',
    'quiet',
  ],
});
