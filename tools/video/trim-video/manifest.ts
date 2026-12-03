import { defineTool } from '../../manifest';

export default defineTool({
  id: 'trim-video',
  name: 'Trim Video',
  description: 'Cut a video down to just the part you need.',
  icon: 'Scissors',
  accepts: ['video'],
  oneFile: true,
  requires: ['media'],
  keywords: [
    'cut',
    'clip',
    'shorten',
    'shorter',
    'split',
    'start',
    'end',
    'snip',
  ],
});
