import { defineTool } from '../../manifest';

export default defineTool({
  id: 'replace-audio',
  name: 'Replace Audio',
  description: "Swap a video's soundtrack for another audio file.",
  icon: 'Volume2',
  accepts: ['video'],
  // FFmpeg's engine only: macOS's needs no download.
  requires: ['media'],
  keywords: [
    'swap audio',
    'new soundtrack',
    'music',
    'background music',
    'add music',
    'dub',
    'voiceover',
  ],
});
