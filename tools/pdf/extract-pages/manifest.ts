import { defineTool } from '../../manifest';

export default defineTool({
  id: 'extract-pages',
  name: 'Extract Pages',
  description: 'Save the pages you pick as a new PDF, or one PDF for each.',
  icon: 'FileOutput',
  accepts: ['pdf'],
  keywords: [
    'pull out',
    'save pages',
    'copy pages',
    'select pages',
    'page range',
    'pages',
    'pick pages',
  ],
});
