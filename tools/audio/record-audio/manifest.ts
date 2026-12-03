import { defineTool } from '../../manifest';

export default defineTool({
  id: 'record-audio',
  name: 'Record Audio',
  description: 'Capture audio from your microphone or the system.',
  icon: 'Mic',
  // FFmpeg's engine only: macOS's needs no download.
  requires: ['media'],
  keywords: [
    'microphone',
    'mic',
    'voice memo',
    'voice recording',
    'capture',
    'sound',
    'narration',
    'podcast',
    'voice recorder',
    'system audio',
  ],
});
