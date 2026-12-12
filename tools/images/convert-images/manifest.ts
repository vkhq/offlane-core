import { defineTool } from '../../manifest';

export default defineTool({
  id: 'convert-images',
  name: 'Convert Images',
  description: 'Change images to JPEG, PNG, WebP and other formats.',
  icon: 'Images',
  accepts: ['image'],
  keywords: [
    'heic',
    'jpg',
    'jpeg',
    'png',
    'webp',
    'avif',
    'tiff',
    'photos',
    'change format',
    'raw',
    'dng',
    'cr3',
    'cr2',
    'nef',
    'arw',
    'raf',
  ],
});
