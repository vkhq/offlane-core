import { defineTool } from '../../manifest';

export default defineTool({
  id: 'remove-metadata',
  name: 'Remove Metadata',
  description: 'Strip location, camera and date details from images.',
  icon: 'Tag',
  accepts: ['image'],
  keywords: [
    'exif',
    'gps',
    'location',
    'privacy',
    'strip',
    'camera',
    'date taken',
    'anonymise',
    'anonymize',
  ],
});
