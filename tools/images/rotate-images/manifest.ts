import { defineTool } from '../../manifest';

export default defineTool({
  id: 'rotate-images',
  name: 'Rotate Images',
  description: 'Rotate or flip a batch of images at once.',
  icon: 'RotateCw',
  accepts: ['image'],
  keywords: [
    'sideways',
    'upright',
    'upside down',
    'mirror',
    'orientation',
    'straighten',
  ],
});
