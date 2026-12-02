import { FileOutput, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'extract-pages',
  name: 'Extract Pages',
  description: 'Save the pages you pick as a new PDF, or one PDF for each.',
  icon: FileOutput,
  accepts: ['pdf'],
  banner,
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
