import { Eraser, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'remove-background',
  name: 'Remove Background',
  description: 'Cut the subject out of a photo automatically.',
  icon: Eraser,
  accepts: ['image'],
  banner,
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
