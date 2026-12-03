import { SquareSplitHorizontal, defineTool } from '../../manifest';
import banner from './banner.webp';

export default defineTool({
  id: 'split-pdf',
  name: 'Split PDF',
  description: 'Cut a PDF into several files: by page, bookmark or size.',
  icon: SquareSplitHorizontal,
  accepts: ['pdf'],
  banner,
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
