import { defineTool } from '../../manifest';

export default defineTool({
  id: 'convert-audio',
  name: 'Convert Audio',
  description: 'Change audio to MP3, M4A, WAV and other formats.',
  icon: 'Music',
  accepts: ['audio'],
  requires: ['media'],
  keywords: [
    'mp3',
    'm4a',
    'wav',
    'flac',
    'ogg',
    'opus',
    'aiff',
    'alac',
    'aac',
    'change format',
  ],
});
