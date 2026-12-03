import { defineTool } from '../../manifest';

export default defineTool({
  id: 'resize-video',
  name: 'Resize Video',
  description: 'Make a video bigger or smaller, keeping its shape.',
  icon: 'MoveDiagonal2',
  accepts: ['video'],
  oneFile: true,
  requires: ['media'],
  keywords: [
    'upscale',
    'downscale',
    'scale',
    'resolution',
    '4k',
    '1080p',
    '720p',
    'smaller',
    'bigger',
    'dimensions',
  ],
});
