import { defineTool } from '../../manifest';

export default defineTool({
  id: 'split-pdf',
  name: 'Split PDF',
  description: 'Cut a PDF into several files: by page, bookmark or size.',
  icon: 'SquareSplitHorizontal',
  accepts: ['pdf'],
  keywords: [
    'separate',
    'divide',
    'break up',
    'split pages',
    'each page',
    'chapters',
    'bookmarks',
    'by size',
  ],
});
