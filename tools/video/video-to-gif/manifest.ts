import { defineTool } from '../../manifest';

export default defineTool({
  id: 'video-to-gif',
  name: 'Video to GIF',
  description: 'Turn part of a video into a looping GIF.',
  icon: 'CircleDot',
  accepts: ['video'],
  oneFile: true,
  requires: ['media'],
  keywords: ['gif', 'animate', 'animation', 'loop', 'meme', 'reaction'],
});
