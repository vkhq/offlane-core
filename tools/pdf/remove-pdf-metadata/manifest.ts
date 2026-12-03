import { Eraser, defineTool } from '../../manifest';

export default defineTool({
  id: 'remove-pdf-metadata',
  name: 'Remove PDF Metadata',
  description:
    'Take the author, dates, comments and hidden details out of a PDF.',
  icon: Eraser,
  accepts: ['pdf'],
  keywords: [
    'metadata',
    'clean',
    'privacy',
    'author',
    'hidden data',
    'sanitise',
    'sanitize',
    'scrub',
  ],
});
