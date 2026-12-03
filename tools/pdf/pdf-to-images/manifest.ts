import { Image, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'pdf-to-images',
  name: 'PDF to Images',
  description: 'Save the pages of a PDF as PNG, JPEG or WebP images.',
  icon: Image,
  accepts: ['pdf'],
  banner,
  keywords: [
    'jpg',
    'png',
    'pictures',
    'export pages',
    'convert pdf',
    'pages',
    'pdf to jpg',
    'pdf to png',
    'pdf to jpeg',
    'webp',
  ],
});
