import { defineTool } from '../../manifest';

export default defineTool({
  id: 'merge-pdfs',
  name: 'Merge PDFs',
  description: 'Join several PDFs into one, whole files or page by page.',
  icon: 'Files',
  accepts: ['pdf'],
  featured: true,
  keywords: [
    'join',
    'combine',
    'append',
    'stitch',
    'one pdf',
    'join pdfs',
    'combine pdfs',
    'merge pdf files',
  ],
});
