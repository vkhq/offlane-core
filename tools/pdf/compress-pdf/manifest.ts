import { defineTool } from '../../manifest';

export default defineTool({
  id: 'compress-pdf',
  name: 'Compress PDF',
  description:
    'Make a PDF smaller for email and uploads, or under a size you set.',
  icon: 'FileArchive',
  accepts: ['pdf'],
  keywords: [
    'smaller',
    'reduce size',
    'optimise',
    'optimize',
    'mb',
    'email',
    'upload',
    'smaller pdf',
    'reduce pdf',
  ],
});
