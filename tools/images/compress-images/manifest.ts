import { defineTool } from '../../manifest';

export default defineTool({
  id: 'compress-images',
  name: 'Compress Images',
  description: 'Make image files smaller with little visible loss.',
  icon: 'Minimize2',
  accepts: ['image'],
  keywords: [
    'shrink',
    'smaller',
    'reduce size',
    'optimise',
    'optimize',
    'jpg',
    'jpeg',
    'png',
    'mb',
    'photos',
    'email',
  ],
});
