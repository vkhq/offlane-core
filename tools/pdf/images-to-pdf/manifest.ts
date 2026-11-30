import { FileImage, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'images-to-pdf',
  name: 'Images to PDF',
  description: 'Combine images into a single PDF document.',
  icon: FileImage,
  accepts: ['image'],
  banner,
  keywords: [
    'jpg to pdf',
    'png to pdf',
    'photos to pdf',
    'pictures',
    'scan',
    'combine',
    'document',
  ],
});
