import { defineTool } from '../../manifest';

export default defineTool({
  id: 'pdf-to-images',
  name: 'PDF to Images',
  description: 'Save the pages of a PDF as PNG, JPEG or WebP images.',
  icon: 'Image',
  accepts: ['pdf'],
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
