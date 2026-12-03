import { Captions, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'transcribe',
  name: 'Transcribe',
  description: 'Turn speech in audio or video into text.',
  icon: Captions,
  accepts: ['audio', 'video'],
  banner,
  needs: ['speech'],
  // FFmpeg makes the sound into what speech engines read, where macOS
  // can't: a run on macOS's engine of a file macOS opens needs none.
  requires: ['media'],
  featured: true,
  keywords: [
    'speech to text',
    'voice to text',
    'transcript',
    'captions',
    'subtitles',
    'srt',
    'dictation',
    'audio to text',
    'video to text',
    'closed captions',
  ],
});
