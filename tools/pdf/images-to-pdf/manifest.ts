import { defineTool } from '../../manifest';

export default defineTool({
  id: 'images-to-pdf',
  name: 'Images to PDF',
  description: 'Combine images into one PDF, on the paper size you choose.',
  icon: 'FileImage',
  accepts: ['image'],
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
