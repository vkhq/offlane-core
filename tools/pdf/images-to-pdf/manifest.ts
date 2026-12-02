import { FileImage, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'images-to-pdf',
  name: 'Images to PDF',
  description: 'Combine images into one PDF, on the paper size you choose.',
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
    'heic to pdf',
    'screenshots to pdf',
  ],
});
