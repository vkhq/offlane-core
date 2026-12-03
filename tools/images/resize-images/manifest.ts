import { defineTool } from '../../manifest';

export default defineTool({
  id: 'resize-images',
  name: 'Resize Images',
  description: 'Scale images to a new width, keeping proportions.',
  icon: 'MoveDiagonal2',
  accepts: ['image'],
  keywords: [
    'scale',
    'smaller',
    'bigger',
    'width',
    'height',
    'pixels',
    'dimensions',
    'resolution',
    'thumbnail',
  ],
});
