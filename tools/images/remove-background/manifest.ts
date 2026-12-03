import { defineTool } from '../../manifest';

export default defineTool({
  id: 'remove-background',
  name: 'Remove Background',
  description: 'Cut the subject out of a photo automatically.',
  icon: 'Eraser',
  accepts: ['image'],
  needs: ['subject'],
  featured: true,
  keywords: [
    'transparent',
    'png',
    'subject',
    'isolate',
    'erase background',
    'no background',
    'backdrop',
    'sticker',
    'cut out',
    'cutout',
    'transparent background',
    'background remover',
  ],
});
