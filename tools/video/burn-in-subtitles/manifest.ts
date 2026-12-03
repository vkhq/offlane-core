import { MessageSquareText, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'burn-in-subtitles',
  name: 'Burn In Subtitles',
  description: 'Add permanent captions from a transcript or a file.',
  icon: MessageSquareText,
  accepts: ['video'],
  banner,
  // FFmpeg's engine only: macOS's needs no download.
  requires: ['media'],
  keywords: [
    'captions',
    'subtitles',
    'srt',
    'vtt',
    'hardcode',
    'open captions',
    'text on video',
    'add subtitles',
    'add captions',
  ],
});
