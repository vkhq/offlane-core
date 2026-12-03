import { defineTool } from '../../manifest';

export default defineTool({
  id: 'compress-video',
  name: 'Compress Video',
  description: 'Shrink video files while keeping them sharp enough to share.',
  icon: 'Minimize2',
  accepts: ['video'],
  requires: ['media'],
  keywords: [
    'shrink',
    'smaller',
    'reduce size',
    'mp4',
    'mb',
    'email',
    'share',
    'upload',
  ],
});
