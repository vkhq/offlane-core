import { defineTool } from '../../manifest';

export default defineTool({
  id: 'crop-video',
  name: 'Crop Video',
  description: 'Cut away the edges to keep just the part you want.',
  icon: 'Crop',
  accepts: ['video'],
  oneFile: true,
  requires: ['media'],
  keywords: ['trim edges', 'zoom in', 'region', 'frame', 'reframe'],
});
