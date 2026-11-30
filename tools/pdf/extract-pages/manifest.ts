import { FileOutput, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'extract-pages',
  name: 'Extract Pages',
  description: 'Save selected pages of a PDF as a new file.',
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
  ],
});
