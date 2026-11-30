import { Tag, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'remove-metadata',
  name: 'Remove Metadata',
  description: 'Strip location, camera and date details from images.',
  icon: Tag,
  accepts: ['image'],
  banner,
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
